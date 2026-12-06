import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { pipeline } from 'node:stream/promises';
import { GeneratorService } from '../generator/generator.service';
import { AnalyzeService } from './analyze.service';

const ARCHIVE_CONTENT_TYPE = 'application/zip';
const ARCHIVE_DISPOSITION = 'attachment; filename="style-tokens.zip"';

@Controller('api')
export class AnalyzeController {
  constructor(
    private readonly analyzeService: AnalyzeService,
    private readonly generator: GeneratorService,
  ) {}

  @Post('analyze')
  analyze(@Body() body: { url: string }) {
    return this.analyzeService.analyze(body.url);
  }

  @Get('download/:id')
  async download(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const lease = await this.acquireArchive(id);
    let releasePromise: Promise<void> | undefined;
    const release = (): Promise<void> => {
      releasePromise ??= lease.release();
      return releasePromise;
    };

    res.once('close', () => {
      lease.stream.destroy();
      void release();
    });
    this.setDownloadHeaders(res);

    try {
      await pipeline(lease.stream, res);
    } catch {
      if (!res.headersSent) {
        this.clearDownloadHeaders(res);
        res.status(500).json({ message: 'Download failed' });
      } else {
        res.destroy();
      }
    } finally {
      await release();
    }
  }

  private async acquireArchive(id: string) {
    try {
      return await this.generator.acquire(id);
    } catch {
      throw new NotFoundException('Archive unavailable');
    }
  }

  private setDownloadHeaders(res: Response): void {
    res.setHeader('Content-Type', ARCHIVE_CONTENT_TYPE);
    res.setHeader('Content-Disposition', ARCHIVE_DISPOSITION);
  }

  private clearDownloadHeaders(res: Response): void {
    res.removeHeader('Content-Type');
    res.removeHeader('Content-Disposition');
  }
}
