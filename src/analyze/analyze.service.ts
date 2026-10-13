import { Injectable } from '@nestjs/common';
import { ScraperService } from '../scraper/scraper.service';
import { ParserService } from '../parser/parser.service';
import { GroqService } from '../groq/groq.service';
import { GeneratorService } from '../generator/generator.service';
import { Analysis, ClassifiedStyles } from './analyze.types';

@Injectable()
export class AnalyzeService {
  constructor(
    private readonly scraper: ScraperService,
    private readonly parser: ParserService,
    private readonly groq: GroqService,
    private readonly generator: GeneratorService,
  ) {}

  /**
   * Sprint 1+2 pipeline: scrape raw computed styles, parse them into
   * deduped design tokens, then classify the palette into semantic
   * `{ hex, role, variable }` entries via Groq. A Groq failure propagates
   * uncaught — no partial/unclassified fallback is returned.
   *
   * After classification, GeneratorService publishes a completed archive under
   * an opaque ID. Generation failures propagate so no partial analysis can
   * expose a fabricated download URL.
   */
  async analyze(url: string): Promise<Analysis> {
    const rawStyles = await this.scraper.scrape(url);
    const parsed = this.parser.parse(rawStyles);
    const palette = await this.groq.analyze(parsed.palette);
    const classifiedStyles: ClassifiedStyles = { ...parsed, palette };
    const downloadId = await this.generator.generateZip(classifiedStyles);

    return this.createAnalysis(url, classifiedStyles, downloadId);
  }

  private createAnalysis(
    url: string,
    classifiedStyles: ClassifiedStyles,
    downloadId: string,
  ): Analysis {
    return {
      ...classifiedStyles,
      downloadUrl: `/api/download/${downloadId}`,
      url,
    };
  }
}
