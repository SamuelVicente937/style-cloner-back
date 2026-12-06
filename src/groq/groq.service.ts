import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Groq from 'groq-sdk';
import type {
  ChatCompletion,
  ChatCompletionMessageParam,
} from 'groq-sdk/resources/chat/completions';
import {
  COLOR_ROLES,
  GROQ_CLASSIFY_JSON_SCHEMA,
  GroqClassifyResult,
  PaletteColor,
  PaletteEntry,
} from './groq.types';

/** Groq model used for palette classification — small/fast, SDK-documented default. */
const GROQ_MODEL = 'openai/gpt-oss-20b';

/** Full classification attempts (request + parse + validation) before giving up. */
const MAX_ATTEMPTS = 3;

const CSS_CUSTOM_PROPERTY_PATTERN = /^--[A-Za-z_][A-Za-z0-9_-]*$/;

const CLASSIFIER_UNAVAILABLE_MESSAGE =
  'The color classifier is temporarily unavailable. Try again in a moment.';

const SYSTEM_PROMPT = [
  'You classify a website color palette into semantic design roles.',
  `Valid roles: ${COLOR_ROLES.join(', ')}.`,
  'Consider the full palette together so that no two entries share the same role or variable name.',
  'Use only hex values from the input, each at most once.',
  'Respond ONLY with JSON matching this shape: {"palette":[{"hex":string,"role":string,"variable":string}]}.',
  '"variable" is a kebab-case CSS custom property name, e.g. "--color-primary".',
].join(' ');

@Injectable()
export class GroqService {
  private readonly client: Groq;
  private readonly logger = new Logger(GroqService.name);

  constructor(private readonly config: ConfigService) {
    this.client = new Groq({
      apiKey: this.config.get<string>('GROQ_API_KEY'),
    });
  }

  /**
   * Classifies retained palette colors into semantic `{ hex, role, variable }`
   * entries via a batched Groq call. Entries whose only source is
   * `border-color` are dropped BEFORE the call — they are a computed-style
   * artifact, not a genuine visual color (see parser.service.ts).
   *
   * The model's output is non-deterministic, so each attempt is validated
   * against the submitted palette and retried up to `MAX_ATTEMPTS` times.
   * When every attempt fails, a 502 with a user-facing message is thrown;
   * no unclassified fallback is ever returned.
   */
  async analyze(palette: PaletteEntry[]): Promise<PaletteColor[]> {
    const retained = palette.filter((entry) => !this.isBorderOnly(entry));
    if (retained.length === 0) return [];

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        const completion = await this.requestClassification(retained);
        return this.parseClassification(completion, retained);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Palette classification attempt ${attempt}/${MAX_ATTEMPTS} failed: ${reason}`,
        );
      }
    }

    throw new BadGatewayException(CLASSIFIER_UNAVAILABLE_MESSAGE);
  }

  private isBorderOnly(entry: PaletteEntry): boolean {
    return entry.sources.length === 1 && entry.sources[0] === 'border-color';
  }

  private buildMessages(palette: PaletteEntry[]): ChatCompletionMessageParam[] {
    return [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify({ palette }) },
    ];
  }

  /**
   * Requests classification with `json_schema` structured output (least
   * defensive parsing). If the request itself fails (e.g. the model/account
   * tier rejects `json_schema`), retries once with `json_object` mode within
   * the same attempt.
   */
  private async requestClassification(
    palette: PaletteEntry[],
  ): Promise<ChatCompletion> {
    const messages = this.buildMessages(palette);

    try {
      return await this.client.chat.completions.create({
        model: GROQ_MODEL,
        messages,
        temperature: 0,
        response_format: {
          type: 'json_schema',
          json_schema: GROQ_CLASSIFY_JSON_SCHEMA,
        },
      });
    } catch {
      return await this.client.chat.completions.create({
        model: GROQ_MODEL,
        messages,
        temperature: 0,
        response_format: { type: 'json_object' },
      });
    }
  }

  private parseClassification(
    completion: ChatCompletion,
    submitted: PaletteEntry[],
  ): PaletteColor[] {
    const content = completion.choices[0]?.message?.content;
    if (!content) throw new Error('Groq response contained no content');

    const parsed: unknown = JSON.parse(content);
    if (!isGroqClassifyResult(parsed)) {
      throw new Error(
        'Groq response did not match the expected palette classification shape',
      );
    }

    return normalizeAgainstInput(parsed.palette, submitted);
  }
}

/**
 * Rejects classifications that would later break token generation: hex
 * values that were never submitted, repeated hex values, and duplicate or
 * invalid variable names. Hex casing is normalized to the submitted value.
 */
function normalizeAgainstInput(
  palette: PaletteColor[],
  submitted: PaletteEntry[],
): PaletteColor[] {
  const submittedHexes = new Map(
    submitted.map((entry) => [entry.hex.toLowerCase(), entry.hex]),
  );
  const seenHexes = new Set<string>();
  const seenVariables = new Set<string>();

  return palette.map((entry) => {
    const key = entry.hex.toLowerCase();
    const hex = submittedHexes.get(key);
    if (!hex)
      throw new Error(`Groq returned an unknown hex value ${entry.hex}`);
    if (seenHexes.has(key)) throw new Error(`Groq repeated hex ${entry.hex}`);
    if (!CSS_CUSTOM_PROPERTY_PATTERN.test(entry.variable)) {
      throw new Error(`Groq returned an invalid variable ${entry.variable}`);
    }
    if (seenVariables.has(entry.variable)) {
      throw new Error(`Groq repeated variable ${entry.variable}`);
    }

    seenHexes.add(key);
    seenVariables.add(entry.variable);
    return { hex, role: entry.role, variable: entry.variable };
  });
}

function isPaletteColor(value: unknown): value is PaletteColor {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;

  return (
    typeof candidate.hex === 'string' &&
    typeof candidate.variable === 'string' &&
    typeof candidate.role === 'string' &&
    (COLOR_ROLES as readonly string[]).includes(candidate.role)
  );
}

function isGroqClassifyResult(value: unknown): value is GroqClassifyResult {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;

  return (
    Array.isArray(candidate.palette) && candidate.palette.every(isPaletteColor)
  );
}
