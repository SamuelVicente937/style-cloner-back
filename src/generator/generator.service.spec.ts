import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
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
    outputDirectory = await mkdtemp(
      join(tmpdir(), 'style-cloner-generator-test-'),
    );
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

    expect([...entries.keys()]).toEqual(['tokens.css', 'tokens.json']);

    const tokens = JSON.parse(
      entries.get('tokens.json') ?? '',
    ) as ClassifiedStyles;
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

  it('keeps semi-transparent #rrggbbaa palette colors produced by the parser', async () => {
    const analysis: ClassifiedStyles = {
      ...populatedAnalysis,
      palette: [
        ...populatedAnalysis.palette,
        { hex: '#000eff80', role: 'accent', variable: '--color-overlay' },
      ],
    };

    const archivePath = await service.createArchive(analysis, outputDirectory);

    const entries = await readZipEntries(archivePath);
    expect(entries.get('tokens.css')).toContain('--color-overlay: #000eff80;');
    expect(
      JSON.parse(entries.get('tokens.json') ?? '') as ClassifiedStyles,
    ).toEqual(analysis);
  });

  it.each<{ label: string; analysis: ClassifiedStyles }>([
    {
      label: 'palette hex values that are neither 6 nor 8 digits',
      analysis: {
        ...populatedAnalysis,
        palette: [{ hex: '#1234567', role: 'text', variable: '--color-text' }],
      },
    },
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
        palette: [{ hex: 'red', role: 'text', variable: '--color-text' }],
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
    await expect(
      service.createArchive(analysis, outputDirectory),
    ).rejects.toThrow('Cannot generate style token archive');
  });

  describe('temporary archive lifecycle', () => {
    const completionTime = 1_700_000_000_000;
    let now: jest.SpyInstance<number, []>;

    beforeEach(() => {
      now = jest.spyOn(Date, 'now').mockReturnValue(completionTime);
    });

    afterEach(() => {
      now.mockRestore();
    });

    it('publishes an opaque ID only after completion and allows repeatable downloads', async () => {
      const lifecycleService = new GeneratorService();
      const archiveId = await lifecycleService.generateZip(populatedAnalysis);

      expect(archiveId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );

      const firstLease = await lifecycleService.acquire(archiveId);
      const secondLease = await lifecycleService.acquire(archiveId);

      await expect(readStream(firstLease.stream)).resolves.toEqual(
        await readStream(secondLease.stream),
      );
      await Promise.all([firstLease.release(), secondLease.release()]);
      await lifecycleService.onModuleDestroy();
    });

    it('rejects unknown, malformed, and path-like IDs without exposing storage details', async () => {
      const lifecycleService = new GeneratorService();

      for (const id of [
        '4ed8d3ba-8d91-4da6-8a64-07b8e1ed1b4d',
        'not-a-uuid',
        '../tokens.zip',
        '%2e%2e%2ftokens.zip',
      ]) {
        await expect(lifecycleService.acquire(id)).rejects.toThrow(
          'Archive unavailable',
        );
      }

      await lifecycleService.onModuleDestroy();
    });

    it('expires an archive at the exact completion-based TTL boundary', async () => {
      const lifecycleService = new GeneratorService();
      const archiveId = await lifecycleService.generateZip(populatedAnalysis);

      now.mockReturnValue(completionTime + 899_999);
      const validLease = await lifecycleService.acquire(archiveId);
      await validLease.release();

      now.mockReturnValue(completionTime + 900_000);
      await expect(lifecycleService.acquire(archiveId)).rejects.toThrow(
        'Archive unavailable',
      );
      await lifecycleService.onModuleDestroy();
    });

    it('keeps an acquired lease readable while expiry rejects later acquisitions', async () => {
      const lifecycleService = new GeneratorService();
      const archiveId = await lifecycleService.generateZip(populatedAnalysis);
      const lease = await lifecycleService.acquire(archiveId);

      now.mockReturnValue(completionTime + 900_000);
      await expect(lifecycleService.acquire(archiveId)).rejects.toThrow(
        'Archive unavailable',
      );
      await expect(readStream(lease.stream)).resolves.toEqual(
        expect.any(Buffer),
      );
      await lease.release();
      await lifecycleService.onModuleDestroy();
    });

    it('evicts a missing registered archive instead of serving another file', async () => {
      const lifecycleService = new GeneratorService();
      const archiveId = await lifecycleService.generateZip(populatedAnalysis);
      const archivePath = await findGeneratedArchive();

      await rm(archivePath);

      await expect(lifecycleService.acquire(archiveId)).rejects.toThrow(
        'Archive unavailable',
      );
      await expect(lifecycleService.acquire(archiveId)).rejects.toThrow(
        'Archive unavailable',
      );
      await lifecycleService.onModuleDestroy();
    });

    it('rejects a non-regular replacement without exposing its filesystem path', async () => {
      const lifecycleService = new GeneratorService();
      const archiveId = await lifecycleService.generateZip(populatedAnalysis);
      const archivePath = await findGeneratedArchive();

      await rm(archivePath);
      await mkdir(archivePath);

      await expect(lifecycleService.acquire(archiveId)).rejects.toThrow(
        'Archive unavailable',
      );
      await lifecycleService.onModuleDestroy();
    });

    it.each([
      ['a truncated archive', (archive: Buffer) => archive.subarray(0, 4)],
      [
        'an archive missing a required entry',
        (archive: Buffer) => {
          for (let offset = archive.indexOf('tokens.json'); offset >= 0;) {
            archive.write('absent.json', offset, 'utf8');
            offset = archive.indexOf('tokens.json', offset + 1);
          }
          return archive;
        },
      ],
    ])('evicts $label before streaming it', async (_label, mutateArchive) => {
      const lifecycleService = new GeneratorService();
      const archiveId = await lifecycleService.generateZip(populatedAnalysis);
      const archivePath = await findGeneratedArchive();

      await writeFile(archivePath, mutateArchive(await readFile(archivePath)));

      await expect(lifecycleService.acquire(archiveId)).rejects.toThrow(
        'Archive unavailable',
      );
      await lifecycleService.onModuleDestroy();
    });

    it('retire active leases during shutdown and prevents future acquisitions', async () => {
      const lifecycleService = new GeneratorService();
      const archiveId = await lifecycleService.generateZip(populatedAnalysis);
      const lease = await lifecycleService.acquire(archiveId);

      await lifecycleService.onModuleDestroy();

      await expect(lifecycleService.acquire(archiveId)).rejects.toThrow(
        'Archive unavailable',
      );
      expect((lease.stream as { destroyed: boolean }).destroyed).toBe(true);
      await lease.release();
    });
  });
});

