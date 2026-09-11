#!/usr/bin/env node
/*
 * Tier 1 of the maths pipeline: recover the author's own LaTeX.
 *
 * ~40% of a physics reading list is arXiv preprints, and arXiv serves the
 * original .tex. That is not OCR — it is the source, so the equations are
 * exact. The work is in the plumbing: authors define their own shorthand
 * (\be for \begin{equation}, \oneover for \frac{1}{#1}), so the macros have
 * to come along with the equations. KaTeX takes them directly via its
 * `macros` option, so they are harvested rather than expanded.
 *
 *   node tools/arxiv-source.js <pdf|arxiv-id> [...]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const os = require('os');

const UA = 'Reading/1.0 (personal reading app; contact via arxiv account)';
const ARXIV_ID = /arXiv:\s*([0-9]{4}\.[0-9]{4,5}|[a-z-]+\/[0-9]{7})(v[0-9]+)?/i;

/** arXiv asks for one request every three seconds. */
let lastFetch = 0;
function politeDelay() {
  const wait = 3000 - (Date.now() - lastFetch);
  if (wait > 0) execFileSync('sleep', [String(wait / 1000)]);
  lastFetch = Date.now();
}

async function idFromPdf(pdfPath) {
  const R = path.join(__dirname, '..');
  const pdfjsLib = require(path.join(R, 'node_modules/pdfjs-dist/legacy/build/pdf.js'));
  pdfjsLib.GlobalWorkerOptions.workerSrc = path.join(R, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.js');
  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const pdf = await pdfjsLib.getDocument({ data, useSystemFonts: true, isEvalSupported: false, verbosity: 0 }).promise;
  const tc = await pdf.getPage(1).then((p) => p.getTextContent());
  const text = tc.items.map((i) => i.str).join(' ');
  pdf.destroy();
  const m = text.match(ARXIV_ID);
  return m ? m[1] + (m[2] || '') : null;
}

function fetchSource(id, destDir) {
  politeDelay();
  const archive = path.join(destDir, 'src');
  execFileSync('curl', ['-sL', '-A', UA, '-o', archive, `https://arxiv.org/e-print/${id}`], { stdio: 'pipe' });
  const kind = execFileSync('file', ['-b', archive]).toString();
  if (/PDF/i.test(kind)) return null; // author submitted PDF only — no source
  try {
    execFileSync('tar', ['xzf', archive, '-C', destDir], { stdio: 'pipe' });
  } catch {
    // A single-file submission is just gzipped .tex, not a tarball.
    const out = path.join(destDir, 'main.tex');
    execFileSync('sh', ['-c', `gunzip -c ${JSON.stringify(archive)} > ${JSON.stringify(out)}`]);
  }
  return destDir;
}

/** Read a balanced {...} group starting at the brace index `open`. */
function readGroup(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return { body: s.slice(open + 1, i), end: i };
  }
  return null;
}

function harvestMacros(tex) {
  const macros = {};
  const add = (re, arity) => {
    let m;
    const rx = new RegExp(re.source, 'g');
    while ((m = rx.exec(tex))) {
      const grp = readGroup(tex, tex.indexOf('{', m.index + m[0].length - 1));
      if (!grp) continue;
      macros['\\' + m[1]] = grp.body;
      if (arity && m[2]) macros['\\' + m[1] + '#args'] = Number(m[2]);
    }
  };
  add(/\\def\s*\\(\w+)\s*\{/);
  add(/\\newcommand\s*\*?\s*\{?\\(\w+)\}?\s*(?:\[(\d)\])?\s*\{/, true);
  add(/\\renewcommand\s*\*?\s*\{?\\(\w+)\}?\s*(?:\[(\d)\])?\s*\{/, true);
  return macros;
}

function extractEquations(tex, macros) {
  const body = tex.includes('\\begin{document}') ? tex.split('\\begin{document}').pop() : tex;
  const out = [];
  const envs = /\\begin\{(equation\*?|align\*?|eqnarray\*?|gather\*?|multline\*?|displaymath)\}([\s\S]*?)\\end\{\1\}/g;
  let m;
  while ((m = envs.exec(body))) out.push({ kind: m[1], tex: m[2].trim() });

  // Author shorthand: \be … \ee, when those resolve to equation delimiters.
  for (const [open, close] of [['be', 'ee'], ['ba', 'ea'], ['beq', 'eeq']]) {
    if (!/begin\{(equation|align|eqnarray)/.test(macros['\\' + open] || '')) continue;
    const rx = new RegExp('\\\\' + open + '\\b([\\s\\S]*?)\\\\' + close + '\\b', 'g');
    while ((m = rx.exec(body))) out.push({ kind: open, tex: m[1].trim() });
  }
  const displayed = /\\\[([\s\S]*?)\\\]/g;
  while ((m = displayed.exec(body))) out.push({ kind: 'displaymath', tex: m[1].trim() });
  return out;
}

function concatTex(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.tex'));
  return files
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('\n')
    .replace(/(?<!\\)%.*/g, '');
}

async function run(target) {
  const isId = /^([0-9]{4}\.[0-9]{4,5}|[a-z-]+\/[0-9]{7})(v[0-9]+)?$/i.test(target);
  const id = isId ? target : await idFromPdf(target);
  const label = path.basename(target).slice(0, 34);
  if (!id) return console.log(`${label.padEnd(36)} no arXiv id`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxiv-'));
  try {
    if (!fetchSource(id, dir)) return console.log(`${label.padEnd(36)} ${id}  source is PDF-only`);
    const tex = concatTex(dir);
    if (!tex.trim()) return console.log(`${label.padEnd(36)} ${id}  no .tex in archive`);
    const macros = harvestMacros(tex);
    const eqs = extractEquations(tex, macros);
    console.log(
      `${label.padEnd(36)} ${id.padEnd(12)} macros=${String(Object.keys(macros).length).padStart(3)}  equations=${String(eqs.length).padStart(4)}`
    );
    if (process.env.SHOW) eqs.slice(0, 3).forEach((e) => console.log('     ', e.tex.replace(/\s+/g, ' ').slice(0, 96)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  for (const t of process.argv.slice(2)) {
    try { await run(t); } catch (e) { console.log(path.basename(t).slice(0, 34).padEnd(36), 'failed:', e.message.slice(0, 60)); }
  }
})();
