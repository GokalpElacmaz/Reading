import { LAYOUT_VERSION, type Block, type ExtractedDoc, type InlineRun } from '../pdf/types';
import { toUnicode } from './inline';
import { harvestMacros } from './macros';
import { MATH_SYMBOLS, mathToPlain, readArgument, readGroup, skipOptional, texToPlain } from './text';

/**
 * The author's LaTeX, turned straight into the reading view.
 *
 * When arXiv has the source there is nothing to recognise and nothing to crop:
 * the document already says what every equation is, where every section
 * starts, and which words are prose. Extraction from the rendered PDF is a
 * reconstruction of all that from glyph positions — this is the original.
 *
 * The output is the same `ExtractedDoc` the pdf.js engine produces, so the
 * reader, the search index, re-entry and progress all work unchanged.
 */

export type TexFile = { name: string; text: string };

export const TEX_LAYOUT_SOURCE = 'tex';

export { LAYOUT_VERSION };

/** Display-maths environments. Starred ones are unnumbered. */
const DISPLAY_MATH = new Set([
  'equation', 'equation*', 'align', 'align*', 'alignat', 'alignat*', 'gather',
  'gather*', 'multline', 'multline*', 'eqnarray', 'eqnarray*', 'displaymath',
  'flalign', 'flalign*', 'IEEEeqnarray', 'IEEEeqnarray*', 'dmath', 'dmath*',
]);

const ALIGNED_MATH = /^(align|alignat|eqnarray|flalign|IEEEeqnarray|split)/;

const HEADINGS: Record<string, Block['t']> = {
  part: 'h1', chapter: 'h1', section: 'h1', subsection: 'h2',
  subsubsection: 'h3', paragraph: 'h3', subparagraph: 'h3',
};

const VERBATIM = new Set(['verbatim', 'Verbatim', 'lstlisting', 'minted', 'alltt']);
const QUOTED = new Set(['quote', 'quotation', 'displayquote']);
const LISTS = new Set(['itemize', 'enumerate', 'description', 'compactitem', 'compactenum']);
const TRANSPARENT_ENV = new Set([
  'document', 'center', 'flushleft', 'flushright', 'small', 'footnotesize',
  'sloppypar', 'subequations', 'widetext', 'acknowledgments', 'acknowledgements',
  'linenomath', 'multicols', 'minipage', 'spacing', 'em', 'sffamily', 'titlepage',
]);

/** Named results read as prose that opens with what they are. */
const THEOREMS: Record<string, string> = {
  theorem: 'Theorem', lemma: 'Lemma', corollary: 'Corollary', proposition: 'Proposition',
  definition: 'Definition', remark: 'Remark', example: 'Example', proof: 'Proof',
  conjecture: 'Conjecture', claim: 'Claim', observation: 'Observation', axiom: 'Axiom',
  assumption: 'Assumption', property: 'Property', question: 'Question',
};

/**
 * A reference can point forwards — "see Eq. (12)" three pages above equation
 * 12 — so `\ref` leaves a mark that is filled in once the whole document has
 * been read. U+0001 cannot occur in TeX prose, so nothing else can wear it.
 */
const REF_MARK = '\u0001';

type Pending = { runs: InlineRun[]; kind: Block['t']; indent: string };

class Builder {
  blocks: Block[] = [];
  private pending: Pending | null = null;

  /** Equation numbers, so `\eqref{key}` reads as the number on the page. */
  labels = new Map<string, string>();
  citations = new Map<string, number>();
  equationCounter = 0;
  section = 0;
  /** Papers number equations per section ("2.7") or straight through ("7"). */
  numberBySection = false;

  text(value: string, kind: Block['t'] = 'p', indent = '') {
    if (!value) return;
    const target = this.open(kind, indent);
    const last = target.runs[target.runs.length - 1];
    if (last && last.t === 'text') last.s += value;
    else target.runs.push({ t: 'text', s: value });
  }

  math(tex: string, kind: Block['t'] = 'p', indent = '') {
    if (!tex.trim()) return;
    // Most inline notation is one symbol, and a symbol is a character. Setting
    // it as text keeps the paragraph a plain `Text` — which matters, because
    // the alternative is a WebView behind nearly every paragraph in a physics
    // paper, and that is the difference between a list that scrolls and one
    // that does not.
    const plain = toUnicode(tex);
    if (plain != null) { this.text(plain, kind, indent); return; }
    const target = this.open(kind, indent);
    target.runs.push({ t: 'math', source: tex, latex: tex });
  }

