import type { PdfEngineApi } from '../pdf/PdfEngine';
import {
  equationCropFile,
  equationCropMetaFile,
  sourceFile,
  writeBase64,
  writeText,
} from '../storage/paths';
import { fnv1a } from '../util/hash';

export type CachedEquationCrop = {
  uri: string;
  w: number;
  h: number;
  scale: number;
};

type Rect = { x: number; y: number; w: number; h: number };
type Tint = { bg: string; fg: string };
export type EquationCropMask = { seed?: Rect; forbid?: Rect[] };

const CROP_ALGO_VERSION = 3;
const memoryCache = new Map<string, CachedEquationCrop>();
const inflight = new Map<string, Promise<CachedEquationCrop | null>>();

export function equationCropKey(
  page: number,
  rect: Rect,
  tint: Tint,
  targetPx: number,
  mask?: EquationCropMask
): string {
  const q = (n: number) => Math.round(n * 10000);
  const seedSig = mask?.seed
    ? `:s${q(mask.seed.x)},${q(mask.seed.y)},${q(mask.seed.w)},${q(mask.seed.h)}`
    : '';
  const forbidSig = mask?.forbid?.length ? `:f${mask.forbid.length}` : '';
  const raw = `v${CROP_ALGO_VERSION}:${page}:${q(rect.x)}:${q(rect.y)}:${q(rect.w)}:${q(rect.h)}:${targetPx}:${tint.bg}:${tint.fg}${seedSig}${forbidSig}`;
  return fnv1a(raw);
}

/** Synchronous disk/memory lookup so re-mounted virtualised rows never flicker. */
export function getCachedEquationCrop(
  docId: string,
  page: number,
  rect: Rect,
  tint: Tint,
  targetPx = 1280,
  mask?: EquationCropMask
): CachedEquationCrop | null {
  const key = equationCropKey(page, rect, tint, targetPx, mask);
  const fullKey = `${docId}:${key}`;
  const hit = memoryCache.get(fullKey);
  if (hit) return hit;

  const img = equationCropFile(docId, key);
  const meta = equationCropMetaFile(docId, key);
  if (!img.exists || img.size <= 0 || !meta.exists) return null;
  try {
    const parsed = JSON.parse(meta.textSync()) as { w?: number; h?: number; scale?: number };
    if (parsed.w && parsed.h && parsed.scale) {
      const value: CachedEquationCrop = {
        uri: img.uri,
        w: parsed.w,
        h: parsed.h,
        scale: parsed.scale,
      };
      memoryCache.set(fullKey, value);
      return value;
    }
  } catch {
    // Re-render cleanly if metadata is unreadable.
  }
  return null;
}

/**
 * Render and cache a lossless, paper-matched PNG crop of a PDF equation.
 * Deduplicated per (docId, rect, tint, targetPx) so rapid scrolls never double-render.
 */
export function loadEquationCrop(
  engine: PdfEngineApi,
  docId: string,
  page: number,
  rect: Rect,
  tint: Tint,
  targetPx = 1280,
  mask?: EquationCropMask
): Promise<CachedEquationCrop | null> {
  if (!sourceFile(docId).exists) return Promise.resolve(null);

  const cached = getCachedEquationCrop(docId, page, rect, tint, targetPx, mask);
  if (cached) return Promise.resolve(cached);

  const key = equationCropKey(page, rect, tint, targetPx, mask);
  const fullKey = `${docId}:${key}`;
  const running = inflight.get(fullKey);
  if (running) return running;

  const task = (async (): Promise<CachedEquationCrop | null> => {
    try {
      const out = await engine.renderEquationCrop(docId, page, rect, targetPx, tint, mask);
      if (!out.base64 || out.w <= 0 || out.h <= 0 || out.scale <= 0) return null;
      const img = equationCropFile(docId, key);
      const meta = equationCropMetaFile(docId, key);
      writeBase64(img, out.base64);
      writeText(meta, JSON.stringify({ w: out.w, h: out.h, scale: out.scale }));
      const value: CachedEquationCrop = {
        uri: img.uri,
        w: out.w,
        h: out.h,
        scale: out.scale,
      };
      memoryCache.set(fullKey, value);
      return value;
    } catch (error) {
      console.warn('[equation-crop] render failed', docId, page, error);
      return null;
    } finally {
      inflight.delete(fullKey);
    }
  })();

  inflight.set(fullKey, task);
  return task;
}

/** Clear in-memory crop pointers when a document's layout is rebuilt. */
export function evictEquationCropMemory(docId: string) {
  const prefix = `${docId}:`;
  for (const key of memoryCache.keys()) {
    if (key.startsWith(prefix)) memoryCache.delete(key);
  }
}
