import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { AnalyzeService } from '../src/analyze/analyze.service';
import { configureApp } from '../src/configure-app';

jest.mock('puppeteer', () => ({ __esModule: true, default: {} }));
jest.mock('groq-sdk', () => ({ __esModule: true, default: jest.fn() }));

describe('API application (e2e)', () => {
  let app: INestApplication<App>;
  const origin = 'https://frontend.example';
  const result = { downloadUrl: '/api/download/example' };
  const analyze = jest.fn().mockResolvedValue(result);

  beforeEach(async () => {
    analyze.mockClear();
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ConfigService)
      .useValue({
        get: (key: string) => (key === 'FRONTEND_URL' ? origin : undefined),
      })
      .overrideProvider(AnalyzeService)
      .useValue({ analyze })
      .compile();
    app = moduleFixture.createNestApplication<INestApplication<App>>();
    configureApp(app);
    await app.init();
  });

  afterEach(async () => {
    await app?.close();
  });

  it('keeps the unimplemented root route unavailable', async () => {
    await request(app.getHttpServer()).get('/').expect(404);
  });

  it('allows JSON POST preflight from the configured frontend', async () => {
    await request(app.getHttpServer())
      .options('/api/analyze')
      .set('Origin', origin)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type')
      .expect(204)
      .expect('Access-Control-Allow-Origin', origin)
      .expect('Access-Control-Allow-Headers', /content-type/i);
  });

  it('does not authorize an unrelated browser origin', async () => {
    const response = await request(app.getHttpServer())
      .options('/api/analyze')
      .set('Origin', 'https://untrusted.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(analyze).not.toHaveBeenCalled();
  });

  it('preserves the analysis response for the configured frontend', async () => {
    await request(app.getHttpServer())
      .post('/api/analyze')
      .set('Origin', origin)
      .send({ url: 'https://target.example' })
      .expect(201)
      .expect('Access-Control-Allow-Origin', origin)
      .expect(result);
    expect(analyze).toHaveBeenCalledWith('https://target.example');
  });

  it('preserves missing archive responses without an Origin header', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/download/not-a-uuid')
      .expect(404);
    expect(response.body).toEqual({
      statusCode: 404,
      message: 'Archive unavailable',
      error: 'Not Found',
    });
  });
});