  private open(kind: Block['t'], indent: string): Pending {
    if (this.pending && (this.pending.kind !== kind || this.pending.indent !== indent)) this.flush();
    if (!this.pending) this.pending = { runs: [], kind, indent };
    return this.pending;
  }

  flush() {
    const p = this.pending;
    this.pending = null;
    if (!p) return;

    const runs = collapse(p.runs);
    const body = runs.map((r) => (r.t === 'text' ? r.s : mathToPlain(r.source))).join('');
    const s = (p.indent + body).replace(/\s+/g, ' ').trim();
    if (!s) return;
    const block: Block = { t: p.kind, s, p: 1 };
    if (runs.some((r) => r.t === 'math')) {
      block.runs = p.indent ? [{ t: 'text', s: p.indent }, ...runs] : runs;
    }
    this.blocks.push(block);
  }

  /** A display equation: its own block, never a picture of one. */
  display(tex: string, raw: string) {
    this.flush();
    if (!tex.trim()) return;
    this.blocks.push({
      t: 'math',
      s: mathToPlain(raw),
      raw,
      latex: tex,
      latexFromSource: true,
      latexConfidence: 1,
      p: 1,
    });
  }

  block(t: Block['t'], s: string, extra: Partial<Block> = {}) {
    this.flush();
    if (!s.trim()) return;
    this.blocks.push({ t, s: s.trim(), p: 1, ...extra });
  }

  nextEquationNumber(): string {
    this.equationCounter++;
    return this.numberBySection && this.section
      ? `${this.section}.${this.equationCounter}`
      : String(this.equationCounter);
  }
}

