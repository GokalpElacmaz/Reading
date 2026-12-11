import { characterAgreement } from '../arxiv/match';
import type { Block, ExtractedDoc, InlineRun } from '../pdf/types';
import { legacyRecognitionFile, recognitionFile, writeText } from '../storage/paths';
import { fnv1a } from '../util/hash';
import type { EquationVerification } from './ocr';

/**
 * Recognitions outlive the layout they were made for. A layout is rebuilt
 * whenever extraction improves; a recognition costs seconds to minutes and is
 * kept.
 *
 * Version 6 anchors each result to what it was read from — its page, its
 * region and the glyphs the page set there — rather than to a block index.
 * Index keys moved with the layout: any change to detection renumbers the
 * blocks, and a verified formula was then typeset over whichever equation had
 * taken its number. Nothing reported it; the reader simply showed the wrong
 * mathematics with full confidence.
 *
 * Author-provided TeX is stored with the layout and is never touched here.
 */
export const RECOGNITION_VERSION = 6;
/** The index-keyed format. Adopted once, by `adoptIndexedRecognitions`. */
const INDEXED_VERSION = 5;

type Rect = { x: number; y: number; w: number; h: number };

export type RecognitionResult = {
  latex: string;
  draft: string;
  confidence: number;
  verified: boolean;
  number: string | null;
  verification?: EquationVerification;
};

/** Where a recognition was read from. */
export type RecognitionAnchor = {
  kind: 'block' | 'run';
  p: number;
  r: Rect;
  /** The glyphs extraction read from that region: `raw` or a run's `source`. */
  text: string;
};

export type RecognitionJob = {
  state: 'pending' | 'running' | 'verified' | 'rejected' | 'retryable';
  updatedAt: number;
  error?: string;
  /**
   * The recognition service's policy when this was decided. A rejection is a
   * statement about that service: the same model, thresholds and verifier will
   * reject the same crop again, so it is not sent again — but a different
   * service (a verifier key added, a threshold moved) deserves another look.
   * Before this, every launch re-sent every rejected equation in the library.
   */
  service?: string;
};

type Entry = { anchor: RecognitionAnchor; result?: RecognitionResult; job?: RecognitionJob };
type RecognitionStore = { version: number; entries: Record<string, Entry> };

export function blockAnchor(block: Block | undefined): RecognitionAnchor | null {
  if (!block || block.t !== 'math' || !block.r) return null;
  return { kind: 'block', p: block.p, r: block.r, text: block.raw ?? '' };
}

export function runAnchor(run: InlineRun | undefined): RecognitionAnchor | null {
  if (!run || run.t !== 'math' || !run.r || run.p == null) return null;
  return { kind: 'run', p: run.p, r: run.r, text: run.source };
}

