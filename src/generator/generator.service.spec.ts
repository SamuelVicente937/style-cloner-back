import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Test, TestingModule } from '@nestjs/testing';
import type { ClassifiedStyles } from '../analyze/analyze.types';
import { GeneratorService } from './generator.service';

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const populatedAnalysis: ClassifiedStyles = {
  palette: [
    { hex: '#112233', role: 'text', variable: '--color-text' },
    { hex: '#fefefe', role: 'background', variable: '--color-background' },
  ],
  typography: {
    families: ['Inter', 'A "quoted" \\ family', 'Line\nBreak'],
    sizes: ['16px', '1.25rem'],
    weights: [400, 700],
  },
  spacing: ['8px', 'calc(1rem + 2px)'],
  radii: ['0', '4px'],
  shadows: ['0 1px 2px rgba(0, 0, 0, 0.2)'],
};

describe('GeneratorService', () => {
  let service: GeneratorService;
  let outputDirectory: string;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [GeneratorService],
    }).compile();

    service = module.get<GeneratorService>(GeneratorService);
    outputDirectory = await mkdtemp(join(tmpdir(), 'style-cloner-generator-test-'));
  });

  afterEach(async () => {
    await rm(outputDirectory, { force: true, recursive: true });
  });

  it('creates a ZIP with the two root token files derived from one populated snapshot', async () => {
    const archivePath = await service.createArchive(
      populatedAnalysis,
      outputDirectory,
    );

    const entries = await readZipEntries(archivePath);

    expect([...entries.keys()]).toEqual([
      'tokens.css',
      'tokens.json',
    ]);

    const tokens = JSON.parse(entries.get('tokens.json') ?? '') as ClassifiedStyles;
    expect(tokens).toEqual(populatedAnalysis);

    const css = entries.get('tokens.css') ?? '';
    expect(css).toContain('--color-text: #112233;');
    expect(css).toContain('--color-background: #fefefe;');
    expect(css).toContain('--font-family-1: "Inter";');
    expect(css).toContain('--font-family-2: "A \\"quoted\\" \\\\ family";');
    expect(css).toContain('--font-family-3: "Line\\A Break";');
    expect(css).toContain('--font-size-1: 16px;');
    expect(css).toContain('--font-size-2: 1.25rem;');
    expect(css).toContain('--font-weight-1: 400;');
    expect(css).toContain('--spacing-1: 8px;');
    expect(css).toContain('--radius-2: 4px;');
    expect(css).toContain('--shadow-1: 0 1px 2px rgba(0, 0, 0, 0.2);');
  });

  it('preserves empty groups without fabricating declarations', async () => {
    const emptyAnalysis: ClassifiedStyles = {
      palette: [],
      typography: { families: [], sizes: [], weights: [] },
      spacing: [],
      radii: [],
      shadows: [],
    };

    const archivePath = await service.createArchive(
      emptyAnalysis,
      outputDirectory,
    );
    const entries = await readZipEntries(archivePath);
    const css = entries.get('tokens.css') ?? '';

    expect(JSON.parse(entries.get('tokens.json') ?? '')).toEqual(emptyAnalysis);
    expect(css).toContain('/* palette: empty */');
    expect(css).toContain('/* typography: empty */');
    expect(css).toContain('/* spacing: empty */');
    expect(css).toContain('/* radii: empty */');
    expect(css).toContain('/* shadows: empty */');
    expect(css).not.toMatch(/--(?:color|font|spacing|radius|shadow)-/);
  });

  it.each([
    {
      label: 'duplicate palette variables',
      analysis: {
        ...populatedAnalysis,
        palette: [
          { hex: '#112233', role: 'text', variable: '--color-token' },
          { hex: '#fefefe', role: 'background', variable: '--color-token' },
        ],
      },
    },
    {
      label: 'unsafe palette variables',
      analysis: {
        ...populatedAnalysis,
        palette: [
          { hex: '#112233', role: 'text', variable: '--color-token;bad' },
        ],
      },
    },
    {
      label: 'invalid palette hex values',
      analysis: {
        ...populatedAnalysis,
        palette: [
          { hex: 'red', role: 'text', variable: '--color-text' },
        ],
      },
    },
    {
      label: 'unsafe CSS declaration content',
      analysis: {
        ...populatedAnalysis,
        spacing: ['8px; color: red'],
      },
    },
  ])('rejects $label before creating an archive', async ({ analysis }) => {
    await expect(service.createArchive(analysis, outputDirectory)).rejects.toThrow(
      'Cannot generate style token archive',
    );
  });
});

async function readZipEntries(archivePath: string): Promise<Map<string, string>> {
  const archive = await readFile(archivePath);
  const entries = parseCentralDirectory(archive);
  const contents = new Map<string, string>();

  for (const entry of entries) {
    const localNameLength = archive.readUInt16LE(entry.localHeaderOffset + 26);
    const localExtraLength = archive.readUInt16LE(entry.localHeaderOffset + 28);
    const dataStart = entry.localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressed = archive.subarray(dataStart, dataStart + entry.compressedSize);
    const contentsBuffer =
      entry.compressionMethod === 0 ? compressed : inflateRawSync(compressed);

    expect(contentsBuffer).toHaveLength(entry.uncompressedSize);
    contents.set(entry.name, contentsBuffer.toString('utf8'));
  }

  return contents;
}

function parseCentralDirectory(archive: Buffer): ZipEntry[] {
  const endOfCentralDirectory = archive.lastIndexOf(Buffer.from('PK\x05\x06'));
  expect(endOfCentralDirectory).toBeGreaterThanOrEqual(0);

  const entryCount = archive.readUInt16LE(endOfCentralDirectory + 10);
  const centralDirectoryOffset = archive.readUInt32LE(endOfCentralDirectory + 16);
  const entries: ZipEntry[] = [];
  let offset = centralDirectoryOffset;

  for (let index = 0; index < entryCount; index += 1) {
    expect(archive.readUInt32LE(offset)).toBe(0x02014b50);
    const compressionMethod = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const uncompressedSize = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localHeaderOffset = archive.readUInt32LE(offset + 42);
    const name = archive.toString('utf8', offset + 46, offset + 46 + nameLength);

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}