async function findGeneratedArchive(): Promise<string> {
  const entries = await readdir(tmpdir(), { withFileTypes: true });
  const archives: string[] = [];
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith('style-cloner-generator-')
    ) {
      continue;
    }

    const privatePath = join(tmpdir(), entry.name);
    const files = await readdir(privatePath, { withFileTypes: true });
    const archive = files.find(
      (file) => file.isFile() && file.name.endsWith('.zip'),
    );
    if (archive) archives.push(join(privatePath, archive.name));
  }

  const newestArchive = await Promise.all(
    archives.map(async (path) => ({
      path,
      modifiedAt: (await stat(path)).mtimeMs,
    })),
  );
  newestArchive.sort((left, right) => right.modifiedAt - left.modifiedAt);
  if (newestArchive[0]) return newestArchive[0].path;

  throw new Error('Expected a generated archive');
}

async function readStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];

  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return Buffer.concat(chunks);
}

async function readZipEntries(
  archivePath: string,
): Promise<Map<string, string>> {
  const archive = await readFile(archivePath);
  const entries = parseCentralDirectory(archive);
  const contents = new Map<string, string>();

  for (const entry of entries) {
    const localNameLength = archive.readUInt16LE(entry.localHeaderOffset + 26);
    const localExtraLength = archive.readUInt16LE(entry.localHeaderOffset + 28);
    const dataStart =
      entry.localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressed = archive.subarray(
      dataStart,
      dataStart + entry.compressedSize,
    );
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
  const centralDirectoryOffset = archive.readUInt32LE(
    endOfCentralDirectory + 16,
  );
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
    const name = archive.toString(
      'utf8',
      offset + 46,
      offset + 46 + nameLength,
    );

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