/** Merge neighbouring text runs and drop empties, so KaTeX gets clean input. */
function collapse(runs: InlineRun[]): InlineRun[] {
  const out: InlineRun[] = [];
  for (const run of runs) {
    if (run.t === 'text') {
      if (!run.s) continue;
      const last = out[out.length - 1];
      if (last && last.t === 'text') { last.s += run.s; continue; }
      out.push({ ...run });
    } else if (run.source.trim()) {
      out.push({ ...run });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Source assembly
// ---------------------------------------------------------------------------

/** `%` starts a comment unless it is escaped. */
export function stripComments(tex: string): string {
  let out = '';
  for (const line of tex.split('\n')) {
    let cut = -1;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '%' && (i === 0 || line[i - 1] !== '\\')) { cut = i; break; }
    }
    out += (cut < 0 ? line : line.slice(0, cut)) + '\n';
  }
  return out.replace(/\\begin\{comment\}[\s\S]*?\\end\{comment\}/g, '');
}

/**
 * The file that holds `\begin{document}`; a submission may have twenty. Style
 * and class files come along for their macro definitions only — a `.sty` is
 * never the document, however long it is.
 */
export function mainFile(files: TexFile[]): TexFile | null {
  const ranked = files
    .filter((f) => !/\.(sty|cls|clo|bst)$/i.test(f.name))
    .sort((a, b) => b.text.length - a.text.length);
  return ranked.find((f) => /\\begin\s*\{document\}/.test(f.text)) ?? ranked[0] ?? null;
}

/** Splice `\input{chapter}` in place, so the document reads in document order. */
export function resolveInputs(text: string, files: TexFile[], depth = 0): string {
  if (depth > 6) return text;
  const byName = new Map<string, string>();
  for (const f of files) {
    const key = f.name.replace(/^\.\//, '').replace(/\.tex$/i, '').toLowerCase();
    if (!byName.has(key)) byName.set(key, f.text);
    const leaf = key.split('/').pop()!;
    if (!byName.has(leaf)) byName.set(leaf, f.text);
  }
  return text.replace(/\\(?:input|include)\s*\{([^{}]+)\}/g, (_whole, name: string) => {
    const key = name.trim().replace(/^\.\//, '').replace(/\.tex$/i, '').toLowerCase();
    const found = byName.get(key) ?? byName.get(key.split('/').pop()!);
    return found ? resolveInputs(stripComments(found), files, depth + 1) : '';
  });
}

/**
 * `\bibliography{refs}` does not name a file we were sent — it names a BibTeX
 * database. What LaTeX actually reads at that point is the `.bbl` the author
 * compiled, which arXiv does include. Without splicing it the references
 * vanish, and with them the end-of-content mark that stops a paper reading as
 * "96% done" forever.
 */
export function spliceBibliography(text: string, files: TexFile[]): string {
  const bbl = files.find((f) => /\.bbl$/i.test(f.name) && /\\bibitem/.test(f.text));
  if (!bbl) return text;
  if (/\\begin\s*\{thebibliography\}/.test(text)) return text;
  return text.replace(/\\bibliography\s*\{[^{}]*\}/, stripComments(bbl.text));
}

/**
 * Macro definitions have already been harvested for KaTeX; left in the body
 * they are read as prose, and — worse — the shorthand expansion below would
 * rewrite `\def\ee{\end{equation}}` into an environment that closes nothing.
 */
export function stripDefinitions(text: string): string {
  const commands =
    /\\(def|newcommand|renewcommand|providecommand|DeclareMathOperator|newenvironment|renewenvironment|newtheorem|numberwithin|setlength|newcounter|newif|newlength|declare)\b\*?/gi;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = commands.exec(text))) {
    const kind = m[1].toLowerCase();
    // How many `{…}` groups belong to this command, counting the name when it
    // is braced. Consuming one group too many eats the sentence that follows.
    const bodies = kind === 'newenvironment' || kind === 'renewenvironment' ? 2 : 1;
    let i = m.index + m[0].length;

    while (i < text.length && /\s/.test(text[i])) i++;
    // The name: `\foo`, or `{\foo}` as LaTeX prefers.
    if (text[i] === '\\') {
      i++;
      while (i < text.length && /[A-Za-z]/.test(text[i])) i++;
      if (i === m.index + m[0].length + 1) i++;
    } else if (text[i] === '{') {
      const name = readGroup(text, i);
      if (!name || !/^\s*\\?[A-Za-z@]*\s*$/.test(name.body)) continue;
      i = name.end;
    } else {
      continue;
    }

    // `\def\foo#1#2{…}` writes its parameter text before the body.
    while (i < text.length && /[#0-9\s]/.test(text[i])) i++;
    for (let k = 0; k < 2; k++) i = skipOptional(text, i);

    let taken = 0;
    while (taken < bodies) {
      while (i < text.length && /\s/.test(text[i])) i++;
      if (text[i] !== '{') break;
      const group = readGroup(text, i);
      if (!group) break;
      i = group.end;
      taken++;
    }
    if (!taken && bodies) continue;

    out += text.slice(last, m.index);
    last = i;
    commands.lastIndex = i;
  }
  return out + text.slice(last);
}

/**
 * Authors abbreviate the environments they type fifty times: `\be … \ee` for
 * `\begin{equation} … \end{equation}`. The definitions are in the preamble, so
 * the shorthand is rewritten before the walk rather than special-cased inside
 * it — `\be` is only an equation when the author said it was.
 */
export function expandEnvironmentShorthand(text: string, macros: Record<string, string>): string {
  const rewrites: [RegExp, string][] = [];
  for (const [name, body] of Object.entries(macros)) {
    const open = body.trim().match(/^\\begin\s*\{([A-Za-z*]+)\}$/);
    const close = body.trim().match(/^\\end\s*\{([A-Za-z*]+)\}$/);
    const env = open?.[1] ?? close?.[1];
    if (!env || !(DISPLAY_MATH.has(env) || LISTS.has(env) || QUOTED.has(env))) continue;
    const command = name.slice(1);
    if (!/^[A-Za-z]+$/.test(command)) continue;
    rewrites.push([
      new RegExp(`\\\\${command}(?![A-Za-z])`, 'g'),
      open ? `\\begin{${env}}` : `\\end{${env}}`,
    ]);
  }
  let out = text;
  for (const [rx, replacement] of rewrites) out = out.replace(rx, replacement);
  return out;
}

// ---------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------

type Ctx = { cite: (keys: string[]) => string; ref: (key: string) => string };

function normaliseMath(body: string, env: string): string {
  let t = body
    .replace(/\\label\s*\{[^{}]*\}/g, '')
    .replace(/\\(?:nonumber|notag)\b/g, '')
    .replace(/\\(?:begin|end)\s*\{subequations\}/g, '')
    .replace(/\\intertext\s*\{[^{}]*\}/g, '\\\\')
    // `eqnarray` puts a column separator on both sides of the relation. Closing
    // the gap without leaving a space glues the command to what follows it, and
    // `\leq C` silently becomes the undefined `\leqC`.
    .replace(/&\s*=\s*&/g, '&= ')
    .replace(/&\s*(\\[A-Za-z]+)\s*&/g, '&$1 ')
    // A picture pasted into a formula — tensor-network diagrams do this
    // constantly — is layout, and KaTeX fails the whole equation over it.
    .replace(/\\includegraphics\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}/g, '')
    .replace(/\\(?:parbox|raisebox|scalebox|resizebox|vcenter|hbox)\s*(?:\[[^\]]*\])?\s*(?:\{[^{}]*\}\s*)?\{\s*\}/g, '\\text{[diagram]}')
    .replace(/\\(?:hspace|vspace|hfill|vfill|noindent|centering)\*?\s*(?:\{[^{}]*\})?/g, ' ')
    // Plain TeX numbers its displays with `\eqno(3)`, which amsmath spells
    // `\tag{3}` and KaTeX understands.
    .replace(/\\eqno\s*\(?\s*([^()\s]+)\s*\)?\s*$/, '\\tag{$1}')
    // …and numbers the rows of an `\eqalignno` in a trailing column, which
    // would otherwise be set as part of the last term.
    .replace(/&\s*\((\d+[a-z]?)\)\s*(?=\\cr|\\\\|\}|$)/g, ' ')
    // `\begin{array}{r@{\ }c}` — inter-column material KaTeX has no column
    // type for. The alignment survives; the hand-tuned spacing does not.
    .replace(/(\\begin\s*\{(?:array|tabular)\}\s*)\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g, (_w, head: string, spec: string) =>
      `${head}{${spec.replace(/[@><!]\{[^{}]*\}/g, '').replace(/p\{[^{}]*\}/g, 'l').replace(/[^lcr|]/g, '') || 'l'}}`
    )
    .trim();

  // KaTeX renders maths, not page layout: `align` is a document environment,
  // `aligned` is the same alignment inside one formula.
  if (ALIGNED_MATH.test(env)) {
    if (/&|\\\\/.test(t)) t = `\\begin{aligned}${t}\\end{aligned}`;
  } else if (/^(gather|multline|dmath)/.test(env) && /\\\\/.test(t)) {
    t = `\\begin{gathered}${t}\\end{gathered}`;
  }
  return t;
}

