import { ParsedStyles } from '../parser/parser.service';
import { PaletteColor } from '../groq/groq.types';

/**
 * `ParsedStyles` with the raw `PaletteEntry[]` palette swapped for the
 * `PaletteColor[]` classification produced by `GroqService.analyze()`.
 * `typography`, `spacing`, `radii`, and `shadows` pass through unchanged.
 */
export type ClassifiedStyles = Omit<ParsedStyles, 'palette'> & {
  palette: PaletteColor[];
};

/**
 * Frontend-compatible result of a completed style analysis and package
 * generation. The download URL is relative so it does not trust request host
 * headers or disclose local archive storage.
 */
export interface Analysis extends ClassifiedStyles {
  downloadUrl: string;
  url: string;
}
