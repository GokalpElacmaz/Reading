import type { PdfEngineApi } from '../pdf/PdfEngine';
import type { ExtractedDoc } from '../pdf/types';
import { mathOcrNeedsPage, recognizeEquation, type EquationRect } from './ocr';

/** Check again at the client boundary before rendering a model-suggested box. */
export function safeRecrop(rect: EquationRect | undefined, original: EquationRect): rect is EquationRect {
  if (!rect || !['x', 'y', 'w', 'h'].every((k) => Number.isFinite(rect[k as keyof EquationRect]))) return false;
  if (rect.x < 0 || rect.y < 0 || rect.w <= 0 || rect.h <= 0 || rect.x + rect.w > 1.000001 || rect.y + rect.h > 1.000001) return false;
  const w = Math.min(rect.x + rect.w, original.x + original.w) - Math.max(rect.x, original.x);
  const h = Math.min(rect.y + rect.h, original.y + original.h) - Math.max(rect.y, original.y);
  const area = rect.w * rect.h;
  const oldArea = original.w * original.h;
  return w > 0 && h > 0 && w * h / Math.min(area, oldArea) >= 0.5 && area <= oldArea * 4 &&
    Math.max(...(['x', 'y', 'w', 'h'] as const).map((k) => Math.abs(rect[k] - original[k]))) >= 0.001;
}

export function equationContext(doc: ExtractedDoc, blockIndex: number, inline = false) {
  const target = doc.blocks[blockIndex];
  const text = (start: number, end: number) => doc.blocks.slice(start, end)
    .filter((b) => Math.abs(b.p - target.p) <= 1)
    .map((b) => b.latexFromSource ? b.latex ?? b.s : b.raw ?? b.s).join('\n');
  return {
    precedingText: text(Math.max(0, blockIndex - 3), blockIndex + (inline ? 1 : 0)).slice(-2400),
    followingText: text(blockIndex + 1, blockIndex + 4).slice(0, 2400),
  };
}

/** One page raster retained per document pass, regardless of equation count. */
export function createEquationRecognizer(engine: PdfEngineApi, docId: string, doc: ExtractedDoc) {
  let cachedPage = -1;
  let pageImage = '';
  return async (crop: {
    page: number; region: EquationRect; context: EquationRect; text?: string;
    px: number; quality: number; contextPx: number;
  }, blockIndex: number, inline = false, forceRecheck = false) => {
    const usePage = mathOcrNeedsPage();
    if (usePage && cachedPage !== crop.page) {
      pageImage = `data:image/jpeg;base64,${await engine.renderPage(docId, crop.page, 1600)}`;
      cachedPage = crop.page;
    }
    let region = crop.region;
    const history: unknown[] = [];
    const surrounding = equationContext(doc, blockIndex, inline);
    for (let attempt = 0; attempt < 2; attempt++) {
      const image = await engine.renderRegion(docId, crop.page, region, crop.px, crop.quality);
      // After recropping, the old context and glyph region are no longer valid
      // evidence for the new frame. The full page still supplies the context.
      const context = attempt === 0
        ? await engine.renderRegion(docId, crop.page, crop.context, crop.contextPx, 0.92)
        : undefined;
      const result = await recognizeEquation(image, context, attempt === 0 ? crop.text : undefined,
        doc.ocrText, forceRecheck, usePage ? {
          pageImage, cropRect: region, ...surrounding, cropAttempt: attempt,
        } : undefined);
      if (attempt === 0 && usePage && result?.verification?.action === 'recrop' && safeRecrop(result.retryRect, region)) {
        history.push({ stage: 'recrop', cropRect: region, verification: result.verification });
        region = result.retryRect;
        continue;
      }
      if (result?.verification && history.length) {
        result.verification.attempts = [...history, ...(result.verification.attempts ?? [])];
      }
      return result;
    }
    return null;
  };
}