/** Split on the `\\` that are not inside braces — the rows of an alignment. */
function rows(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === '\\' && body[i + 1] === '\\' && depth === 0) {
      out.push(body.slice(start, i));
      i++;
      // `\\[2mm]` — the row break may carry a spacing argument.
      let after = i + 1;
      while (after < body.length && /\s/.test(body[after])) after++;
      if (body[after] === '[') {
        const close = body.indexOf(']', after);
        if (close > 0) i = close;
      }
      start = i + 1;
    } else if (c === '\\') i++;
  }
  out.push(body.slice(start));
  return out.filter((r) => r.trim());
}

/** Commands that mean something to KaTeX inside an `array` cell. */
const CELL_SAFE = new Set([
  ...Object.keys(MATH_SYMBOLS),
  'frac', 'dfrac', 'tfrac', 'sqrt', 'hat', 'bar', 'tilde', 'vec', 'dot', 'ddot',
  'overline', 'underline', 'log', 'ln', 'exp', 'sin', 'cos', 'tan', 'min', 'max',
  'text', 'mathrm', 'mathbf', 'mathit', 'mathcal', 'mathbb', 'pm', 'mp', 'cdot',
  'times', 'div', 'infty', 'pi', 'circ', 'deg', 'percent',
]);

/** Rules and column tricks are page furniture; the numbers are the content. */
function stripTableFurniture(body: string): string {
  return body
    .replace(/\\(?:hline|toprule|midrule|bottomrule|cline|cmidrule)\s*(?:\([^)]*\))?\s*(?:\{[^{}]*\})?/g, '')
    .replace(/\\(?:rule|vspace|hspace|addlinespace)\s*(?:\{[^{}]*\})*/g, '')
    .replace(/\\multirow\s*\{[^{}]*\}\s*\{[^{}]*\}\s*/g, '')
    .replace(/\\multicolumn\s*\{[^{}]*\}\s*\{[^{}]*\}\s*/g, '')
    .replace(/\\(?:centering|raggedright|raggedleft|bfseries|itshape|small|footnotesize)\b/g, '');
}

/**
 * A LaTeX table, as the `array` KaTeX already knows how to set.
 *
 * A cell is either recognisable maths or it is words — there is no useful
 * middle. Anything holding a command KaTeX has not heard of becomes text,
 * because one unknown control sequence fails the whole table, and a table that
 * fails shows nothing at all.
 */
