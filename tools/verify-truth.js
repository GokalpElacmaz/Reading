#!/usr/bin/env node
/*
 * How right the PDF half is, measured against the author's own document.
 *
 * Every other number the PDF pipeline reports is graded by the pipeline
 * itself: "reaches reader" means a reading passed the service's own gates,
 * not that it is the formula on the page. A paper that comes with its arXiv
 * source is different. The app builds that paper's reading view from the
 * LaTeX (src/tex), and that view is an answer key. This extracts the PDF with
 * the real engine, builds the same paper from source with the real converter,
 * and scores the one against the other:
 *
 *   equations    which display equations were found, missed, split or invented
 *   prose        how much of the text arrives, in what order, in how many paragraphs
 *   headings     which section heads survive as heads
 *   recognition  (--ocr) whether a formula the service accepts is the author's formula
 *
 *   node tools/verify-truth.js 2003.12291v3.pdf [more.pdf]           # id from the margin stamp or name
 *   node tools/verify-truth.js paper.pdf --source 2003.12291v3       # or say which submission
 *   node tools/verify-truth.js paper.pdf --source path/to/source/    # or a directory of .tex
 *   node tools/verify-truth.js paper.pdf --ocr --limit 12 --cache .ocr/
 *   node tools/verify-truth.js *.pdf --json .trace/truth-before.json  # keep numbers for a before/after
 *
 * The key is the app's own converter, so a converter mistake counts against
 * the PDF too; `verify-tex` is where the converter is checked. Sources are
 * cached in .trace/sources, so arXiv is asked once per paper.
 */
const fs = require('fs');
const path = require('path');

const engine = require('./lib/engine');

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const has = (name) => args.includes(name);
const VALUED = ['--source', '--limit', '--cache', '--endpoint', '--json'];
const files = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && VALUED.includes(args[i - 1])));

const SOURCE = flag('--source', null);
const OCR = has('--ocr');
const LIMIT = Number(flag('--limit', 12));
const CACHE = flag('--cache', null);
const ENDPOINT = flag('--endpoint', process.env.MATH_OCR_URL || 'http://127.0.0.1:8000/v1/equation');
const JSON_OUT = flag('--json', null);
const SOURCES = path.join(engine.ROOT, '.trace', 'sources');

const pct = (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : '—');

function shorten(value, n = 90) {
  const one = String(value ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

// ---------------------------------------------------------------------------
// The answer key
// ---------------------------------------------------------------------------

/** Any arXiv number on page one: a fallback for naming the answer key only. */
const STAMP = /arXiv[:\s]\s*((?:\d{4}\.\d{4,5})|(?:[a-z-]+(?:\.[A-Z]{2})?\/\d{7}))(v\d+)?/i;

/**
 * Which submission this is. `stampSeen` records whether the app itself could
 * have told: a stamp the engine did not read sends a paper with source down
 * the slow path.
 */
async function identify(file, doc, pdf) {
  // What LibraryProvider uses: the engine's own reading of the margin stamp.
  let id = doc.arxivId || null;
  const stampSeen = !!id;
  if (SOURCE && !fs.existsSync(SOURCE)) return { id: SOURCE, stampSeen };
  if (!id) {
    const page = await pdf.getPage(1);
    const text = (await page.getTextContent()).items.map((item) => item.str).join(' ');
    const m = text.match(STAMP);
    if (m) id = m[1] + (m[2] || '');
  }
  if (!id) id = path.basename(file).match(/^(\d{4}\.\d{4,5}(?:v\d+)?)/)?.[1] ?? null;
  return { id, stampSeen };
}

function readSourceDirectory(dir) {
  const out = [];
  (function walk(at) {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(tex|ltx|bbl|sty|cls)$/i.test(entry.name)) {
        out.push({ name: path.relative(dir, full), text: fs.readFileSync(full, 'utf8') });
      }
    }
  })(dir);
  return out;
}

