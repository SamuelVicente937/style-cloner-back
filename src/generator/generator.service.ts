import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Injectable } from '@nestjs/common';
import archiver from 'archiver';
import type { ClassifiedStyles } from '../analyze/analyze.types';

interface SerializedTokens {
  css: string;
  json: string;
}

interface ZipEntry {
  compressedSize: number;
  compressionMethod: number;
  localHeaderOffset: number;
  name: string;
  uncompressedSize: number;
}

const ARCHIVE_ENTRY_NAMES = ['tokens.css', 'tokens.json'] as const;
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;
const CSS_CUSTOM_PROPERTY_PATTERN = /^--[A-Za-z_][A-Za-z0-9_-]*$/;
const UNSAFE_CSS_VALUE_PATTERN = /[;{}]|\/\*|\*\/|[\r\n]|!important/i;
const CSS_LENGTH_PATTERN =
  /^(?:0|[-+]?(?:\d+|\d*\.\d+)(?:px|rem|em|%|vh|vw|vmin|vmax|ch|ex|cm|mm|in|pt|pc)|(?:calc|min|max|clamp)\([^{};]+\))$/;
const CSS_SHADOW_PATTERN =
  /^(?:inset\s+)?(?:0|[-+]?(?:\d+|\d*\.\d+)(?:px|rem|em|%))\s+(?:0|[-+]?(?:\d+|\d*\.\d+)(?:px|rem|em|%))(?:\s+(?:0|[-+]?(?:\d+|\d*\.\d+)(?:px|rem|em|%))){0,2}(?:\s+(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?)\([^)]*\)))?$/i;

@Injectable()
export class GeneratorService {
  async generateZip(_analysis: Record<string, unknown>): Promise<string> {
    // TODO Sprint 3 — generate files and zip
    throw new Error('Not implemented');
  }

  /**
   * Builds and validates a local token archive. Registry ownership and opaque
   * IDs are intentionally added in the following lifecycle slice.
   */
  async createArchive(
    analysis: ClassifiedStyles,
    outputDirectory: string,
  ): Promise<string> {
    const archiveName = `${randomUUID()}.zip`;
    const partialPath = join(outputDirectory, `${archiveName}.partial`);
    const archivePath = join(outputDirectory, archiveName);

    try {
      const tokens = serializeTokens(analysis);
      await writeArchive(partialPath, tokens);
      await validateArchive(partialPath, tokens);
      await rename(partialPath, archivePath);
      return archivePath;
    } catch {
      await Promise.allSettled([
        rm(partialPath, { force: true }),
        rm(archivePath, { force: true }),
      ]);
      throw new Error('Cannot generate style token archive');
    }
  }
}

function serializeTokens(analysis: ClassifiedStyles): SerializedTokens {
  validatePalette(analysis.palette);
  validateCssValues(analysis);

  return {
    css: renderCss(analysis),
    json: JSON.stringify(analysis, null, 2),
  };
}

function validatePalette(palette: ClassifiedStyles['palette']): void {
  const variables = new Set<string>();

  for (const entry of palette) {
    if (
      !HEX_COLOR_PATTERN.test(entry.hex) ||
      !CSS_CUSTOM_PROPERTY_PATTERN.test(entry.variable) ||
      variables.has(entry.variable)
    ) {
      throw new Error('Invalid palette token');
    }
    variables.add(entry.variable);
  }
}

function validateCssValues(analysis: ClassifiedStyles): void {
  const lengths = [
    ...analysis.typography.sizes,
    ...analysis.spacing,
    ...analysis.radii,
  ];

  assertValidCssValues(
    lengths,
    (value) => CSS_LENGTH_PATTERN.test(value),
    'Invalid CSS length token',
  );
  assertValidCssValues(
    analysis.shadows,
    (value) => CSS_SHADOW_PATTERN.test(value),
    'Invalid CSS shadow token',
  );

  if (analysis.typography.weights.some((weight) => !Number.isFinite(weight))) {
    throw new Error('Invalid font weight token');
  }
}

function assertValidCssValues(
  values: string[],
  matchesGrammar: (value: string) => boolean,
  errorMessage: string,
): void {
  if (values.some((value) => !isSafeCssValue(value) || !matchesGrammar(value))) {
    throw new Error(errorMessage);
  }
}

function isSafeCssValue(value: string): boolean {
  return value.length > 0 && !UNSAFE_CSS_VALUE_PATTERN.test(value);
}