function tabularToArray(body: string, spec: string, ctx: Ctx): string {
  const columns = (spec.replace(/[^lcr]/g, '') || 'l').slice(0, 24);
  const lines = rows(stripTableFurniture(body));
  const cells = lines.map((line) =>
    line
      .split(/(?<!\\)&/)
      .map((cell) => {
        // The cell is already in maths mode, so the author's own `$…$` is one
        // level of delimiter too many.
        const trimmed = cell.replace(/\$([^$]*)\$/g, '$1').trim();
        if (!trimmed) return '';
        const commands = [...trimmed.matchAll(/\\([A-Za-z]+)/g)].map((m) => m[1]);
        const known = commands.every((name) => CELL_SAFE.has(name));
        const wordy = /[A-Za-z]{3,}/.test(trimmed.replace(/\\[A-Za-z]+/g, ''));
        // A cell split out of `\multicolumn` can arrive with one brace of a
        // pair; KaTeX fails the whole table on it rather than the one cell.
        const balanced = (trimmed.match(/\{/g) || []).length === (trimmed.match(/\}/g) || []).length;
        if (known && balanced && !wordy) return trimmed;
        return `\\text{${texToPlain(trimmed, ctx).replace(/[{}\\$&#^_~%]/g, '').trim()}}`;
      })
      .join(' & ')
  );
  const rendered = cells.filter((row) => row.replace(/[\s&]/g, '')).join(' \\\\ ');
  return rendered ? `\\begin{array}{${columns}}${rendered}\\end{array}` : '';
}

function walk(source: string, out: Builder, ctx: Ctx, kind: Block['t'] = 'p', indent = '') {
  const s = source;
  let i = 0;
  const plain = (value: string) => texToPlain(value, ctx);

  while (i < s.length) {
    const c = s[i];

    if (c === '$') {
      if (s.startsWith('$$', i)) {
        const end = s.indexOf('$$', i + 2);
        emitDisplay(end < 0 ? s.slice(i + 2) : s.slice(i + 2, end), 'displaymath', out);
        i = end < 0 ? s.length : end + 2;
        continue;
      }
      let j = i + 1;
      while (j < s.length && !(s[j] === '$' && s[j - 1] !== '\\')) j++;
      out.math(s.slice(i + 1, j).trim(), kind, indent);
      i = j + 1;
      continue;
    }

    if (c === '\\') {
      if (s.startsWith('\\[', i)) {
        const end = s.indexOf('\\]', i + 2);
        emitDisplay(end < 0 ? s.slice(i + 2) : s.slice(i + 2, end), 'displaymath', out);
        i = end < 0 ? s.length : end + 2;
        continue;
      }
      if (s.startsWith('\\(', i)) {
        const end = s.indexOf('\\)', i + 2);
        out.math((end < 0 ? s.slice(i + 2) : s.slice(i + 2, end)).trim(), kind, indent);
        i = end < 0 ? s.length : end + 2;
        continue;
      }

      let j = i + 1;
      while (j < s.length && /[A-Za-z]/.test(s[j])) j++;
      let name = s.slice(i + 1, j);
      if (!name) { name = s[i + 1] ?? ''; j = i + 2; }
      if (s[j] === '*') { name += '*'; j++; }

      if (name === 'begin') {
        const arg = readArgument(s, j);
        const env = (arg?.body ?? '').trim();
        const from = arg ? arg.end : j;
        const end = findEnd(s, from, env);
        environment(env, s.slice(from, end < 0 ? s.length : end), out, ctx, kind, indent);
        i = end < 0 ? s.length : end + `\\end{${env}}`.length;
        continue;
      }

      if (name === 'end') {
        const arg = readArgument(s, j);
        i = arg ? arg.end : j;
        continue;
      }

      const heading = HEADINGS[name.replace(/\*$/, '')];
      if (heading) {
        const bare = name.replace(/\*$/, '');
        const k = skipOptional(s, j);
        const arg = readArgument(s, k);
        if (bare === 'section' || bare === 'chapter' || bare === 'part') {
          out.section++;
          if (out.numberBySection) out.equationCounter = 0;
        }
        out.block(heading, plain(arg?.body ?? ''));
        i = arg ? arg.end : k;
        continue;
      }

      if (name === 'item') {
        out.flush();
        i = skipOptional(s, j);
        out.text('• ', 'list');
        continue;
      }

      if (name === 'bibitem') {
        out.flush();
        const k = skipOptional(s, j);
        const arg = readArgument(s, k);
        const n = out.citations.get((arg?.body ?? '').trim());
        out.text(n ? `[${n}] ` : '• ', 'list');
        i = arg ? arg.end : k;
        continue;
      }

      if (name === 'par') { out.flush(); i = j; continue; }

      // Everything else is prose. Hand the smallest possible slice to the text
      // decoder, so one unknown command cannot swallow a paragraph.
      const chunkEnd = nextInteresting(s, j);
      out.text(plain(s.slice(i, chunkEnd)), kind, indent);
      i = chunkEnd;
      continue;
    }

    if (c === '\n' && /^\n[ \t]*\n/.test(s.slice(i))) {
      out.flush();
      while (i < s.length && /\s/.test(s[i])) i++;
      continue;
    }

    const stop = nextInteresting(s, i + 1);
    out.text(plain(s.slice(i, stop)), kind, indent);
    i = stop;
  }
}