async function sourceFiles(id) {
  if (SOURCE && fs.existsSync(SOURCE) && fs.statSync(SOURCE).isDirectory()) return readSourceDirectory(SOURCE);
  const cached = path.join(SOURCES, `${id.replace(/\//g, '_')}.json`);
  if (fs.existsSync(cached)) return JSON.parse(fs.readFileSync(cached, 'utf8'));
  const fetched = (await engine.tex().api.fetchSourceFiles(id)) ?? [];
  fs.mkdirSync(SOURCES, { recursive: true });
  fs.writeFileSync(cached, JSON.stringify(fetched));
  return fetched;
}

// ---------------------------------------------------------------------------
// Prose and headings
// ---------------------------------------------------------------------------

const PROSE = new Set(['p', 'list', 'quote', 'caption']);
const HEADS = /^h[123]$/;

function beforeReferences(doc) {
  return doc.blocks.slice(0, doc.referencesAt >= 0 ? doc.referencesAt : doc.blocks.length);
}

/** Words of two letters or more: what survives both routes as the same thing. */
function words(text) {
  return (
    String(text || '')
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .match(/[a-z]{2,}/g) || []
  );
}

function sharedCount(a, b) {
  const counts = new Map();
  for (const w of a) counts.set(w, (counts.get(w) || 0) + 1);
  let n = 0;
  for (const w of b) {
    const c = counts.get(w) || 0;
    if (c > 0) {
      counts.set(w, c - 1);
      n++;
    }
  }
  return n;
}

function shingles(ws) {
  const out = new Set();
  for (let i = 0; i + 3 <= ws.length; i++) out.add(ws.slice(i, i + 3).join(' '));
  return [...out];
}

function longestNonDecreasing(values) {
  const tails = [];
  for (const v of values) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] <= v) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = v;
  }
  return tails.length;
}

/**
 * Words, then paragraphs. Each paragraph of the paper with enough text to be
 * recognisable is located in the reader by its three-word shingles. Located
 * paragraphs out of sequence are reading-order errors; one whose text is
 * spread over several of the reader's paragraphs was split; one of the
 * reader's paragraphs that holds several of the paper's merged them.
 */
function proseScore(doc, truth) {
  const expected = beforeReferences(truth).filter((b) => PROSE.has(b.t));
  const found = beforeReferences(doc).filter((b) => PROSE.has(b.t));
  const expectedWords = expected.flatMap((b) => words(b.s));
  const foundWords = found.flatMap((b) => words(b.s));

  const holders = new Map();
  found.forEach((b, index) => {
    for (const s of shingles(words(b.s))) {
      if (!holders.has(s)) holders.set(s, []);
      holders.get(s).push(index);
    }
  });

  const located = [];
  const claims = new Map();
  let paragraphs = 0;
  let split = 0;
  for (const b of expected) {
    const own = shingles(words(b.s));
    if (own.length < 6) continue;
    paragraphs++;
    const votes = new Map();
    for (const s of own) for (const index of holders.get(s) || []) votes.set(index, (votes.get(index) || 0) + 1);
    let best = -1;
    let bestVotes = 0;
    votes.forEach((v, index) => {
      if (v > bestVotes) {
        best = index;
        bestVotes = v;
      }
    });
    if (best < 0 || bestVotes < Math.max(3, own.length * 0.25)) continue;
    located.push(best);
    claims.set(best, (claims.get(best) || 0) + 1);
    if ([...votes.values()].filter((v) => v >= Math.max(3, own.length * 0.2)).length > 1) split++;
  }

  return {
    expectedWords: expectedWords.length,
    foundWords: foundWords.length,
    sharedWords: sharedCount(expectedWords, foundWords),
    paragraphs,
    located: located.length,
    ordered: longestNonDecreasing(located),
    split,
    merged: [...claims.values()].filter((n) => n > 1).length,
    claimed: claims.size,
  };
}

function headWords(text) {
  return new Set(words(String(text || '').replace(/^\s*(?:[ivxlc]+|\d+(?:\.\d+)*|[a-z])[.)]?\s+/i, '')));
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n);
}

