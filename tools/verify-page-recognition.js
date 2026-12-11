#!/usr/bin/env node
// Exercise the real TS client with a replayed HTTP endpoint and PDF renderer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const requests = [];
const replies = [];
let pageVerifier = 'test-vision';
function load(file, imports = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, {
    exports, require: name => {
      assert.ok(name in imports, `Unexpected runtime dependency: ${name}`);
      return imports[name];
    },
    process: { env: { EXPO_PUBLIC_MATH_OCR_URL: 'http://test/v1/equation' } },
    AbortController, setTimeout, clearTimeout,
    fetch: async (_url, options) => {
      if (!options?.body) return { ok: true, json: async () => ({ ready: true, pageVerifier }) };
      requests.push(JSON.parse(options.body));
      assert.ok(replies.length, 'Recognition retried beyond its budget');
      return { ok: true, json: async () => replies.shift() };
    },
  }, { filename: file });
  return exports;
}

async function main() {
  const ocr = load('src/math/ocr.ts');
  const { createEquationRecognizer, safeRecrop } = load('src/math/pageRecognition.ts', { './ocr': ocr });
  await ocr.mathOcrReachable();
  const region = { x: 0.1, y: 0.3, w: 0.4, h: 0.1 };
  const fixed = { ...region, h: 0.15 };
  const recrop = { latex: '', confidence: 0, verified: false, retryRect: fixed,
    verification: { action: 'recrop', reason: 'clipped denominator' } };
  const accepted = { latex: 'x=1', confidence: 0.96, verified: true,
    verification: { action: 'accept', checks: { context: 'unknown' } } };
  const doc = { blocks: [
    { p: 1, t: 'p', s: 'Let x be the unit value.' },
    { p: 1, t: 'math', raw: 'x=1', s: '', r: region },
    { p: 1, t: 'p', s: 'This gives the boundary condition.' },
  ] };
  let pageRenders = 0;
  const regionRenders = [];
  const engine = {
    renderPage: async () => { pageRenders++; return 'PAGE'; },
    renderRegion: async (_id, _p, rect) => { regionRenders.push(rect); return 'CROP'; },
  };
  const recognize = createEquationRecognizer(engine, 'document', doc);
  const crop = { page: 1, region, context: region, text: 'x=1', px: 800, contextPx: 960, quality: 0.9 };
  replies.push(recrop, accepted);
  const result = await recognize(crop, 1);
  assert.equal(result.verified, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].pageImage, 'data:image/jpeg;base64,PAGE');
  assert.equal(requests[0].precedingText, 'Let x be the unit value.');
  assert.equal(requests[0].followingText, 'This gives the boundary condition.');
  assert.deepEqual(requests[1].cropRect, fixed);
  assert.equal(requests[1].cropAttempt, 1);
  assert.equal(requests[1].pageText, undefined, 'old glyph region cannot corroborate a recrop');
  assert.equal(requests[1].contextImage, undefined, 'old context must not compete with corrected crop');
  assert.deepEqual(regionRenders[2], fixed);
  assert.equal(result.verification.checks.context, 'unknown');

  replies.push(recrop, recrop);
  assert.equal((await recognize(crop, 1)).verified, false);
  assert.equal(requests.length, 4, 'a second failed crop stops');
  assert.equal(pageRenders, 1, 'same page raster is reused');

  for (const rect of [region, { ...fixed, y: 0.8 }, { ...fixed, x: NaN }, { x: 0, y: 0, w: 1, h: 1 }]) {
    assert.equal(safeRecrop(rect, region), false);
  }
  replies.push({ ...recrop, retryRect: { ...fixed, y: 0.8 } });
  await recognize(crop, 1);
  assert.equal(requests.length, 5, 'unrelated equation must not be rendered');

  replies.push({ ...accepted, verification: { action: 'review' } });
  assert.equal((await recognize(crop, 1)).verified, false, 'review cannot be promoted by a verified flag');

  pageVerifier = null;
  ocr.resetMathOcrReachability();
  await ocr.mathOcrReachable();
  replies.push({ latex: 'x=1', verified: true, confidence: 0.9 });
  assert.equal((await recognize(crop, 1)).verified, true);
  assert.equal(requests.at(-1).pageImage, undefined, 'legacy service does not receive page images');
  assert.equal(pageRenders, 1);

  // The CLI adapter uses the same policy with real PDF rasters.
  const engineTools = require('./lib/engine');
  const pdf = await engineTools.openPdf('tools/fixtures/pipeline.pdf');
  const originalFetch = global.fetch;
  try {
    const extracted = await engineTools.extract(pdf);
    const index = extracted.blocks.findIndex(b => b.t === 'math');
    const block = extracted.blocks[index];
    const retryRect = { ...block.r, h: block.r.h * 1.1 };
    const sent = [];
    global.fetch = async (_url, options) => {
      sent.push(JSON.parse(options.body));
      return { ok: true, json: async () => sent.length === 1 ? { ...recrop, retryRect } : accepted };
    };
    const diagnostic = engineTools.pageRecognizer(pdf, extracted, { endpoint: 'http://test/v1/equation' });
    const answer = await diagnostic({ ...crop, page: block.p, region: block.r,
      context: block.r, text: block.raw }, index);
    assert.equal(answer.verified, true);
    assert.equal(sent.length, 2);
    assert.ok(sent[0].pageImage.length > 1000);
    assert.deepEqual(sent[1].cropRect, retryRect);
    assert.equal(sent[1].pageText, undefined);
    assert.equal(answer.verification.attempts[0].stage, 'recrop');
  } finally {
    global.fetch = originalFetch;
    await pdf.destroy();
  }
  console.log('Page verification client: crop recovery, retry limits, context, caching and legacy compatibility passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