/** The next character that changes how the source must be read. */
function nextInteresting(s: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === '$' || s[i] === '\\') return i;
    if (s[i] === '\n' && /^\n[ \t]*\n/.test(s.slice(i))) return i;
  }
  return s.length;
}

/** The matching `\end{env}`, skipping any nested copies of the same one. */
function findEnd(s: string, from: number, env: string): number {
  if (!env) return -1;
  const open = new RegExp(`\\\\begin\\s*\\{${escapeRx(env)}\\}`, 'g');
  const close = new RegExp(`\\\\end\\s*\\{${escapeRx(env)}\\}`, 'g');
  let depth = 0;
  let i = from;
  while (i < s.length) {
    open.lastIndex = i;
    close.lastIndex = i;
    const o = open.exec(s);
    const c = close.exec(s);
    if (!c) return -1;
    if (o && o.index < c.index) { depth++; i = o.index + o[0].length; continue; }
    if (depth === 0) return c.index;
    depth--;
    i = c.index + c[0].length;
  }
  return -1;
}

function escapeRx(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function emitDisplay(body: string, env: string, out: Builder) {
  const numbered = !env.endsWith('*') && env !== 'displaymath';
  const pieces = ALIGNED_MATH.test(env) || /^(gather|multline)/.test(env) ? rows(body) : [body];

  let firstNumber: string | null = null;
  for (const row of pieces) {
    if (!numbered || /\\(?:nonumber|notag)\b/.test(row)) continue;
    const number = out.nextEquationNumber();
    if (!firstNumber) firstNumber = number;
    for (const m of row.matchAll(/\\label\s*\{([^{}]*)\}/g)) out.labels.set(m[1].trim(), number);
  }
  if (numbered && firstNumber) {
    for (const m of body.matchAll(/\\label\s*\{([^{}]*)\}/g)) {
      if (!out.labels.has(m[1].trim())) out.labels.set(m[1].trim(), firstNumber);
    }
  }

  let tex = normaliseMath(body, env);
  // KaTeX sets `\tag` on a display, but not on the rows of an `aligned`, so a
  // multi-row environment carries no number rather than a misleading one.
  if (firstNumber && pieces.length === 1) tex = `${tex}\\tag{${firstNumber}}`;
  out.display(tex, body);
}

function environment(
  env: string,
  body: string,
  out: Builder,
  ctx: Ctx,
  kind: Block['t'],
  indent: string
) {
  const bare = env.replace(/\*$/, '');

  if (DISPLAY_MATH.has(env) || DISPLAY_MATH.has(bare)) { emitDisplay(body, env, out); return; }

  if (VERBATIM.has(bare)) {
    out.block('code', body.replace(/^\n+|\n+$/g, ''));
    return;
  }

  if (LISTS.has(bare)) { out.flush(); walk(body, out, ctx, 'list', ''); out.flush(); return; }

  if (bare === 'abstract') {
    out.block('h2', 'Abstract');
    walk(body, out, ctx, 'quote', '');
    out.flush();
    return;
  }

  if (QUOTED.has(bare)) { out.flush(); walk(body, out, ctx, 'quote', ''); out.flush(); return; }

  if (bare === 'figure' || bare === 'wrapfigure' || bare === 'table' || bare === 'sidewaystable') {
    // The picture itself is in the submission as EPS or PDF, which the reader
    // cannot draw. Its caption is what carries the meaning in prose, and the
    // page it was printed on is one tap away.
    if (/\\begin\s*\{(?:tabular|array|longtable)/.test(body)) tables(body, out, ctx);
    const caption = captionOf(body, ctx);
    if (caption) out.block('caption', caption);
    return;
  }

  if (bare === 'tabular' || bare === 'tabularx' || bare === 'array' || bare === 'longtable') {
    const specAt = body.search(/\S/);
    const spec = body[specAt] === '{' ? readGroup(body, specAt) : null;
    out.display(tabularToArray(spec ? body.slice(spec.end) : body, spec?.body ?? 'l', ctx), body);
    return;
  }

  if (bare === 'thebibliography') {
    out.flush();
    const at = out.blocks.length;
    out.block('h1', 'References');
    if (out.blocks[at]) out.blocks[at].ref = true;
    walk(body.replace(/^\s*\{[^{}]*\}/, ''), out, ctx, 'list', '');
    out.flush();
    return;
  }

  if (THEOREMS[bare]) {
    out.flush();
    let inner = body;
    const optional = inner.match(/^\s*\[([^\]]*)\]/);
    if (optional) inner = inner.slice(optional[0].length);
    out.text(`${THEOREMS[bare]}${optional ? ` (${texToPlain(optional[1], ctx)})` : ''}. `, 'quote');
    walk(inner, out, ctx, 'quote', '');
    out.flush();
    return;
  }

  if (TRANSPARENT_ENV.has(bare)) { walk(body, out, ctx, kind, indent); return; }

  // An environment we have never heard of still contains the author's words.
  walk(body, out, ctx, kind, indent);
}

/** Tables nested in a float, pulled out so they are typeset rather than lost. */
function tables(body: string, out: Builder, ctx: Ctx) {
  const rx = /\\begin\s*\{(tabular|tabularx|array|longtable)\*?\}/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(body))) {
    const from = m.index + m[0].length;
    const end = findEnd(body, from, m[1]);
    if (end < 0) break;
    environment(m[1], body.slice(from, end), out, ctx, 'p', '');
    rx.lastIndex = end;
  }
}