function headingScore(doc, truth) {
  const expected = truth.blocks.filter((b) => HEADS.test(b.t)).map((b) => headWords(b.s)).filter((s) => s.size);
  const found = doc.blocks.filter((b) => HEADS.test(b.t)).map((b) => headWords(b.s)).filter((s) => s.size);
  const pairs = [];
  expected.forEach((e, i) =>
    found.forEach((f, j) => {
      const score = jaccard(e, f);
      if (score >= 0.6) pairs.push({ i, j, score });
    })
  );
  pairs.sort((a, b) => b.score - a.score);
  const usedExpected = new Set();
  const usedFound = new Set();
  let matched = 0;
  for (const pair of pairs) {
    if (usedExpected.has(pair.i) || usedFound.has(pair.j)) continue;
    usedExpected.add(pair.i);
    usedFound.add(pair.j);
    matched++;
  }
  return { expected: expected.length, found: found.length, matched };
}

// ---------------------------------------------------------------------------
// Equations
// ---------------------------------------------------------------------------

/**
 * Lines the paper's display equations up with the reader's maths blocks using
 * the app's own source matcher. A detection that matches nothing but whose
 * glyphs sit inside one of the paper's equations is a piece of it — a row
 * split off, a denominator — and is counted apart from one the paper does not
 * contain at all.
 */
function equationScore(doc, truth) {
  const { match } = engine.tex();
  const expected = truth.blocks.filter((b) => b.t === 'math' && b.latex);
  const { matched } = match.matchSourceToBlocks(
    doc.blocks,
    expected.map((b) => ({ tex: b.latex, label: null, kind: 'display' })),
    truth.macros || {}
  );
  const queue = new Map();
  expected.forEach((b, i) => {
    if (!queue.has(b.latex)) queue.set(b.latex, []);
    queue.get(b.latex).push(i);
  });
  // Compared as the page sets them: the author's shorthand spelled out.
  const spelled = new Map(expected.map((b) => [b.latex, match.expandMacros(b.latex, truth.macros || {})]));
  const pairs = [];
  for (const [block, texValue] of matched) {
    pairs.push({
      block,
      truth: queue.get(texValue).shift(),
      agreement: match.characterAgreement(doc.blocks[block].raw || '', spelled.get(texValue)),
    });
  }

  let detected = 0;
  let fragments = 0;
  const invented = [];
  doc.blocks.forEach((b, i) => {
    if (b.t !== 'math') return;
    detected++;
    if (matched.has(i)) return;
    const raw = b.raw || '';
    if (expected.some((e) => match.characterContainment(raw, spelled.get(e.latex)) >= 0.8)) fragments++;
    else invented.push(i);
  });
  const claimed = new Set(pairs.map((p) => p.truth));
  const missed = expected.map((_, i) => i).filter((i) => !claimed.has(i));
  return { expected, detected, pairs, fragments, invented, missed };
}

// ---------------------------------------------------------------------------
// Recognition against the author's LaTeX
// ---------------------------------------------------------------------------

function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/**
 * A formula as KaTeX builds it: symbols in reading order, with the structure
 * that changes meaning — fractions, scripts, radicals, limits, arrays — as
 * open and close marks. Rendering is what expands the author's macros and
 * makes `\sum_a^b` and `\sum^b_a` the same thing; spacing and grouping braces
 * do not survive it, which is right, because they do not change the formula.
 */
function mathTokens(latex, macros) {
  const clean = String(latex || '')
    .replace(/\\(?:tag|label)\*?\s*\{[^{}]*\}/g, ' ')
    .replace(/\\(?:nonumber|notag)\b/g, ' ')
    .trim();
  if (!clean) return null;
  let markup;
  try {
    markup = engine.katex().renderToString(clean, {
      displayMode: true,
      output: 'mathml',
      throwOnError: true,
      strict: 'ignore',
      trust: false,
      macros: { ...(macros || {}) },
    });
  } catch {
    return null;
  }
  markup = markup.replace(/<annotation[\s\S]*?<\/annotation>/g, '');
  const tokens = [];
  const pattern =
    /<(\/?)(mfrac|msqrt|mroot|msup|msub|msubsup|munder|mover|munderover|mtable|mtr)\b|<(mi|mo|mn|mtext|ms)\b([^>]*)>([^<]*)<\/\3>/g;
  for (const m of markup.matchAll(pattern)) {
    if (m[2]) {
      tokens.push(`<${m[1]}${m[2]}>`);
      continue;
    }
    const text = decodeEntities(m[5]).normalize('NFKC').replace(/[⁡-⁤​ \s]/g, '');
    if (!text) continue;
    const variant = /mathvariant="([^"]+)"/.exec(m[4])?.[1];
    const styled = variant && variant !== 'normal' && variant !== 'italic' ? `${variant}:` : '';
    for (const ch of Array.from(text)) tokens.push(styled + ch);
  }
  return tokens;
}

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

