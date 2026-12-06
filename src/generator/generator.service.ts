import { randomUUID } from 'node:crypto';
import { createWriteStream, type ReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { lstat, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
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

interface ArchiveRecord {
  activeLeases: number;
  expiresAt: number;
  id: string;
  path: string;
  retired: boolean;
  size: number;
  streams: Set<ReadStream>;
}

interface DownloadLease {
  release(): Promise<void>;
  stream: ReadStream;
}

const ARCHIVE_ENTRY_NAMES = ['tokens.css', 'tokens.json'] as const;
const ARCHIVE_TTL_MS = 15 * 60 * 1_000;
const CLEANUP_INTERVAL_MS = 60 * 1_000;
// #rrggbb, or #rrggbbaa for semi-transparent colors (colord's toHex() output).
const HEX_COLOR_PATTERN = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i;
const CSS_CUSTOM_PROPERTY_PATTERN = /^--[A-Za-z_][A-Za-z0-9_-]*$/;
const UNSAFE_CSS_VALUE_PATTERN = /[;{}]|\/\*|\*\/|[\r\n]|!important/i;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CSS_LENGTH_PATTERN =
  /^(?:0|[-+]?(?:\d+|\d*\.\d+)(?:px|rem|em|%|vh|vw|vmin|vmax|ch|ex|cm|mm|in|pt|pc)|(?:calc|min|max|clamp)\([^{};]+\))$/;
const CSS_SHADOW_PATTERN =
  /^(?:inset\s+)?(?:0|[-+]?(?:\d+|\d*\.\d+)(?:px|rem|em|%))\s+(?:0|[-+]?(?:\d+|\d*\.\d+)(?:px|rem|em|%))(?:\s+(?:0|[-+]?(?:\d+|\d*\.\d+)(?:px|rem|em|%))){0,2}(?:\s+(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?)\([^)]*\)))?$/i;

@Injectable()
export class GeneratorService implements OnModuleDestroy {
  private readonly archives = new Map<string, ArchiveRecord>();
  private readonly cleanupTimer: NodeJS.Timeout;
  private archiveDirectory?: string;
  private shuttingDown = false;

