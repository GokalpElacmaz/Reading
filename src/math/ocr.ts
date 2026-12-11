const ENV_ENDPOINT = process.env.EXPO_PUBLIC_MATH_OCR_URL?.trim() ?? '';
const MIN_CONFIDENCE = 0.86;
export const OCR_DISABLED_SENTINEL = '__disabled__';

let overrideEndpoint: string | null = null;

/** Turn "192.168.0.10:8000" or "http://host:8000/" into a clean /v1/equation URL. */
export function normalizeOcrEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let url = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  url = url.replace(/\/+$/, '');
  if (!/\/v1\/equation$/i.test(url)) {
    url = `${url}/v1/equation`;
  }
  return url;
}

export function getMathOcrEndpoint(): string {
  if (overrideEndpoint === OCR_DISABLED_SENTINEL) return '';
  if (overrideEndpoint !== null) return overrideEndpoint;
  return ENV_ENDPOINT;
}

/** Apply a persisted override value read from SQLite meta (`null` = unset). */
export function applyMathOcrEndpointOverride(stored: string | null): string {
  overrideEndpoint = stored;
  resetMathOcrReachability();
  return getMathOcrEndpoint();
}

/** Compute the value to persist in SQLite meta and update the live endpoint. */
export function prepareMathOcrEndpoint(raw: string): { stored: string; active: string } {
  const normalized = normalizeOcrEndpoint(raw);
  const stored = normalized || (ENV_ENDPOINT ? OCR_DISABLED_SENTINEL : '');
  overrideEndpoint = stored || null;
  resetMathOcrReachability();
  return { stored, active: getMathOcrEndpoint() };
}

export type MathOcrHealth = {
  ok: boolean;
  ready?: boolean;
  model?: string;
  verifier?: string | null;
  error?: string;
};