/** 1 when KaTeX builds the same formula from both; less by the edits between them. */
function fidelity(latex, expected, macros) {
  const read = mathTokens(latex, {});
  const truth = mathTokens(expected, macros);
  if (!read || !truth || !truth.length) return 0;
  return Math.max(0, 1 - editDistance(read, truth) / Math.max(read.length, truth.length));
}

/** Exactly as the app would have asked, for equations the key is sure of. */
async function recognitionScore(pdf, doc, truth, equations) {
  const usable = equations.pairs
    .filter((p) => p.agreement >= 0.6 && doc.blocks[p.block].r)
    .sort((a, b) => a.block - b.block);
  const step = Math.max(1, usable.length / Math.max(1, Math.min(LIMIT, usable.length)));
  const sample = [];
  for (let at = 0; at < usable.length && sample.length < LIMIT; at += step) sample.push(usable[Math.floor(at)]);

  const rows = [];
  for (const pair of sample) {
    const block = doc.blocks[pair.block];
    const expected = equations.expected[pair.truth].latex;
    const { tight, context } = await engine.displayCrops(pdf, block);
    const started = Date.now();
    const row = { block: pair.block, page: block.p, expected, latex: '', draft: '', accepted: false, fidelity: 0, draftFidelity: 0, cached: false, failed: null };
    try {
      const { result, cached } = await engine.recognize(
        { endpoint: ENDPOINT, cache: CACHE },
        tight.base64,
        context.base64,
        block.raw,
        doc.ocrText
      );
      row.cached = cached;
      row.latex = result.latex || '';
      row.draft = result.draft || '';
      row.accepted = result.verified === true && (result.confidence ?? 0) >= 0.86;
      row.fidelity = fidelity(row.latex, expected, truth.macros);
      row.draftFidelity = fidelity(row.draft, expected, truth.macros);
    } catch (e) {
      row.failed = e.message;
    }
    row.seconds = (Date.now() - started) / 1000;
    rows.push(row);
    process.stderr.write(`\r  recognising ${rows.length}/${sample.length}…    `);
  }
  process.stderr.write('\r' + ' '.repeat(40) + '\r');
  return rows;
}

const EXACT = 0.999;
const CLOSE = 0.9;

function recognitionSummary(rows) {
  const done = rows.filter((r) => !r.failed);
  const accepted = done.filter((r) => r.accepted);
  const timed = done.filter((r) => !r.cached).map((r) => r.seconds);
  return {
    sent: rows.length,
    failed: rows.length - done.length,
    accepted: accepted.length,
    exact: accepted.filter((r) => r.fidelity >= EXACT).length,
    close: accepted.filter((r) => r.fidelity >= CLOSE && r.fidelity < EXACT).length,
    wrong: accepted.filter((r) => r.fidelity < CLOSE).length,
    lost: done.filter((r) => !r.accepted && r.fidelity >= CLOSE).length,
    fidelity: done.length ? done.reduce((n, r) => n + r.fidelity, 0) / done.length : 0,
    timed: timed.length,
    seconds: timed.reduce((n, s) => n + s, 0),
  };
}

// ---------------------------------------------------------------------------