function renderCss(analysis: ClassifiedStyles): string {
  const sections = [
    renderSection(
      'palette',
      analysis.palette.map((entry) => `${entry.variable}: ${entry.hex};`),
    ),
    renderSection('typography', [
      ...analysis.typography.families.map(
        (family, index) =>
          `--font-family-${index + 1}: "${escapeCssString(family)}";`,
      ),
      ...analysis.typography.sizes.map(
        (size, index) => `--font-size-${index + 1}: ${size};`,
      ),
      ...analysis.typography.weights.map(
        (weight, index) => `--font-weight-${index + 1}: ${weight};`,
      ),
    ]),
    renderSection(
      'spacing',
      analysis.spacing.map((value, index) => `--spacing-${index + 1}: ${value};`),
    ),
    renderSection(
      'radii',
      analysis.radii.map((value, index) => `--radius-${index + 1}: ${value};`),
    ),
    renderSection(
      'shadows',
      analysis.shadows.map((value, index) => `--shadow-${index + 1}: ${value};`),
    ),
  ];

  return `:root {\n${sections.join('\n\n')}\n}\n`;
}

function renderSection(name: string, declarations: string[]): string {
  if (declarations.length === 0) return `  /* ${name}: empty */`;

  return [`  /* ${name} */`, ...declarations.map((value) => `  ${value}`)].join(
    '\n',
  );
}

function escapeCssString(value: string): string {
  return value.replace(/[\0-\x1F\x7F"\\]/g, (character) => {
    if (character === '"') return '\\"';
    if (character === '\\') return '\\\\';
    return `\\${character.codePointAt(0)?.toString(16).toUpperCase()} `;
  });
}

async function writeArchive(
  archivePath: string,
  tokens: SerializedTokens,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(archivePath, { flags: 'wx' });
    const archive = archiver('zip', { zlib: { level: 9 } });
    let settled = false;

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      archive.abort();
      output.destroy(error);
      reject(error);
    };

    output.on('close', () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    output.on('error', fail);
    archive.on('warning', fail);
    archive.on('error', fail);
    archive.pipe(output);
    archive.append(Buffer.from(tokens.css), { name: ARCHIVE_ENTRY_NAMES[0] });
    archive.append(Buffer.from(tokens.json), { name: ARCHIVE_ENTRY_NAMES[1] });
    void archive.finalize().catch(fail);
  });
}

async function validateArchive(
  archivePath: string,
  expectedTokens: SerializedTokens,
): Promise<void> {
  const archive = await readFile(archivePath);
  const entries = parseCentralDirectory(archive);
  const expectedContents = new Map<string, string>([
    [ARCHIVE_ENTRY_NAMES[0], expectedTokens.css],
    [ARCHIVE_ENTRY_NAMES[1], expectedTokens.json],
  ]);

  if (
    entries.length !== ARCHIVE_ENTRY_NAMES.length ||
    entries.some((entry) => !expectedContents.has(entry.name))
  ) {
    throw new Error('Archive does not contain the required entries');
  }

  for (const entry of entries) {
    if (readZipEntry(archive, entry).toString('utf8') !== expectedContents.get(entry.name)) {
      throw new Error('Archive entry does not match the generated token content');
    }
  }
}

function parseCentralDirectory(archive: Buffer): ZipEntry[] {
  const endOfCentralDirectory = archive.lastIndexOf(Buffer.from('PK\x05\x06'));
  if (endOfCentralDirectory < 0 || endOfCentralDirectory + 22 > archive.length) {
    throw new Error('Archive has no central directory');
  }

  const entryCount = archive.readUInt16LE(endOfCentralDirectory + 10);
  let offset = archive.readUInt32LE(endOfCentralDirectory + 16);
  const entries: ZipEntry[] = [];

  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > archive.length || archive.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Archive central directory is invalid');
    }

    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
    if (nextOffset > archive.length) throw new Error('Archive entry exceeds bounds');

    entries.push({
      compressedSize: archive.readUInt32LE(offset + 20),
      compressionMethod: archive.readUInt16LE(offset + 10),
      localHeaderOffset: archive.readUInt32LE(offset + 42),
      name: archive.toString('utf8', offset + 46, offset + 46 + nameLength),
      uncompressedSize: archive.readUInt32LE(offset + 24),
    });
    offset = nextOffset;
  }

  return entries;
}

function readZipEntry(archive: Buffer, entry: ZipEntry): Buffer {
  const localHeaderOffset = entry.localHeaderOffset;
  if (
    localHeaderOffset + 30 > archive.length ||
    archive.readUInt32LE(localHeaderOffset) !== 0x04034b50
  ) {
    throw new Error('Archive local header is invalid');
  }

  const nameLength = archive.readUInt16LE(localHeaderOffset + 26);
  const extraLength = archive.readUInt16LE(localHeaderOffset + 28);
  const contentStart = localHeaderOffset + 30 + nameLength + extraLength;
  const contentEnd = contentStart + entry.compressedSize;
  if (contentEnd > archive.length) throw new Error('Archive entry exceeds bounds');

  const compressed = archive.subarray(contentStart, contentEnd);
  const content =
    entry.compressionMethod === 0 ? compressed : inflateRawSync(compressed);
  if (content.length !== entry.uncompressedSize) {
    throw new Error('Archive entry is truncated');
  }
  return content;
}
