#!/usr/bin/env node
/*
 * Runs the app's LaTeX-to-reading-view converter in node, against real arXiv
 * submissions, and reports what the reader would show.
 *
 * The number that matters is the last one: the share of display equations the
 * bundled KaTeX actually accepts. Anything it rejects is an equation that
 * arrives on the phone as a line of symbols instead of typeset maths.
 *
 *   node tools/verify-tex.js 1706.03762 gr-qc/0602001 [--blocks 20]
 *   node tools/verify-tex.js path/to/submission.tar.gz
 *
 * Sources cached in .trace/sources (by verify-truth) are read from there.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(os.tmpdir(), 'reading-tex-build');

function build() {
  execFileSync(
    path.join(ROOT, 'node_modules/.bin/tsc'),
    [
      'src/tex/document.ts',
      'src/tex/text.ts',
      'src/tex/macros.ts',
      '--ignoreConfig',
      '--ignoreDeprecations', '6.0',
      '--outDir', OUT,
      '--module', 'commonjs',
      '--target', 'es2020',
      '--skipLibCheck',
      '--moduleResolution', 'node',
    ],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return require(path.join(OUT, 'tex/document.js'));
}

/** Minimal tar reader, same shape as the one the app ships. */
function untar(bytes) {
  const files = [];
  const text = (o, n) => {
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

function sourceFiles(raw) {
  let plain = raw;
  try {
    plain = zlib.gunzipSync(raw);
  } catch (e) {
    /* already plain */
  }
  const entries = untar(plain);
  if (!entries.length) {
    const text = plain.toString('utf8');
    return /\\(documentclass|begin\{document\})/.test(text) ? [{ name: 'main.tex', text }] : [];
  }
  return entries
    .filter((f) => /\.(tex|ltx|bbl|sty|cls)$/i.test(f.name) || !/\.[A-Za-z0-9]{1,5}$/.test(f.name))
    .filter((f) => f.data.length > 0 && f.data.length < 6_000_000)
    .map((f) => ({ name: f.name, text: Buffer.from(f.data).toString('utf8') }))
    .filter((f) => /\\(documentclass|begin\{|section|bibitem|end\{|def|newcommand)/.test(f.text));
}

let lastFetch = 0;
async function eprint(id) {
  const wait = 3000 - (Date.now() - lastFetch);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastFetch = Date.now();
  const res = await fetch(`https://arxiv.org/e-print/${id}`, {
    headers: { 'user-agent': 'Reading/1.0 (personal reading app)' },
  });
  if (!res.ok) throw new Error(`arXiv e-print returned ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function preview(s, n = 120) {
  return (s.length > n ? s.slice(0, n) + '…' : s).replace(/\n/g, ' ');
}

/** Sources verify-truth already fetched, so arXiv is asked once per paper. */
const CACHE = path.join(ROOT, '.trace', 'sources');

async function run(target, showBlocks, tex) {
  const cached = path.join(CACHE, `${target.replace(/\//g, '_')}.json`);
  const files = fs.existsSync(target)
    ? sourceFiles(fs.readFileSync(target))
    : fs.existsSync(cached)
      ? JSON.parse(fs.readFileSync(cached, 'utf8'))
      : sourceFiles(await eprint(target));
  console.log(`\n=== ${target} — ${files.length} source file(s) ===`);
  if (!files.length) {
    console.log('  no LaTeX source (author submitted a PDF)');
    return null;
  }

  const started = Date.now();
  const doc = tex.buildDocFromTex(files, {});
  const ms = Date.now() - started;
  if (!doc) {
    console.log('  source present but no document could be built');
    return null;
  }

  const counts = {};
  for (const b of doc.blocks) counts[b.t] = (counts[b.t] || 0) + 1;
  const paragraphs = doc.blocks.filter((b) => b.t === 'p');
  const median = paragraphs.length
    ? paragraphs.map((b) => b.s.length).sort((a, b) => a - b)[Math.floor(paragraphs.length / 2)]
    : 0;
  const inline = doc.blocks.reduce(
    (n, b) => n + (b.runs || []).filter((r) => r.t === 'math').length,
    0
  );

  console.log(`  title    ${doc.title}`);
  console.log(`  author   ${doc.author}`);
  console.log(`  built in ${ms} ms · ${doc.blocks.length} blocks · ${doc.charCount} chars`);
  console.log(`  blocks   ${JSON.stringify(counts)}`);
  console.log(`  prose    median paragraph ${median} chars`);
  console.log(`  inline   ${inline} maths runs · ${Object.keys(doc.macros || {}).length} macros`);
  console.log(`  refs at  block ${doc.referencesAt}`);

  // KaTeX is the same renderer the phone uses, so what it rejects here is
  // exactly what would fail to draw there.
  const katex = require(path.join(ROOT, 'node_modules/katex'));
  const check = (value, displayMode) => {
    try {
      katex.renderToString(value, {
        displayMode,
        throwOnError: true,
        strict: 'ignore',
        trust: false,
        macros: { ...(doc.macros || {}) },
      });
      return null;
    } catch (e) {
      return String(e.message || e).slice(0, 110);
    }
  };

  const display = doc.blocks.filter((b) => b.t === 'math');
  const failures = [];
  for (const b of display) {
    const error = check(b.latex, true);
    if (error) failures.push({ tex: b.latex, error });
  }
  let inlineBad = 0;
  for (const b of doc.blocks) {
    for (const r of b.runs || []) {
      if (r.t === 'math' && check(r.latex || r.source, false)) inlineBad++;
    }
  }

  const ok = display.length - failures.length;
  const rate = display.length ? ((ok / display.length) * 100).toFixed(1) : '—';
  console.log(`  KaTeX    display ${ok}/${display.length} (${rate}%) · inline ${inline - inlineBad}/${inline}`);
  for (const f of failures.slice(0, 6)) {
    console.log(`    ✗ ${preview(f.tex, 90)}`);
    console.log(`      ${f.error}`);
  }

  if (showBlocks) {
    console.log('  ---');
    for (const b of doc.blocks.slice(0, showBlocks)) {
      console.log(`  [${b.t}${b.latex ? ' tex' : ''}] p${b.p} ${preview(b.s)}`);
    }
  }
  return { display: display.length, ok, inline, inlineBad };
}

(async () => {
  const args = process.argv.slice(2);
  const at = args.indexOf('--blocks');
  const showBlocks = at >= 0 ? Number(args[at + 1]) || 20 : 0;
  const targets = args.filter((a, i) => a !== '--blocks' && (at < 0 || i !== at + 1));
  if (!targets.length) {
    console.error('usage: node tools/verify-tex.js <arxiv-id|submission.tar.gz> … [--blocks 20]');
    process.exit(2);
  }

  const tex = build();
  const totals = { display: 0, ok: 0, inline: 0, inlineBad: 0 };
  for (const target of targets) {
    try {
      const result = await run(target, showBlocks, tex);
      if (result) for (const k of Object.keys(totals)) totals[k] += result[k];
    } catch (e) {
      console.log(`\n=== ${target} ===\n  failed: ${e.message}`);
    }
  }
  if (targets.length > 1) {
    const rate = totals.display ? ((totals.ok / totals.display) * 100).toFixed(1) : '—';
    console.log(`\nall papers: display ${totals.ok}/${totals.display} (${rate}%) · inline ${totals.inline - totals.inlineBad}/${totals.inline}`);
  }
})();