async function run(file, service) {
  const label = path.basename(file);
  const pdf = await engine.openPdf(file);
  try {
    const doc = await engine.extract(pdf);
    const { id, stampSeen } = await identify(file, doc, pdf);
    console.log('\n' + '='.repeat(78));
    console.log(`${label} — ${id ? `arXiv ${id}` : 'no arXiv id'} — ${doc.pageCount} pages${doc.ocrText ? ' — OCR text layer' : ''}`);
    console.log('='.repeat(78));
    const localSource = SOURCE && fs.existsSync(SOURCE) && fs.statSync(SOURCE).isDirectory();
    if (!id && !localSource) {
      console.log('no source to score against');
      return null;
    }
    const files = await sourceFiles(id);
    const truth = files.length ? engine.tex().document.buildDocFromTex(files, { pageCount: doc.pageCount }) : null;
    if (!truth) {
      console.log(files.length ? 'the source would not build into a document' : 'arXiv has no source for it (PDF-only submission)');
      return null;
    }

    const eq = equationScore(doc, truth);
    const prose = proseScore(doc, truth);
    const heads = headingScore(doc, truth);
    const matched = eq.pairs.length;

    console.log(
      `equations   the paper sets ${eq.expected.length}; the reader found ${eq.detected}, ${matched} of them the paper's` +
        ` (recall ${pct(matched, eq.expected.length)}, precision ${pct(matched, eq.detected)})`
    );
    console.log(`            ${eq.fragments} pieces of one of the paper's · ${eq.invented.length} not in the paper at all`);
    console.log(
      `prose       ${pct(prose.sharedWords, prose.expectedWords)} of the paper's words arrive · ` +
        `${pct(prose.sharedWords, prose.foundWords)} of the reader's words are the paper's`
    );
    console.log(
      `paragraphs  ${prose.located}/${prose.paragraphs} located · ${pct(prose.ordered, prose.located)} in order · ` +
        `${pct(prose.split, prose.located)} split · ${pct(prose.merged, prose.claimed)} of the reader's merge several`
    );
    console.log(`headings    ${heads.matched}/${heads.expected} of the paper's heads found · ${heads.found - heads.matched} the paper does not have`);
    console.log(
      `references  ${truth.referencesAt >= 0 ? 'in the paper' : 'none in the source'} · ` +
        `${doc.referencesAt >= 0 ? 'the reader found where they start' : 'the reader did not find them'}`
    );
    console.log(`arXiv stamp ${stampSeen ? 'kept by extraction' : 'NOT in the extracted text — the app would not know this paper has source'}`);

    if (eq.missed.length) {
      console.log(`  missed, e.g.`);
      for (const i of eq.missed.slice(0, 3)) console.log(`    ${shorten(eq.expected[i].latex)}`);
    }
    if (eq.invented.length) {
      console.log(`  not in the paper, e.g.`);
      for (const i of eq.invented.slice(0, 3)) console.log(`    p${doc.blocks[i].p}  ${shorten(doc.blocks[i].raw)}`);
    }

    let recognition = null;
    if (OCR && service) {
      const rows = await recognitionScore(pdf, doc, truth, eq);
      recognition = recognitionSummary(rows);
      const r = recognition;
      console.log(
        `recognition ${r.sent} sent · ${r.accepted} accepted: ${r.exact} exact, ${r.close} close, ${r.wrong} WRONG · ` +
          `${r.lost} rejected though close · mean fidelity ${r.fidelity.toFixed(2)}` +
          (r.timed ? ` · ${(r.seconds / r.timed).toFixed(1)} s/equation` : '')
      );
      if (r.failed) console.log(`            ${r.failed} requests failed`);
      for (const row of rows.filter((x) => x.accepted && x.fidelity < CLOSE)) {
        console.log(`  accepted but wrong  p${row.page} fidelity ${row.fidelity.toFixed(2)}`);
        console.log(`    paper   ${shorten(row.expected)}`);
        console.log(`    reader  ${shorten(row.latex)}`);
      }
    }

    return {
      file: label,
      id,
      pages: doc.pageCount,
      stampSeen,
      equations: {
        expected: eq.expected.length,
        detected: eq.detected,
        matched,
        fragments: eq.fragments,
        invented: eq.invented.length,
      },
      prose,
      headings: heads,
      references: { inPaper: truth.referencesAt >= 0, found: doc.referencesAt >= 0 },
      recognition,
    };
  } finally {
    pdf.destroy();
  }
}

