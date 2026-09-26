#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');

const root = path.join(__dirname, '..');
pdfjsLib.GlobalWorkerOptions.workerSrc = require.resolve('pdfjs-dist/legacy/build/pdf.worker.js');
vm.runInThisContext(fs.readFileSync(path.join(root, 'assets/pdfjs/engine.txt'), 'utf8'));

(async () => {
  const file = path.join(__dirname, 'fixtures/pipeline.pdf');
  const pdf = await pdfjsLib.getDocument({
    data: new Uint8Array(fs.readFileSync(file)),
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
  const started = Date.now();
  const meta = await ReadingLayout.readMeta(pdf);
  const pages = await ReadingLayout.collectPages(pdfjsLib, pdf);
  const doc = ReadingLayout.buildDoc(pages, meta);
  const text = doc.blocks.map((block) => block.s).join('\n');
  const maths = doc.blocks.filter((block) => block.t === 'math').length;
  const leftEnd = text.indexOf('left column ends with omega');
  const rightStart = text.indexOf('right column begins with beta');
  const checks = {
    pages: doc.pageCount === 3,
    title: doc.title === 'Reading Pipeline Fixture',
    equations: maths === 2,
    columnOrder: leftEnd >= 0 && rightStart > leftEnd,
    noWeldedColumns: !text.includes('alpha terleaving'),
  };
  const report = {
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - started,
    checks,
    diagnostics: doc.diagnostics,
    counts: doc.blocks.reduce((all, block) => {
      all[block.t] = (all[block.t] || 0) + 1;
      return all;
    }, {}),
  };
  const trace = path.join(root, '.trace');
  fs.mkdirSync(trace, { recursive: true });
  fs.writeFileSync(path.join(trace, 'pipeline.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (Object.values(checks).some((ok) => !ok)) process.exit(1);
  await pdf.destroy();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