export async function checkMathOcrHealth(customUrl?: string): Promise<MathOcrHealth> {
  const endpoint = customUrl != null ? normalizeOcrEndpoint(customUrl) : getMathOcrEndpoint();
  if (!endpoint) return { ok: false, error: 'No server address set' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  try {
    const healthUrl = endpoint.replace(/\/v1\/equation$/i, '/health');
    const res = await fetch(healthUrl, { signal: controller.signal });
    if (!res.ok) return { ok: false, error: `Server returned HTTP ${res.status}` };
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return {
      ok: true,
      ready: data?.ready !== false,
      model: typeof data?.model === 'string' ? data.model : undefined,
      verifier: typeof data?.pageVerifier === 'string'
        ? data.pageVerifier
        : typeof data?.verifier === 'string'
          ? data.verifier
          : null,
    };
  } catch (e: any) {
    return {
      ok: false,
      error: e?.name === 'AbortError' ? 'Connection timed out' : String(e?.message ?? 'Unreachable'),
    };
  } finally {
    clearTimeout(timer);
  }
}

export type EquationRect = { x: number; y: number; w: number; h: number };
export type EquationVerification = {
  action: 'accept' | 'recrop' | 'review' | 'retry';
  reason: string;
  model: string;
  checks: Record<string, unknown>;
  attempts: unknown[];
  cropRect?: EquationRect;
  cropAttempt?: number;
};
export type EquationEvidence = {
  pageImage: string;
  cropRect: EquationRect;
  precedingText: string;
  followingText: string;
  cropAttempt: number;
};

export type MathOcrResult = {
  latex: string;
  draft: string;
  confidence: number;
  verified: boolean;
  /** Equation number as printed, when the formula carried one. */
  number: string | null;
  verification?: EquationVerification;
  retryRect?: EquationRect;
};

export function mathOcrConfigured() {
  return !!getMathOcrEndpoint();
}

/**
 * Inline notation worth sending through the slow image recognizer.
 *
 * Almost none of it is. `ρ + p`, `Y = −HR`, `k ≠ 0`, `Ψ₂ = −M/R³` — that is
 * what inline maths in a physics paper looks like, and every character of it
 * is already in the text layer, correctly, including the superscripts. Setting
 * it as text is the same decision the LaTeX path makes for `$…$`, and for the
 * same reason: a symbol is a character.
 *
 * The rule used to admit anything with two non-word characters in it, which
 * came to 609 of 730 runs in two papers — 609 fifteen-second requests, ahead
 * of the display equations in the queue, to recover notation that was already
 * right. What is left is what a font genuinely cannot carry: a built-up
 * fraction, a radical, an integral or sum with limits.
 */
export function shouldRecognizeInlineMath(source: string | undefined): boolean {
  const s = (source ?? '').trim();
  if (s.length < 4) return false;
  const structural = /[\\^_{}]|\\frac|\\sqrt|\\int|\\sum|\\prod|[∫∑∏√⌠⎮]/.test(s);
  return structural || s.length > 40;
}

/**
 * A quick reachability probe, checked once per document before any equation is
 * sent. The recognition timeout is deliberately long — the model needs seconds
 * per formula — but that patience is only correct when something is listening.
 * On a phone pointed at an unreachable host it would otherwise mean a three
 * minute wait per equation, which is the difference between "slow import" and
 * "the app is broken".
 */
let reachableAt = 0;
let reachable = false;
let service: string | null = null;
let pageVerification = false;

export function mathOcrNeedsPage() {
  return pageVerification;
}

export function resetMathOcrReachability() {
  reachableAt = 0;
  reachable = false;
}

/**
 * The service as it last described itself — model, verifier, thresholds — or
 * null when it is not reachable. Stored with every rejection, so an equation
 * is only sent again when the service that would read it has changed.
 */
export function mathOcrService(): string | null {
  return reachable ? service : null;
}

/** JSON with sorted keys, so the same policy always reads the same. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => key !== 'ready')
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export async function mathOcrReachable(): Promise<boolean> {
  const endpoint = getMathOcrEndpoint();
  if (!endpoint) return false;
  if (Date.now() - reachableAt < 60_000) return reachable;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    const health = endpoint.replace(/\/v1\/equation$/, '/health');
    const res = await fetch(health, { signal: controller.signal });
    reachable = res.ok;
    if (res.ok) {
      const health = await res.json().catch(() => null);
      service = stable(health);
      pageVerification = typeof health?.pageVerifier === 'string' && !!health.pageVerifier;
    }
  } catch {
    reachable = false;
  } finally {
    clearTimeout(timer);
    reachableAt = Date.now();
  }
  return reachable;
}

/**
 * Calls an app-owned proxy. Provider credentials must never ship in the app.
 * The proxy accepts { image, mimeType } and returns { latex, confidence }.
 *
 * Behind that contract are two stages — UniMERNet reads the formula, then a
 * vision model checks the reading against the same image and decides what the
 * LaTeX actually is (`server/local_math_ocr.py`). Both of them are slow, and
 * both are only ever reached by a document that arrived without its LaTeX.
 *
 * `pageText` is sent with the image because the PDF is not only a picture: its
 * text layer holds the author's own characters for this region, in the wrong
 * order and with the structure gone. That is enough to tell a good reading
 * from a crop that framed a running head, and it is what lets an equation
 * reach the reader on a service with no verifier model configured.
 */
export async function recognizeEquation(
  jpegBase64: string,
  contextBase64?: string,
  pageText?: string,
  pageTextIsOcr?: boolean,
  forceRecheck = false,
  evidence?: EquationEvidence
): Promise<MathOcrResult | null> {
  const endpoint = getMathOcrEndpoint();
  if (!endpoint) return null;

  const controller = new AbortController();
  // A phone may not be on the same LAN as the local model. Recognition is an
  // enhancement, never a reason to hold the document pipeline for ever.
  // UniMERNet-base needs seconds per formula on a laptop GPU — 7.5 s measured
  // for a typical display equation — and the verification pass adds a model
  // call on top of that. A 3.5 s deadline aborted every request before the
  // model could answer, which is why equations stayed blank. Conversion
  // happens once, at import, so patience here is much cheaper than a
  // half-converted document.
  const timer = setTimeout(() => controller.abort(), 240_000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        image: `data:image/jpeg;base64,${jpegBase64}`,
        contextImage: contextBase64
          ? `data:image/jpeg;base64,${contextBase64}`
          : undefined,
        mimeType: 'image/jpeg',
        // The glyphs extraction read out of this very region. Their structure
        // is lost — that is the whole reason recognition exists — but the
        // characters came out of the file, so they are what a reading can be
        // checked against when no model is there to look at the image.
        pageText: pageText || undefined,
        // On a scanned book the "text layer" is itself a recognition, and a
        // poor one — "!MF{M) = \JM - / T In cosh/?(JM + # )". Saying so is
        // what stops it being used as the authority on what the page holds.
        pageTextIsOcr: pageTextIsOcr || undefined,
        // A reader explicitly reported this equation as suspicious. Make the
        // server run the wider second crop even if the first pass would have
        // satisfied its normal fast-path checks.
        forceRecheck: forceRecheck || undefined,
        ...evidence,
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`math OCR returned ${response.status}`);
    const value = (await response.json()) as {
      latex?: unknown;
      draft?: unknown;
      confidence?: unknown;
      verified?: unknown;
      number?: unknown;
      verification?: EquationVerification;
      retryRect?: EquationRect;
    };
    const raw = typeof value.latex === 'string' ? cleanLatex(value.latex) : '';
    const split = splitEquationNumber(raw);
    const latex = split.tex;
    const number = typeof value.number === 'string' ? value.number : split.number;
    const confidence = typeof value.confidence === 'number' ? value.confidence : 0;
    const draft = typeof value.draft === 'string' ? cleanLatex(value.draft) : raw;
    const verified = value.verified === true;
    if ((!latex && !value.verification) || latex.length > 12_000) return null;
    return {
      latex, draft, confidence, number,
      verified: !!latex && verified && confidence >= MIN_CONFIDENCE &&
        (!value.verification || value.verification.action === 'accept'),
      verification: value.verification,
      retryRect: value.retryRect,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Recognition returns the equation number as part of the formula — "… \qquad
 * (8)". Typeset like that it sits inline instead of in the margin, and the
 * number is worth keeping separately: it is what lets a recognised equation be
 * matched against the author's own source, where the same number appears.
 */
function splitEquationNumber(latex: string): { tex: string; number: string | null } {
  const m = latex.match(/^(.*?)(?:\\[,;:!]|\\q?quad|\\hfill|\s)*\(\s*([0-9]+(?:\.[0-9]+)?[a-z]?)\s*\)\s*$/s);
  if (!m || !m[1].trim()) return { tex: latex, number: null };
  return { tex: m[1].trim(), number: m[2] };
}

function cleanLatex(value: string) {
  let latex = value.trim();
  if (latex.startsWith('```') && latex.endsWith('```')) {
    latex = latex.replace(/^```(?:latex|tex)?\s*/i, '').replace(/\s*```$/, '');
  }
  latex = latex.replace(/^\s*\\\[|\\\]\s*$/g, '').replace(/^\s*\$\$|\$\$\s*$/g, '');
  return latex.trim();
}
