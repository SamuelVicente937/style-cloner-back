import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { get } from 'node:http';
import type { Server } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import request from 'supertest';
import type { Response } from 'supertest';
import { AnalyzeController } from './analyze.controller';
import { AnalyzeService } from './analyze.service';
import { GeneratorService } from '../generator/generator.service';
import type { ClassifiedStyles } from './analyze.types';

jest.mock('puppeteer', () => ({ __esModule: true, default: {} }));
jest.mock('groq-sdk', () => ({ __esModule: true, default: jest.fn() }));

interface DownloadLease {
  release: jest.Mock<Promise<void>>;
  stream: Readable;
}

const archiveId = '5a7b3f19-1a0c-4d12-8c1c-06e7c1f9a2d3';
const archiveContents = Buffer.from('complete ZIP archive bytes');
const classifiedStyles: ClassifiedStyles = {
  palette: [],
  radii: [],
  shadows: [],
  spacing: [],
  typography: { families: [], sizes: [], weights: [] },
};

function parseArchive(
  response: Response,
  callback: (error: Error | null, body: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  response.on('data', (chunk: Buffer) => chunks.push(chunk));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', (error: Error) => callback(error, Buffer.alloc(0)));
}

describe('AnalyzeController download route', () => {
  let app: INestApplication<Server>;
  let acquire: jest.Mock<Promise<DownloadLease>, [string]>;

  const createLease = (
    stream = Readable.from([archiveContents]),
  ): DownloadLease => ({
    release: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
    stream,
  });

  beforeEach(async () => {
    acquire = jest
      .fn<Promise<DownloadLease>, [string]>()
      .mockResolvedValue(createLease());

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AnalyzeController],
      providers: [
        { provide: AnalyzeService, useValue: { analyze: jest.fn() } },
        { provide: GeneratorService, useValue: { acquire } },
      ],
    }).compile();

    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('downloads a registered archive twice as a safe ZIP attachment', async () => {
    acquire
      .mockResolvedValueOnce(createLease())
      .mockResolvedValueOnce(createLease());

    const first = await request(app.getHttpServer())
      .get(`/api/download/${archiveId}`)
      .buffer(true)
      .parse(parseArchive)
      .expect(200)
      .expect('Content-Type', /application\/zip/)
      .expect('Content-Disposition', 'attachment; filename="style-tokens.zip"');
    const second = await request(app.getHttpServer())
      .get(`/api/download/${archiveId}`)
      .buffer(true)
      .parse(parseArchive)
      .expect(200)
      .expect('Content-Type', /application\/zip/)
      .expect('Content-Disposition', 'attachment; filename="style-tokens.zip"');

    expect(first.body).toEqual(archiveContents);
    expect(second.body).toEqual(archiveContents);
    expect(acquire).toHaveBeenNthCalledWith(1, archiveId);
    expect(acquire).toHaveBeenNthCalledWith(2, archiveId);
  });

  it('streams a real generated archive through the HTTP route', async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AnalyzeController],
      providers: [
        { provide: AnalyzeService, useValue: { analyze: jest.fn() } },
        GeneratorService,
      ],
    }).compile();
    const integrationApp =
      module.createNestApplication<INestApplication<Server>>();
    await integrationApp.init();
    const generator = module.get<GeneratorService>(GeneratorService);

    try {
      const generatedArchiveId = await generator.generateZip(classifiedStyles);
      const response = await request(integrationApp.getHttpServer())
        .get(`/api/download/${generatedArchiveId}`)
        .buffer(true)
        .parse(parseArchive)
        .expect(200)
        .expect('Content-Type', /application\/zip/)
        .expect(
          'Content-Disposition',
          'attachment; filename="style-tokens.zip"',
        );

      const body = response.body as Buffer;
      expect(body.subarray(0, 2).toString()).toBe('PK');
    } finally {
      await integrationApp.close();
    }
  });

  it.each([
    ['malformed identifier', 'not-a-uuid'],
    ['encoded traversal identifier', '%2e%2e'],
    ['encoded separator identifier', '%2Fetc%2Fpasswd'],
    ['unknown canonical UUID', '4b2f9988-0a55-4a20-9c0e-3f1ba267cd8a'],
  ])('returns a path-free 404 for a %s', async (_case, id) => {
    acquire.mockRejectedValueOnce(new NotFoundException('Archive unavailable'));

    const response = await request(app.getHttpServer())
      .get(`/api/download/${id}`)
      .expect(404);

    expect(response.text).not.toMatch(
      /style-cloner-generator|[A-Z]:\\|\/tmp\//i,
    );
    expect(response.text).not.toContain('style-tokens.zip');
  });

  it('keeps an already acquired transfer available while a later acquisition is unavailable', async () => {
    const stream = new PassThrough();
    const firstLease = createLease(stream);
    let resolveFirstAcquisition: () => void;
    const firstAcquired = new Promise<void>((resolve) => {
      resolveFirstAcquisition = resolve;
    });
    acquire
      .mockImplementationOnce(() => {
        resolveFirstAcquisition();
        return Promise.resolve(firstLease);
      })
      .mockRejectedValueOnce(new NotFoundException('Archive unavailable'));

    const firstDownload = request(app.getHttpServer())
      .get(`/api/download/${archiveId}`)
      .buffer(true)
      .parse(parseArchive)
      .then((response) => response);

    await firstAcquired;
    const laterDownload = await request(app.getHttpServer())
      .get(`/api/download/${archiveId}`)
      .expect(404);
    stream.end(archiveContents);
    const firstResponse = await firstDownload;

    expect(laterDownload.text).not.toMatch(/style-cloner-generator|[A-Z]:\\/i);
    expect(firstResponse.status).toBe(200);
    expect(firstResponse.body).toEqual(archiveContents);
    expect(firstLease.release).toHaveBeenCalled();
  });

  it('terminates a transfer when its stream fails after attachment headers start', async () => {
    const stream = new Readable({
      read() {
        this.push(archiveContents);
        this.destroy(new Error('disk read failed'));
      },
    });
    const lease = createLease(stream);
    acquire.mockResolvedValueOnce(lease);

    await expect(
      request(app.getHttpServer()).get(`/api/download/${archiveId}`),
    ).rejects.toThrow(/aborted|socket hang up/i);

    expect(lease.release).toHaveBeenCalled();
  });

  it('releases an acquired archive when the client aborts a transfer', async () => {
    const stream = new PassThrough();
    const lease = createLease(stream);
    let resolveRelease: () => void;
    const released = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });
    lease.release.mockImplementation(() => {
      resolveRelease();
      return Promise.resolve();
    });
    acquire.mockResolvedValueOnce(lease);
    await app.listen(0);
    const address = app.getHttpServer().address();

    if (!address || typeof address === 'string') {
      throw new Error('Test server did not expose a TCP address');
    }

    const aborted = new Promise<void>((resolve, reject) => {
      const client = get(
        {
          host: '127.0.0.1',
          path: `/api/download/${archiveId}`,
          port: address.port,
        },
        (response) => {
          response.once('data', () => {
            client.destroy();
            resolve();
          });
        },
      );
      client.once('error', () => resolve());
      client.once('timeout', () => reject(new Error('Client abort timed out')));
      client.setTimeout(1_000);
    });

    stream.write(archiveContents);
    await aborted;
    let releaseTimeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        released,
        new Promise<void>((_, reject) => {
          releaseTimeout = setTimeout(
            () => reject(new Error('Lease was not released after abort')),
            1_000,
          );
        }),
      ]);
    } finally {
      if (releaseTimeout) clearTimeout(releaseTimeout);
    }

    expect(lease.release).toHaveBeenCalledTimes(1);
  });
});