function normalText(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

function anchorKey(anchor: RecognitionAnchor): string {
  const q = (n: number) => Math.round(n * 1000);
  const { r } = anchor;
  return `${anchor.kind}:${anchor.p}:${q(r.x)}:${q(r.y)}:${q(r.w)}:${q(r.h)}:${fnv1a(normalText(anchor.text))}`;
}

// Every equation row asks for its recognition on mount, and the reader has
// hundreds of them. Parsing the file for each of those was the dominant cost
// of scrolling a recognised paper, so the store lives in memory and the file
// is only its persistence.
const memory = new Map<string, RecognitionStore>();

function readStore(docId: string): RecognitionStore {
  const cached = memory.get(docId);
  if (cached) return cached;
  let store: RecognitionStore = { version: RECOGNITION_VERSION, entries: {} };
  const file = recognitionFile(docId);
  if (file.exists && file.size) {
    try {
      const text = file.textSync();
      const value = JSON.parse(text) as { version?: number; entries?: Record<string, Entry> };
      if (value.version === RECOGNITION_VERSION && value.entries) {
        store = { version: RECOGNITION_VERSION, entries: value.entries };
      } else if (value.version === INDEXED_VERSION) {
        // Its keys only mean something against the layout that produced them,
        // which only the processor holds. Set it aside before anything can
        // overwrite it, and let the processor adopt it.
        const legacy = legacyRecognitionFile(docId);
        if (!legacy.exists) writeText(legacy, text);
      }
    } catch {
      // A corrupt optional recognition cache must never affect readable text.
    }
  }
  memory.set(docId, store);
  return store;
}

function writeStore(docId: string, store: RecognitionStore) {
  memory.set(docId, store);
  writeText(recognitionFile(docId), JSON.stringify(store));
}

export function getRecognition(docId: string, anchor: RecognitionAnchor | null) {
  if (!anchor) return null;
  return readStore(docId).entries[anchorKey(anchor)]?.result ?? null;
}

/** One write per outcome: the result, if any, and the job state together. */
export function recordRecognition(
  docId: string,
  anchor: RecognitionAnchor,
  outcome: {
    result?: RecognitionResult;
    state: RecognitionJob['state'];
    error?: string;
    service?: string | null;
  }
) {
  const store = readStore(docId);
  const key = anchorKey(anchor);
  const previous = store.entries[key];
  store.entries[key] = {
    anchor,
    result: outcome.result ?? previous?.result,
    job: {
      state: outcome.state,
      updatedAt: Date.now(),
      error: outcome.error,
      service: outcome.service ?? undefined,
    },
  };
  writeStore(docId, store);
}

export function markRecognitionJobsPending(docId: string, anchors: RecognitionAnchor[]) {
  if (!anchors.length) return;
  const store = readStore(docId);
  const updatedAt = Date.now();
  for (const anchor of anchors) {
    const key = anchorKey(anchor);
    const previous = store.entries[key];
    if (previous?.job?.state === 'verified') continue;
    store.entries[key] = { anchor, result: previous?.result, job: { state: 'pending', updatedAt } };
  }
  writeStore(docId, store);
}

/**
 * Whether this notation still needs the recogniser. `service` is the current
 * service's fingerprint, or null when it is not known — in which case a
 * rejection stands, because nothing says the answer would be different.
 */
export function recognitionOutstanding(
  docId: string,
  anchor: RecognitionAnchor,
  service: string | null
): boolean {
  const entry = readStore(docId).entries[anchorKey(anchor)];
  if (entry?.result?.verified) return false;
  if (entry?.job?.state === 'rejected') return service != null && entry.job.service !== service;
  return true;
}

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const shared = w * h;
  return shared / (a.w * a.h + b.w * b.h - shared);
}

/**
 * How confidently a stored entry belongs to a target in a rebuilt layout.
 *
 * Framing moves between layout versions — a crop is clamped, a row absorbed —
 * so an exact region match is too strict. The same glyphs roughly where they
 * were is the strong signal. A region that has changed shape and glyphs is
 * only kept when its formula still accounts for what the page now sets there.
 */
function belongs(target: RecognitionAnchor, entry: Entry): number {
  const { anchor } = entry;
  if (anchor.kind !== target.kind || anchor.p !== target.p) return 0;
  const iou = overlap(anchor.r, target.r);
  const text = normalText(target.text);
  if (text && text === normalText(anchor.text) && iou > 0.1) return 1 + iou;
  if (iou < 0.6 || !entry.result?.verified) return 0;
  return characterAgreement(entry.result.latex, target.text) >= 0.45 ? iou : 0;
}

/**
 * Re-anchor the store to this layout and apply its verified results.
 *
 * Exact anchors first, then a best-first assignment for the rest, each entry
 * claimed by at most one target. Entries nothing in the layout claims are
 * dropped with it.
 */
