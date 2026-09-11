import { inflate } from 'pako';

/**
 * arXiv client. Two jobs: offer what was posted today, and fetch one paper by
 * id. The second matters more than it looks — when a PDF comes from arXiv we
 * can also fetch the author's own LaTeX, which makes its equations exact
 * instead of recognised. See `source.ts`.
 *
 * arXiv asks for no more than one request every three seconds.
 */

const API = 'https://export.arxiv.org/api/query';
const MIN_GAP_MS = 3000;

export type ArxivPaper = {
  id: string;
  title: string;
  authors: string[];
  summary: string;
  categories: string[];
  published: string;
  pdfUrl: string;
};

let lastRequest = 0;

async function polite<T>(fn: () => Promise<T>): Promise<T> {
  const wait = MIN_GAP_MS - (Date.now() - lastRequest);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequest = Date.now();
  return fn();
}

/** Accepts "1609.08810", "arXiv:1609.08810v2", a URL, or old-style "gr-qc/0602001". */
export function normalizeArxivId(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  const fromUrl = raw.match(/arxiv\.org\/(?:abs|pdf|html|e-print)\/([^\s?#]+)/i);
  const candidate = (fromUrl ? fromUrl[1] : raw)
    .replace(/^arxiv:/i, '')
    .replace(/\.pdf$/i, '')
    .trim();
  // The separator is whatever the phone's keyboard put there. On a Turkish
  // layout the dot key can land a "Ş"; a space, dash or nothing at all are all
  // just as likely. The two digit groups are the identifying part.
  const modern = candidate.replace(/^(\d{4})[^\dA-Za-z]?(\d{4,5})(v\d+)?$/i, '$1.$2$3');
  if (/^\d{4}\.\d{4,5}(v\d+)?$/.test(modern)) return modern;
  if (/^[a-z-]+(\.[A-Z]{2})?\/\d{7}(v\d+)?$/i.test(candidate)) return candidate;
  return null;
}

function decodeEntities(s: string) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function tag(entry: string, name: string): string {
  const m = entry.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? decodeEntities(m[1].replace(/\s+/g, ' ').trim()) : '';
}

/**
 * The Atom feed is small and regular, so it is read with regexes rather than
 * pulling in an XML parser for one endpoint.
 */
function parseFeed(xml: string): ArxivPaper[] {
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? [];
  const papers: ArxivPaper[] = [];
  for (const entry of entries) {
    const rawId = tag(entry, 'id');
    const id = rawId.replace(/^.*abs\//, '');
    if (!id) continue;
    const authors = (entry.match(/<name>([\s\S]*?)<\/name>/g) ?? []).map((a) =>
      decodeEntities(a.replace(/<\/?name>/g, '').trim())
    );
    const categories = (entry.match(/<category[^>]*term="([^"]+)"/g) ?? []).map(
      (c) => c.match(/term="([^"]+)"/)![1]
    );
    papers.push({
      id,
      title: tag(entry, 'title'),
      authors,
      summary: tag(entry, 'summary'),
      categories,
      published: tag(entry, 'published'),
      pdfUrl: `https://arxiv.org/pdf/${id}`,
    });
  }
  return papers;
}

/** Physics and mathematics, newest first. */
const BROWSE_CATEGORIES = [
  'gr-qc', 'hep-th', 'astro-ph.CO', 'quant-ph', 'math-ph', 'math.DG', 'math.AP',
];

export async function fetchRecent(count = 10): Promise<ArxivPaper[]> {
  const query = BROWSE_CATEGORIES.map((c) => `cat:${c}`).join('+OR+');
  const url =
    `${API}?search_query=${query}&sortBy=submittedDate&sortOrder=descending` +
    `&start=0&max_results=${Math.min(50, Math.max(1, count))}`;
  const xml = await polite(async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`arXiv returned ${res.status}`);
    return res.text();
  });
  return parseFeed(xml);
}

export async function fetchPaper(id: string): Promise<ArxivPaper | null> {
  const clean = normalizeArxivId(id);
  if (!clean) return null;
  const xml = await polite(async () => {
    const res = await fetch(`${API}?id_list=${encodeURIComponent(clean)}&max_results=1`);
    if (!res.ok) throw new Error(`arXiv returned ${res.status}`);
    return res.text();
  });
  return parseFeed(xml)[0] ?? null;
}

// ---------------------------------------------------------------------------
// e-print source
// ---------------------------------------------------------------------------

/** Minimal tar reader: 512-byte headers, name at 0, octal size at 124. */
function untar(bytes: Uint8Array): { name: string; data: Uint8Array }[] {
  const files: { name: string; data: Uint8Array }[] = [];
  const text = (o: number, n: number) => {
    let s = '';
    for (let i = o; i < o + n && bytes[i]; i++) s += String.fromCharCode(bytes[i]);
    return s.trim();
  };
  for (let off = 0; off + 512 <= bytes.length; ) {
    const name = text(off, 100);
    if (!name) break;
    const size = parseInt(text(off + 124, 12), 8) || 0;
    const type = String.fromCharCode(bytes[off + 156] || 48);
    const start = off + 512;
    if (type === '0' || type === '\0') files.push({ name, data: bytes.slice(start, start + size) });
    off = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

function asText(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 8192)) as any);
  }
  try {
    return decodeURIComponent(escape(s));
  } catch {
    return s;
  }
}

export type SourceFile = { name: string; text: string };

/**
 * Returns the submission's .tex files, or null when the author uploaded a PDF
 * with no source.
 *
 * The files are kept apart rather than concatenated. A paper written across
 * twenty files is assembled by `\input`, and the order those appear in the tar
 * is the order the filesystem happened to hand them over — which is not the
 * order of the document. Splicing them by `\input` needs them separable.
 */
export async function fetchSourceFiles(id: string): Promise<SourceFile[] | null> {
  const clean = normalizeArxivId(id);
  if (!clean) return null;
  const buffer = await polite(async () => {
    const res = await fetch(`https://arxiv.org/e-print/${clean}`);
    if (!res.ok) throw new Error(`arXiv e-print returned ${res.status}`);
    return res.arrayBuffer();
  });

  const raw = new Uint8Array(buffer);
  if (raw.length > 4 && raw[0] === 0x25 && raw[1] === 0x50) return null; // "%P" — a PDF

  let plain: Uint8Array;
  try {
    plain = inflate(raw);
  } catch {
    plain = raw; // already uncompressed
  }

  // A single-file submission is just the .tex; anything else is a tar.
  const entries = untar(plain);
  if (!entries.length) {
    const text = asText(plain);
    return /\\(documentclass|begin\{document\})/.test(text) ? [{ name: 'main.tex', text }] : null;
  }
  // `.tex` is the usual extension, but arXiv accepts extensionless main files
  // and `.ltx`, and a submission's `.bbl` holds the bibliography the author's
  // BibTeX produced — without it the references are simply missing.
  const files = entries
    .filter((f) => /\.(tex|ltx|bbl|sty|cls)$/i.test(f.name) || !/\.[A-Za-z0-9]{1,5}$/.test(f.name))
    .filter((f) => f.data.length > 0 && f.data.length < 6_000_000)
    .map((f) => ({ name: f.name, text: asText(f.data) }))
    .filter((f) => /\\(documentclass|begin\{|section|bibitem|end\{|def|newcommand)/.test(f.text));
  return files.length ? files : null;
}