(async () => {
  if (!files.length) {
    console.log(
      'usage: node tools/verify-truth.js paper.pdf [more.pdf] [--source id|dir]\n' +
        '                                  [--ocr] [--limit 12] [--cache dir] [--endpoint url] [--json out.json]'
    );
    process.exit(1);
  }
  const service = OCR ? await engine.health(ENDPOINT) : null;
  if (OCR) {
    console.log(
      service
        ? `\nservice  ${ENDPOINT}  ocr=${service.ocr}  verifier=${service.verifier ?? 'NONE'}`
        : `\n! no recognition service at ${ENDPOINT} — scoring layout only.`
    );
  }

  const results = [];
  for (const file of files) {
    try {
      const result = await run(file, service);
      if (result) results.push(result);
    } catch (e) {
      console.log(`\n${path.basename(file)}: failed — ${e.stack || e.message}`);
    }
  }

  const sum = (pick) => results.reduce((n, r) => n + (pick(r) || 0), 0);
  const totals = {
    papers: results.length,
    equations: {
      expected: sum((r) => r.equations.expected),
      detected: sum((r) => r.equations.detected),
      matched: sum((r) => r.equations.matched),
      fragments: sum((r) => r.equations.fragments),
      invented: sum((r) => r.equations.invented),
    },
    prose: {
      expectedWords: sum((r) => r.prose.expectedWords),
      foundWords: sum((r) => r.prose.foundWords),
      sharedWords: sum((r) => r.prose.sharedWords),
      paragraphs: sum((r) => r.prose.paragraphs),
      located: sum((r) => r.prose.located),
      ordered: sum((r) => r.prose.ordered),
      split: sum((r) => r.prose.split),
    },
    headings: { expected: sum((r) => r.headings.expected), found: sum((r) => r.headings.found), matched: sum((r) => r.headings.matched) },
    stampsSeen: results.filter((r) => r.stampSeen).length,
  };
  const recognised = results.filter((r) => r.recognition);
  if (recognised.length) {
    totals.recognition = {};
    for (const key of ['sent', 'failed', 'accepted', 'exact', 'close', 'wrong', 'lost', 'timed', 'seconds']) {
      totals.recognition[key] = recognised.reduce((n, r) => n + r.recognition[key], 0);
    }
  }

  if (results.length > 1) {
    const t = totals;
    console.log('\n' + '='.repeat(78));
    console.log(`all ${t.papers} papers`);
    console.log(
      `equations   recall ${pct(t.equations.matched, t.equations.expected)} · precision ${pct(t.equations.matched, t.equations.detected)} · ` +
        `${t.equations.fragments} pieces · ${t.equations.invented} invented`
    );
    console.log(
      `prose       words ${pct(t.prose.sharedWords, t.prose.expectedWords)} arrive · ${pct(t.prose.sharedWords, t.prose.foundWords)} are the paper's · ` +
        `order ${pct(t.prose.ordered, t.prose.located)} · split ${pct(t.prose.split, t.prose.located)}`
    );
    console.log(`headings    ${pct(t.headings.matched, t.headings.expected)} found`);
    console.log(`arXiv stamp kept in ${t.stampsSeen}/${t.papers}`);
    if (t.recognition) {
      const r = t.recognition;
      console.log(
        `recognition ${r.accepted}/${r.sent} accepted: ${r.exact} exact, ${r.close} close, ${r.wrong} wrong · ${r.lost} rejected though close` +
          (r.timed ? ` · ${(r.seconds / r.timed).toFixed(1)} s/equation` : '')
      );
    }
  }

  if (JSON_OUT) {
    fs.mkdirSync(path.dirname(path.resolve(JSON_OUT)), { recursive: true });
    fs.writeFileSync(JSON_OUT, JSON.stringify({ generatedAt: new Date().toISOString(), endpoint: OCR ? ENDPOINT : null, totals, papers: results }, null, 2));
    console.log(`\nnumbers written to ${JSON_OUT}`);
  }
  if (!results.length) process.exitCode = 1;
})();
