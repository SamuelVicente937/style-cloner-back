import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export function configureApp(app: INestApplication): void {
  const config = app.get(ConfigService);
  app.enableCors({
    origin: [config.get<string>('FRONTEND_URL') ?? 'http://localhost:5173'],
  });
}
