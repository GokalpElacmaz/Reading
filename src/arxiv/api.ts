import { Inflate } from 'pako';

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

export const ARXIV_CATEGORIES = [
  { id: 'all', label: 'All' },
  { id: 'gr-qc', label: 'GR-QC' },
  { id: 'hep-th', label: 'HEP-Th' },
  { id: 'quant-ph', label: 'Quant-Ph' },
  { id: 'math-ph', label: 'Math-Ph' },
  { id: 'astro-ph.CO', label: 'Cosmology' },
  { id: 'cs.LG', label: 'ML' },
  { id: 'cs.AI', label: 'AI' },
] as const;

export async function fetchRecent(count = 10, category?: string): Promise<ArxivPaper[]> {
  const query =
    category && category !== 'all'
      ? `cat:${encodeURIComponent(category)}`
      : BROWSE_CATEGORIES.map((c) => `cat:${c}`).join('+OR+');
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

/** Search arXiv by title, author, or topic keywords. */
export async function searchPapers(rawQuery: string, count = 12): Promise<ArxivPaper[]> {
  const clean = rawQuery.trim().replace(/\s+/g, ' ');
  if (!clean) return [];
  const terms = clean
    .split(' ')
    .filter(Boolean)
    .map((t) => `all:${encodeURIComponent(t)}`)
    .join('+AND+');
  const url =
    `${API}?search_query=${terms}&sortBy=relevance&sortOrder=descending` +
    `&start=0&max_results=${Math.min(30, Math.max(1, count))}`;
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

/**
 * A submission is its text plus its figures, and the figures are almost all
 * of it: a 1 MB paper can ship as a 200 MB tarball of uncompressed EPS. Only
 * the text is wanted, so the download is capped and the archive is read as a
 * stream — every figure is decompressed a chunk at a time and dropped, never
 * held. A submission over the cap is treated as having no source, and the
 * paper is read from its PDF instead.
 */
const MAX_EPRINT_BYTES = 40_000_000;
/** Text kept from one archive; a real paper's .tex and .bbl are rarely 1 MB. */
const MAX_SOURCE_BYTES = 16_000_000;
const MAX_FILE_BYTES = 6_000_000;

/**
 * `.tex` is the usual extension, but arXiv accepts extensionless main files
 * and `.ltx`, and a submission's `.bbl` holds the bibliography the author's
 * BibTeX produced — without it the references are simply missing.
 */
const WANTED = (name: string) =>
  /\.(tex|ltx|bbl|sty|cls)$/i.test(name) || !/\.[A-Za-z0-9]{1,5}$/.test(name);

class TooLarge extends Error {}

async function download(url: string): Promise<Uint8Array | null> {
  const controller = new AbortController();
  const res = await fetch(url, { signal: controller.signal });
  if (!res.ok) throw new Error(`arXiv e-print returned ${res.status}`);
  const declared = Number(res.headers.get('content-length'));
  if (declared > MAX_EPRINT_BYTES) {
    controller.abort();
    return null;
  }
  const reader = (res.body as any)?.getReader?.() as ReadableStreamDefaultReader<Uint8Array> | undefined;
  if (!reader) {
    // No streaming body (older runtimes): the declared length was the guard.
    const whole = new Uint8Array(await res.arrayBuffer());
    return whole.length > MAX_EPRINT_BYTES ? null : whole;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_EPRINT_BYTES) {
      controller.abort();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function headerText(bytes: Uint8Array, o: number, n: number): string {
  let s = '';
  for (let i = o; i < o + n && bytes[i]; i++) s += String.fromCharCode(bytes[i]);
  return s.trim();
}

/** A tar header carries a checksum; anything else is a single-file submission. */
function isTarHeader(h: Uint8Array): boolean {
  if (h.length < 512) return false;
  const stored = parseInt(headerText(h, 148, 8), 8);
  if (!Number.isFinite(stored)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  return sum === stored;
}

/**
 * Reads a tar a chunk at a time, keeping only the entries `WANTED` admits.
 * GNU long names (`L`) and pax paths (`x`) are honoured, since a submission
 * nested a few directories deep is otherwise filed under a truncated name.
 */
class TarStream {
  files: { name: string; data: Uint8Array }[] = [];
  done = false;
  private header = new Uint8Array(512);
  private headerFill = 0;
  private remaining = 0;
  private padding = 0;
  private body: Uint8Array | null = null;
  private bodyFill = 0;
  private kind = '';
  private name = '';
  private longName: string | null = null;
  private kept = 0;

  push(chunk: Uint8Array) {
    let i = 0;
    while (i < chunk.length && !this.done) {
      if (this.remaining > 0) {
        const n = Math.min(this.remaining, chunk.length - i);
        if (this.body) this.body.set(chunk.subarray(i, i + n), this.bodyFill);
        this.bodyFill += n;
        this.remaining -= n;
        i += n;
        if (this.remaining === 0) this.finishEntry();
      } else if (this.padding > 0) {
        const n = Math.min(this.padding, chunk.length - i);
        this.padding -= n;
        i += n;
      } else {
        const n = Math.min(512 - this.headerFill, chunk.length - i);
        this.header.set(chunk.subarray(i, i + n), this.headerFill);
        this.headerFill += n;
        i += n;
        if (this.headerFill === 512) this.startEntry();
      }
    }
  }

  private startEntry() {
    this.headerFill = 0;
    const h = this.header;
    const name = headerText(h, 0, 100);
    if (!name) {
      this.done = true;
      return;
    }
    const prefix = headerText(h, 257, 6) === 'ustar' ? headerText(h, 345, 155) : '';
    const size = parseInt(headerText(h, 124, 12), 8) || 0;
    this.kind = String.fromCharCode(h[156] || 48);
    this.name = this.longName ?? (prefix ? `${prefix}/${name}` : name);
    if (this.kind !== 'L' && this.kind !== 'x') this.longName = null;
    const meta = this.kind === 'L' || this.kind === 'x';
    const file = this.kind === '0' || this.kind === '\0';
    const keep = meta
      ? size < 65536
      : file && size > 0 && size < MAX_FILE_BYTES && WANTED(this.name);
    if (keep && !meta) {
      this.kept += size;
      if (this.kept > MAX_SOURCE_BYTES) throw new TooLarge();
    }
    this.body = keep ? new Uint8Array(size) : null;
    this.bodyFill = 0;
    this.remaining = size;
    this.padding = (512 - (size % 512)) % 512;
    if (size === 0) this.finishEntry();
  }

  private finishEntry() {
    const data = this.body;
    this.body = null;
    if (!data) return;
    if (this.kind === 'L') {
      this.longName = headerText(data, 0, data.length);
    } else if (this.kind === 'x') {
      const path = asText(data).match(/^\d+ path=(.*)$/m);
      if (path) this.longName = path[1];
    } else {
      this.files.push({ name: this.name, data });
    }
  }
}

/** Accumulates a non-tar stream (a single gzipped .tex), up to the text cap. */
class PlainStream {
  chunks: Uint8Array[] = [];
  size = 0;
  push(chunk: Uint8Array) {
    this.size += chunk.length;
    if (this.size > MAX_SOURCE_BYTES) throw new TooLarge();
    this.chunks.push(chunk.slice());
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const c of this.chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }
}

/**
 * The archive's wanted entries, read without ever holding the decompressed
 * whole. Returns `plain` for a submission that is one file and not a tar.
 */
export function readEprint(raw: Uint8Array): { files: { name: string; data: Uint8Array }[]; plain: Uint8Array | null } {
  let tar: TarStream | null = null;
  let plain: PlainStream | null = null;
  const lead: Uint8Array[] = [];
  let leadSize = 0;
  const route = (chunk: Uint8Array) => {
    if (tar) return tar.push(chunk);
    if (plain) return plain.push(chunk);
    // Decide on the first 512 bytes whether this is a tar at all.
    lead.push(chunk.slice());
    leadSize += chunk.length;
    if (leadSize < 512) return;
    const head = new Uint8Array(leadSize);
    let at = 0;
    for (const c of lead) {
      head.set(c, at);
      at += c.length;
    }
    lead.length = 0;
    if (isTarHeader(head)) {
      tar = new TarStream();
      tar.push(head);
    } else {
      plain = new PlainStream();
      plain.push(head);
    }
  };

  const gzipped = raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  if (gzipped) {
    const inflator = new Inflate();
    inflator.onData = (chunk: Uint8Array) => route(chunk);
    const STEP = 1 << 16;
    for (let i = 0; i < raw.length && !inflator.ended; i += STEP) {
      inflator.push(raw.subarray(i, i + STEP), i + STEP >= raw.length);
      if (inflator.err) throw new Error(inflator.msg || 'corrupt e-print');
      if ((tar as TarStream | null)?.done) break;
    }
  } else {
    route(raw);
  }
  // Fewer than 512 bytes in all: a very short single file.
  if (!tar && !plain && leadSize) {
    plain = new PlainStream();
    for (const c of lead) plain.push(c);
  }
  const t = tar as TarStream | null;
  const p = plain as PlainStream | null;
  return { files: t?.files ?? [], plain: p ? p.bytes() : null };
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
 * The submission's text files from the raw e-print bytes, or null when the
 * author uploaded a PDF with no source, or the source is too large to hold.
 */
export function sourceFilesFromEprint(raw: Uint8Array): SourceFile[] | null {
  if (raw.length > 4 && raw[0] === 0x25 && raw[1] === 0x50) return null; // "%P" — a PDF
  let read: ReturnType<typeof readEprint>;
  try {
    read = readEprint(raw);
  } catch (e) {
    if (e instanceof TooLarge) return null;
    throw e;
  }
  if (read.plain) {
    if (read.plain.length > 4 && read.plain[0] === 0x25 && read.plain[1] === 0x50) return null;
    const text = asText(read.plain);
    return /\\(documentclass|begin\{document\}|input|bye)/.test(text) ? [{ name: 'main.tex', text }] : null;
  }
  const files = read.files
    .map((f) => ({ name: f.name, text: asText(f.data) }))
    .filter((f) => /\\(documentclass|begin\{|section|bibitem|end\{|def|newcommand)/.test(f.text));
  return files.length ? files : null;
}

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
  const raw = await polite(() => download(`https://arxiv.org/e-print/${clean}`));
  if (!raw) {
    console.warn(`[arxiv] ${clean}: source over ${MAX_EPRINT_BYTES / 1e6} MB, reading the PDF instead`);
    return null;
  }
  return sourceFilesFromEprint(raw);
}
