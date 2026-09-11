#!/usr/bin/env node
/*
 * Runs the app's real extraction pipeline over PDFs, in node, and prints what
 * the reading view would show. Same engine.txt the WebView loads — no second
 * implementation to drift.
 *
 *   node tools/verify-extract.js path/to/paper.pdf [--blocks 30]
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
pdfjsLib.GlobalWorkerOptions.workerSrc = require.resolve('pdfjs-dist/legacy/build/pdf.worker.js');

vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', 'assets', 'pdfjs', 'engine.txt'), 'utf8'), {
  filename: 'engine.txt',
});
const Layout = globalThis.ReadingLayout;

function preview(s, n = 150) {
  return s.length > n ? s.slice(0, n) + '…' : s;
}

async function run(file, showBlocks) {
  const data = new Uint8Array(fs.readFileSync(file));
  const pdf = await pdfjsLib.getDocument({
    data,
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;

  const started = Date.now();
  const meta = await Layout.readMeta(pdf);
  const pages = await Layout.collectPages(pdfjsLib, pdf);
  const doc = Layout.buildDoc(pages, meta);
  const ms = Date.now() - started;

  const counts = {};
  for (const b of doc.blocks) counts[b.t] = (counts[b.t] || 0) + 1;

  // Judge on body prose only: references and equation fragments are short by
  // nature and would mask a real regression in paragraph assembly.
  const body = doc.blocks.slice(0, doc.referencesAt >= 0 ? doc.referencesAt : doc.blocks.length);
  const prose = body.filter((b) => b.t === 'p');
  const lens = prose.map((b) => b.s.length).sort((a, b) => a - b);
  const at = (q) => (lens.length ? lens[Math.floor((lens.length - 1) * q)] : 0);
  const median = at(0.5);
  const p75 = at(0.75);
  const shortish = prose.filter((b) => b.s.length < 90).length;

  console.log('\n' + '='.repeat(72));
  console.log(path.basename(file));
  console.log('='.repeat(72));
  console.log(`pages          ${doc.pageCount}   (${ms} ms, ${(ms / doc.pageCount).toFixed(0)} ms/page)`);
  console.log(`title          ${doc.title ?? '(none)'}`);
  console.log(`author         ${doc.author ?? '(none)'}`);
  console.log(`chars          ${doc.charCount}  (content ${doc.contentCharCount})`);
  console.log(`references at  ${doc.referencesAt >= 0 ? `block ${doc.referencesAt}` : 'not found'}`);
  console.log(`scanned        ${doc.scanned}`);
  console.log(`blocks         ${doc.blocks.length}  ${JSON.stringify(counts)}`);
  console.log(
    `body prose     ${prose.length} paragraphs · median ${median} · p75 ${p75} · ${shortish} under 90 chars`
  );

  const warn = [];
  if (!doc.scanned && p75 < 150) warn.push('paragraphs look like single lines — assembly may be failing');
  if (!doc.title) warn.push('no title found');
  if (prose.length && shortish / prose.length > 0.6) warn.push('most paragraphs are very short');
  if (!doc.blocks.some((b) => /^h[123]$/.test(b.t))) warn.push('no headings detected');
  if (doc.blocks.some((b) => /^h[123]$/.test(b.t) && /^\s*\d+\s+(chapter|section)\b/i.test(b.s)))
    warn.push('a running head leaked through as a heading');
  if (warn.length) console.log('\nWARNINGS\n  - ' + warn.join('\n  - '));

  console.log('\n--- first blocks ---');
  for (const b of doc.blocks.slice(0, showBlocks)) {
    const tag = b.t.padEnd(7);
    console.log(
      b.t === 'figure'
        ? `${tag} p${b.p} [region ${b.r.w.toFixed(2)}x${b.r.h.toFixed(2)}]`
        : `${tag} p${b.p} ${preview(b.s)}`
    );
  }
  return doc;
}

(async () => {
  const args = process.argv.slice(2);
  const bi = args.indexOf('--blocks');
  const showBlocks = bi >= 0 ? Number(args[bi + 1]) : 24;
  const files = args.filter((a, i) => !a.startsWith('--') && (bi < 0 || (i !== bi && i !== bi + 1)));
  if (!files.length) {
    console.error('usage: node tools/verify-extract.js <file.pdf> [more.pdf ...] [--blocks 30]');
    process.exit(1);
  }
  for (const f of files) {
    try {
      await run(f, showBlocks);
    } catch (e) {
      console.error(`\n${path.basename(f)}: FAILED — ${e.message}`);
    }
  }
})();
