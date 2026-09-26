#!/usr/bin/env node
// Exercise the actual PDF fallback. Optional --baseline <engine.txt> compares
// render timing and exact JPEG bytes for the same rectangles before/after.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { createCanvas } = require('@napi-rs/canvas');
const engine = require('./lib/engine');

function load(file) {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  return context.ReadingLayout;
}

async function geometry() {
  const pdf = await engine.openPdf('tools/fixtures/pipeline.pdf');
  try {
    const pages = await engine.Layout.collectPages(engine.pdfjsLib, pdf);
    const pieces = pages[1].lines.filter(line => line.math && line.top > 180 && line.bottom < 225);
    assert.equal(pieces.length, 4, 'fixture contains numerator, denominator and summation limits');
    const doc = engine.Layout.buildDoc(pages, await engine.Layout.readMeta(pdf));
    const equation = doc.blocks.find(block => block.p === 2 && block.t === 'math');
    assert.ok(equation);
    for (const piece of pieces) {
      assert.ok(!piece.inline, `cross-column text stole ${piece.text}`);
      assert.ok(equation.raw.includes(piece.text), `missing equation row ${piece.text}`);
      // Rectangles are quantized to four decimal places.
      assert.ok(equation.r.y * pages[1].height <= piece.top + 0.1, 'top clipped');
      assert.ok((equation.r.y + equation.r.h) * pages[1].height >= piece.bottom - 0.1, 'bottom clipped');
    }
    assert.ok(!equation.raw.includes('column'), 'neighbouring prose entered equation');
    return doc.blocks.filter(block => block.t === 'math');
  } finally {
    await pdf.destroy();
  }
}

function inlineRegression() {
  const prose = { text: 'A sentence with an inline fraction inside it.', math: false,
    x0: 40, x1: 250, top: 100, bottom: 112, y: 110, size: 10 };
  const inline = { text: 'Q', math: true, x0: 140, x1: 147, top: 98, bottom: 106, y: 104, size: 7 };
  const display = { ...inline, x0: 360, x1: 367 };
  const page = { num: 1, width: 600, height: 800, draws: [], lines: [prose, inline, display] };
  engine.Layout.buildDoc([page], {});
  assert.equal(inline.inline, true, 'real inline fraction must stay attached');
  assert.notEqual(display.inline, true, 'same baseline in another column is not inline');
}

async function lifecycle() {
  const pages = [0, 1].map(() => ({
    cleanups: 0,
    getViewport: ({ scale }) => ({ width: 100 * scale, height: 100 * scale }),
    cleanup() { this.cleanups++; },
    render() { return { promise: Promise.resolve() }; },
  }));
  const pdf = { getPage: async number => pages[number - 1] };
  const canvases = [];
  const render = page => engine.Layout.renderRegion(pdf, {
    page, x: 0, y: 0, w: 1, h: 1, targetPx: 100,
    createCanvas(w, h) {
      // Model browser canvas release explicitly. The Node canvas backend
      // clamps zero dimensions instead of preserving them as DOM canvas does.
      const canvas = { width: w, height: h, getContext: () => ({ fillRect() {} }), toDataURL: () => '' };
      canvases.push(canvas);
      return canvas;
    },
  });
  await render(1); await render(1);
  assert.equal(pages[0].cleanups, 0, 'same-page crops reuse operators');
  await render(2);
  assert.equal(pages[0].cleanups, 1, 'switching pages releases the previous page');
  pages[1].render = () => { throw new Error('render failed'); };
  await assert.rejects(render(2), /render failed/);
  assert.equal(pages[1].cleanups, 1, 'failed rendering releases the page');
  assert.ok(canvases.every(canvas => canvas.width === 0 && canvas.height === 0), 'raster canvases leaked');
}

async function renderRun(layout, regions) {
  const pdf = await engine.openPdf('tools/fixtures/pipeline.pdf');
  let cleanups = 0;
  try {
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const cleanup = page.cleanup.bind(page);
      page.cleanup = (...args) => { cleanups++; return cleanup(...args); };
    }
    const hashes = [];
    const start = performance.now();
    for (const block of regions) {
      // Multiple equations and their context crops commonly share a page.
      for (let i = 0; i < 8; i++) {
        for (const [rect, px] of [[block.r, 800], [engine.paddedRegion(block.r, 0.01, 1.25, 0.025), 960]]) {
          const crop = await layout.renderRegion(pdf, { page: block.p, ...rect,
            targetPx: px, quality: 0.9, trim: 1, createCanvas });
          hashes.push(createHash('sha256').update(crop.url).digest('hex'));
        }
      }
    }
    return { ms: performance.now() - start, hashes, cleanups };
  } finally {
    await pdf.destroy();
  }
}

(async () => {
  const regions = await geometry();
  inlineRegression();
  await lifecycle();
  console.log('Crop geometry: full two-column equation retained; true inline maths still attached.');
  const at = process.argv.indexOf('--baseline');
  if (at < 0) return;
  const baseline = load(process.argv[at + 1]);
  const before = [], after = [];
  // Warm both, then alternate order to reduce first-run bias.
  await renderRun(baseline, regions);
  await renderRun(engine.Layout, regions);
  for (let pass = 0; pass < 5; pass++) {
    let a, b;
    if (pass % 2) { b = await renderRun(engine.Layout, regions); a = await renderRun(baseline, regions); }
    else { a = await renderRun(baseline, regions); b = await renderRun(engine.Layout, regions); }
    assert.deepEqual(b.hashes, a.hashes, 'render optimization changed JPEG pixels');
    assert.equal(a.cleanups, 32);
    assert.equal(b.cleanups, 1, 'only the previous page is released while rendering');
    before.push(a.ms); after.push(b.ms);
  }
  const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const report = { cropsPerPass: 32, passes: 5, identicalJpegs: 160,
    beforeMedianMs: median(before), afterMedianMs: median(after),
    beforeMs: before, afterMs: after, speedup: median(before) / median(after),
    note: 'Node fixture benchmark; measures rendering, not model inference or phone performance.' };
  fs.mkdirSync('.trace', { recursive: true });
  fs.writeFileSync('.trace/crop-performance.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