function captionOf(body: string, ctx: Ctx): string {
  const at = body.search(/\\caption\s*\*?\s*[[{]/);
  if (at < 0) return '';
  let from = at + body.slice(at).indexOf('caption') + 'caption'.length;
  if (body[from] === '*') from++;
  from = skipOptional(body, from);
  const arg = readArgument(body, from);
  return arg ? texToPlain(arg.body, ctx).replace(/\s+/g, ' ').trim() : '';
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export type TexDocOptions = {
  /** From the PDF, so "original page" still lands somewhere sensible. */
  pageCount?: number;
  /** arXiv's own title, used when the source carries an unedited template. */
  title?: string | null;
};

export function buildDocFromTex(files: TexFile[], options: TexDocOptions = {}): ExtractedDoc | null {
  const main = mainFile(files);
  if (!main) return null;

  const macros = harvestMacros(files.map((f) => stripComments(f.text)).join('\n'));
  const resolved = resolveInputs(stripComments(main.text), files);

  const split = resolved.split(/\\begin\s*\{document\}/);
  const preamble = split[0] ?? '';
  const documentBody = expandEnvironmentShorthand(
    stripDefinitions(
      spliceBibliography(
      (split.length > 1 ? split.slice(1).join('\\begin{document}') : resolved).split(
        /\\end\s*\{document\}/
      )[0],
        files
      )
    ),
    macros
  );

  const out = new Builder();
  // `\numberwithin{equation}{section}` and revtex's default both restart the
  // equation counter at every section: the printed number is "2.7", not "7".
  out.numberBySection =
    /\\numberwithin\s*\{equation\}\s*\{section\}|\\@addtoreset\s*\{equation\}/.test(preamble);

  // The bibliography defines the numbers, so it is read before the prose that
  // cites it. Papers whose .bbl was not submitted fall back to first-use order.
  const bibKeys: string[] = [];
  for (const m of documentBody.matchAll(/\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g)) {
    const key = m[1].trim();
    if (key && !bibKeys.includes(key)) bibKeys.push(key);
  }
  bibKeys.forEach((key, n) => out.citations.set(key, n + 1));

  const ctx: Ctx = {
    cite: (keys) => {
      const numbers = keys.map((key) => {
        let n = out.citations.get(key);
        if (!n) { n = out.citations.size + 1; out.citations.set(key, n); }
        return n;
      });
      return numbers.length ? ` [${numbers.join(', ')}]` : '';
    },
    ref: (key) => `${REF_MARK}${key}${REF_MARK}`,
  };

  const title = pickTitle(preamble, documentBody, ctx, macros) || options.title || null;
  const author = pickAuthor(preamble, ctx, macros);
  if (title) out.block('title', title);

  walk(documentBody, out, ctx, 'p', '');
  out.flush();
  resolveReferences(out);

  const blocks = out.blocks.filter((b) => b.s.trim().length > 0 || b.t === 'math');
  // Too little came out to be a document — a source-only appendix, or a
  // submission whose body never made it into the tarball.
  if (blocks.length < 6) return null;

  return finalise(blocks, {
    macros,
    title,
    author,
    pageCount: Math.max(1, options.pageCount ?? estimatePages(blocks)),
  });
}

function resolveReferences(out: Builder) {
  const rx = new RegExp(`${REF_MARK}([^${REF_MARK}]*)${REF_MARK}`, 'g');
  const substitute = (value: string) =>
    value.replace(rx, (_whole, key: string) => {
      const number = out.labels.get(key.trim());
      if (number) return number;
      // An unresolved label is nearly always a figure or a section, whose
      // numbers the source does not carry. Naming the key would be noise.
      return key.replace(/^(fig|tab|sec|eq|app|thm)[:.]?/i, '').replace(/[_-]+/g, ' ').trim() || '—';
    });

  for (const block of out.blocks) {
    block.s = substitute(block.s);
    if (block.latex) block.latex = substitute(block.latex);
    for (const run of block.runs ?? []) {
      if (run.t === 'text') run.s = substitute(run.s);
      else {
        run.source = substitute(run.source);
        if (run.latex) run.latex = substitute(run.latex);
      }
    }
  }
}

/**
 * Expand the author's own no-argument shorthand in a short string. Papers name
 * their title once and use it three times — `\title{\papertitle}` — and a
 * document with no title is one you cannot find again.
 */
function expandSimple(text: string, macros: Record<string, string>, depth = 0): string {
  if (depth > 3 || !text.includes('\\')) return text;
  const expanded = text.replace(/\\([A-Za-z]+)(?![A-Za-z])/g, (whole, name: string) => {
    const body = macros['\\' + name];
    return body != null && !body.includes('#') && body.length < 400 ? body : whole;
  });
  return expanded === text ? text : expandSimple(expanded, macros, depth + 1);
}

function pickTitle(
  preamble: string,
  body: string,
  ctx: Ctx,
  macros: Record<string, string>
): string | null {
  for (const source of [preamble, body]) {
    const at = source.search(/\\title\s*[[{]/);
    if (at < 0) continue;
    let from = at + source.slice(at).indexOf('title') + 'title'.length;
    from = skipOptional(source, from);
    const arg = readArgument(source, from);
    const value = texToPlain(expandSimple(arg?.body ?? '', macros), ctx).replace(/\s+/g, ' ').trim();
    // `\title{My Title}` is what an unedited template says.
    if (value && !/^(my )?title$/i.test(value)) return value.slice(0, 300);
  }
  return null;
}

function pickAuthor(preamble: string, ctx: Ctx, macros: Record<string, string>): string | null {
  const at = preamble.search(/\\author\s*[[{]/);
  if (at < 0) return null;
  let from = at + preamble.slice(at).indexOf('author') + 'author'.length;
  from = skipOptional(preamble, from);
  const arg = readArgument(preamble, from);
  const value = texToPlain(expandSimple(arg?.body ?? '', macros), ctx)
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*$/, '')
    .trim();
  if (!value || /^author$/i.test(value)) return null;
  return value.slice(0, 200);
}

/** Two and a half thousand characters is about a printed page of a paper. */
function estimatePages(blocks: Block[]): number {
  const chars = blocks.reduce((n, b) => n + b.s.length + (b.t === 'math' ? 400 : 0), 0);
  return Math.max(1, Math.round(chars / 2500));
}

function finalise(
  blocks: Block[],
  meta: {
    macros: Record<string, string>;
    title: string | null;
    author: string | null;
    pageCount: number;
  }
): ExtractedDoc {
  const offsets: number[] = [];
  let running = 0;
  for (const block of blocks) {
    offsets.push(running);
    running += block.s.length + 1;
  }

  const referencesAt = blocks.findIndex((b) => b.ref);
  const contentCharCount = referencesAt >= 0 ? offsets[referencesAt] : running;

  // The source has no page numbers — a PDF page is a different object. Spread
  // the blocks over the real page count so "original page" and the `p. 17` in
  // the top bar land within a page of the truth, which is what they are for.
  const total = Math.max(1, running);
  for (let i = 0; i < blocks.length; i++) {
    blocks[i].p = Math.max(
      1,
      Math.min(meta.pageCount, Math.floor((offsets[i] / total) * meta.pageCount) + 1)
    );
  }

  return {
    version: LAYOUT_VERSION,
    source: TEX_LAYOUT_SOURCE,
    macros: meta.macros,
    bodySize: 10,
    pageWidth: 612,
    title: meta.title,
    author: meta.author,
    pageCount: meta.pageCount,
    blocks,
    offsets,
    charCount: running,
    contentCharCount,
    referencesAt,
    scanned: false,
  };
}