  constructor() {
    this.cleanupTimer = setInterval(() => {
      void this.cleanupExpired();
    }, CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  async generateZip(analysis: ClassifiedStyles): Promise<string> {
    if (this.shuttingDown)
      throw new Error('Cannot generate style token archive');

    const directory = await this.getArchiveDirectory();
    let archivePath: string | undefined;

    try {
      archivePath = await this.createArchive(analysis, directory);
      const archiveStats = await stat(archivePath);
      if (!archiveStats.isFile() || archiveStats.size === 0) {
        throw new Error('Generated archive is invalid');
      }

      const id = randomUUID();
      this.archives.set(id, {
        activeLeases: 0,
        expiresAt: Date.now() + ARCHIVE_TTL_MS,
        id,
        path: archivePath,
        retired: false,
        size: archiveStats.size,
        streams: new Set(),
      });
      return id;
    } catch {
      if (archivePath) await this.removeArchive(archivePath);
      throw new Error('Cannot generate style token archive');
    }
  }

  async acquire(id: string): Promise<DownloadLease> {
    if (!UUID_PATTERN.test(id) || this.shuttingDown) {
      throwArchiveUnavailable();
    }

    const record = this.archives.get(id);
    if (!record || record.retired || record.expiresAt <= Date.now()) {
      if (record) await this.retire(record);
      throwArchiveUnavailable();
    }

    record.activeLeases += 1;
    let handle: Awaited<ReturnType<typeof open>> | undefined;

    try {
      const pathStats = await lstat(record.path);
      handle = await open(record.path, 'r');
      const archiveStats = await handle.stat();
      if (
        !pathStats.isFile() ||
        !archiveStats.isFile() ||
        archiveStats.size !== record.size ||
        archiveStats.dev !== pathStats.dev ||
        archiveStats.ino !== pathStats.ino
      ) {
        throw new Error('Archive file changed');
      }

      const archive = await handle.readFile();
      validateDownloadArchive(archive);
      const stream = handle.createReadStream({ autoClose: false, start: 0 });
      record.streams.add(stream);
      let releasePromise: Promise<void> | undefined;
      const release = (): Promise<void> => {
        releasePromise ??= this.release(
          record,
          stream,
          handle as NonNullable<typeof handle>,
        );
        return releasePromise;
      };

      stream.once('close', () => {
        void release();
      });
      return { release, stream };
    } catch {
      await handle?.close();
      await this.retire(record);
      await this.releaseReservation(record);
      throwArchiveUnavailable();
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    clearInterval(this.cleanupTimer);
    const records = [...this.archives.values()];
    const closures = records.flatMap((record) =>
      [...record.streams].map(
        (stream) =>
          new Promise<void>((resolve) => {
            if (stream.destroyed) resolve();
            else stream.once('close', resolve);
          }),
      ),
    );
    for (const record of records) {
      for (const stream of record.streams) stream.destroy();
    }
    await Promise.all(closures);
    await Promise.all(records.map((record) => this.retire(record)));
    if (this.archiveDirectory) {
      await rm(this.archiveDirectory, { force: true, recursive: true });
      this.archiveDirectory = undefined;
    }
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

  private async getArchiveDirectory(): Promise<string> {
    this.archiveDirectory ??= await mkdtemp(
      join(tmpdir(), 'style-cloner-generator-'),
    );
    return this.archiveDirectory;
  }

  private async cleanupExpired(): Promise<void> {
    const expired = [...this.archives.values()].filter(
      (record) => record.expiresAt <= Date.now(),
    );
    await Promise.all(expired.map((record) => this.retire(record)));
  }

  private async retire(record: ArchiveRecord): Promise<void> {
    record.retired = true;
    this.archives.delete(record.id);
    if (record.activeLeases === 0) await this.removeArchive(record.path);
  }

  private async release(
    record: ArchiveRecord,
    stream: ReadStream,
    handle: Awaited<ReturnType<typeof open>>,
  ): Promise<void> {
    stream.destroy();
    record.streams.delete(stream);
    await handle.close();
    await this.releaseReservation(record);
  }

  private async releaseReservation(record: ArchiveRecord): Promise<void> {
    record.activeLeases = Math.max(0, record.activeLeases - 1);
    if (record.retired && record.activeLeases === 0) {
      await this.removeArchive(record.path);
    }
  }

  private async removeArchive(path: string): Promise<void> {
    await rm(path, { force: true }).catch(() => undefined);
  }
}

function throwArchiveUnavailable(): never {
  throw new Error('Archive unavailable');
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
  if (
    values.some((value) => !isSafeCssValue(value) || !matchesGrammar(value))
  ) {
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
      analysis.spacing.map(
        (value, index) => `--spacing-${index + 1}: ${value};`,
      ),
    ),
    renderSection(
      'radii',
      analysis.radii.map((value, index) => `--radius-${index + 1}: ${value};`),
    ),
    renderSection(
      'shadows',
      analysis.shadows.map(
        (value, index) => `--shadow-${index + 1}: ${value};`,
      ),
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
  // CSS strings must escape control characters as well as quotes and slashes.
  // eslint-disable-next-line no-control-regex -- Matching controls here is intentional.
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
    if (
      readZipEntry(archive, entry).toString('utf8') !==
      expectedContents.get(entry.name)
    ) {
      throw new Error(
        'Archive entry does not match the generated token content',
      );
    }
  }
}

function validateDownloadArchive(archive: Buffer): void {
  const entries = parseCentralDirectory(archive);
  if (
    entries.length !== ARCHIVE_ENTRY_NAMES.length ||
    entries.some(
      (entry) =>
        !ARCHIVE_ENTRY_NAMES.includes(
          entry.name as (typeof ARCHIVE_ENTRY_NAMES)[number],
        ),
    )
  ) {
    throw new Error('Archive does not contain the required entries');
  }

  for (const entry of entries) {
    readZipEntry(archive, entry);
  }
}

function parseCentralDirectory(archive: Buffer): ZipEntry[] {
  const endOfCentralDirectory = archive.lastIndexOf(Buffer.from('PK\x05\x06'));
  if (
    endOfCentralDirectory < 0 ||
    endOfCentralDirectory + 22 > archive.length
  ) {
    throw new Error('Archive has no central directory');
  }

  const entryCount = archive.readUInt16LE(endOfCentralDirectory + 10);
  let offset = archive.readUInt32LE(endOfCentralDirectory + 16);
  const entries: ZipEntry[] = [];

  for (let index = 0; index < entryCount; index += 1) {
    if (
      offset + 46 > archive.length ||
      archive.readUInt32LE(offset) !== 0x02014b50
    ) {
      throw new Error('Archive central directory is invalid');
    }

    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
    if (nextOffset > archive.length)
      throw new Error('Archive entry exceeds bounds');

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
  if (contentEnd > archive.length)
    throw new Error('Archive entry exceeds bounds');

  const compressed = archive.subarray(contentStart, contentEnd);
  const content =
    entry.compressionMethod === 0 ? compressed : inflateRawSync(compressed);
  if (content.length !== entry.uncompressedSize) {
    throw new Error('Archive entry is truncated');
  }
  return content;
}