export function applyRecognitions(docId: string, doc: ExtractedDoc) {
  const store = readStore(docId);
  type Target = { anchor: RecognitionAnchor; key: string; apply: (result: RecognitionResult) => void };
  const targets: Target[] = [];
  doc.blocks.forEach((block) => {
    const anchor = block.latexFromSource ? null : blockAnchor(block);
    if (anchor) {
      targets.push({
        anchor,
        key: anchorKey(anchor),
        apply: (result) => {
          block.latex = result.latex;
          block.latexConfidence = result.confidence;
        },
      });
    }
    block.runs?.forEach((run) => {
      if (run.t !== 'math' || run.latex) return;
      const runAt = runAnchor(run);
      if (!runAt) return;
      targets.push({
        anchor: runAt,
        key: anchorKey(runAt),
        apply: (result) => {
          run.latex = result.latex;
          run.latexConfidence = result.confidence;
        },
      });
    });
  });

  const claimed = new Map<Target, Entry>();
  const used = new Set<string>();
  for (const target of targets) {
    const entry = store.entries[target.key];
    if (entry && !used.has(target.key)) {
      claimed.set(target, entry);
      used.add(target.key);
    }
  }
  const pairs: { target: Target; key: string; score: number }[] = [];
  const loose = Object.keys(store.entries).filter((key) => !used.has(key));
  if (loose.length) {
    for (const target of targets) {
      if (claimed.has(target)) continue;
      for (const key of loose) {
        const score = belongs(target.anchor, store.entries[key]);
        if (score > 0) pairs.push({ target, key, score });
      }
    }
    pairs.sort((a, b) => b.score - a.score);
    for (const pair of pairs) {
      if (claimed.has(pair.target) || used.has(pair.key)) continue;
      claimed.set(pair.target, store.entries[pair.key]);
      used.add(pair.key);
    }
  }

  const entries: Record<string, Entry> = {};
  let moved = Object.keys(store.entries).length !== claimed.size;
  claimed.forEach((entry, target) => {
    if (entry.anchor !== target.anchor && anchorKey(entry.anchor) !== target.key) moved = true;
    entries[target.key] = { ...entry, anchor: target.anchor };
    if (entry.result?.verified) target.apply(entry.result);
  });
  if (moved) writeStore(docId, { version: RECOGNITION_VERSION, entries });
}

/**
 * Bring an index-keyed store forward, once, against the layout its indices
 * referred to — the one on disk before this pass rewrites it.
 *
 * Only verified results are carried, and only when the formula still accounts
 * for the glyphs its block holds: an index key may already have drifted under
 * an earlier layout change, and adopting it would make that permanent. What
 * fails the check is simply recognised again.
 */
export function adoptIndexedRecognitions(docId: string, previous: Block[] | null) {
  readStore(docId);
  const legacy = legacyRecognitionFile(docId);
  if (!legacy.exists) return;
  const store = readStore(docId);
  try {
    const value = JSON.parse(legacy.textSync()) as {
      version?: number;
      results?: Record<string, RecognitionResult>;
    };
    if (value.version === INDEXED_VERSION && value.results && previous) {
      for (const [key, result] of Object.entries(value.results)) {
        if (!result?.verified || !result.latex) continue;
        const m = /^b:(\d+)(?::r:(\d+))?$/.exec(key);
        if (!m) continue;
        const block = previous[Number(m[1])];
        const anchor = m[2] == null ? blockAnchor(block) : runAnchor(block?.runs?.[Number(m[2])]);
        if (!anchor || characterAgreement(result.latex, anchor.text) < 0.45) continue;
        const at = anchorKey(anchor);
        if (store.entries[at]?.result?.verified) continue;
        store.entries[at] = { anchor, result, job: { state: 'verified', updatedAt: Date.now() } };
      }
    }
  } catch {
    // Unreadable: the equations are recognised again, which is the safe loss.
  }
  // Written even when empty, so the index-keyed file is never adopted twice
  // against a different layout.
  writeStore(docId, store);
  legacy.delete();
}

/** Remove pre-versioning OCR embedded in PDF layouts; exact TeX is preserved. */
export function discardLegacyRecognitions(doc: ExtractedDoc) {
  if (doc.source === 'tex') return;
  doc.blocks.forEach((block) => {
    if (block.t === 'math' && block.latex && !block.latexFromSource) {
      delete block.latex;
      delete block.latexConfidence;
    }
    block.runs?.forEach((run) => {
      if (run.t === 'math' && run.latexConfidence != null) {
        delete run.latex;
        delete run.latexConfidence;
      }
    });
  });
}
