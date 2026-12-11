/*
 * The app's PDF pipeline, driven from node: the same engine.txt the phone's
 * WebView loads, the same equation crops, the same recognition request, and
 * the app's own TeX converter. Shared by the harnesses so that none of them
 * carries a second copy of any of it.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const pdfjsLib = require(path.join(ROOT, 'node_modules/pdfjs-dist/legacy/build/pdf.js'));
pdfjsLib.GlobalWorkerOptions.workerSrc = path.join(ROOT, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.js');

if (!globalThis.ReadingLayout) {
  vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'assets/pdfjs/engine.txt'), 'utf8'), {
    filename: 'engine.txt',
  });
}
const Layout = globalThis.ReadingLayout;

/**
 * Drawing needs a canvas, which is why @napi-rs/canvas is a devDependency. The
 * `canvas` package pdf.js reaches for in node has a prebuilt binary that paints
 * nothing on this machine — every crop came out solid black, which is an easy
 * thing to mistake for a broken extractor — so pdf.js's own scratch canvases
 * for masks and transparency groups are made on the same backend as the crops.
 */
function createCanvas(width, height) {
  return require(path.join(ROOT, 'node_modules/@napi-rs/canvas')).createCanvas(width, height);
}

const canvasFactory = {
  create(width, height) {
    const canvas = createCanvas(Math.max(1, width), Math.max(1, height));
    return { canvas, context: canvas.getContext('2d') };
  },
  reset(target, width, height) {
    target.canvas.width = Math.max(1, width);
    target.canvas.height = Math.max(1, height);
  },
  destroy(target) {
    target.canvas = null;
    target.context = null;
  },
};

async function openPdf(file) {
  return pdfjsLib.getDocument({
    data: new Uint8Array(fs.readFileSync(file)),
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
    canvasFactory,
  }).promise;
}

async function extract(pdf) {
  const meta = await Layout.readMeta(pdf);
  const pages = await Layout.collectPages(pdfjsLib, pdf);
  return Layout.buildDoc(pages, meta);
}

/** The padding the app asks for round a region (LibraryProvider.paddedRegion). */
function paddedRegion(r, xFactor, yFactor, minY = 0) {
  const dx = r.w * xFactor;
  const dy = Math.max(r.h * yFactor, minY);
  const x = Math.max(0, r.x - dx);
  const y = Math.max(0, r.y - dy);
  return { x, y, w: Math.min(1 - x, r.w + dx * 2), h: Math.min(1 - y, r.h + dy * 2) };
}

async function crop(pdf, region, page, targetPx, quality) {
  const out = await Layout.renderRegion(pdf, {
    page,
    x: region.x,
    y: region.y,
    w: region.w,
    h: region.h,
    targetPx,
    quality,
    trim: 1,
    createCanvas,
  });
  return { base64: out.url.slice(out.url.indexOf(',') + 1), w: out.w, h: out.h };
}

/** The two crops the app sends for a display equation, framed as it frames them. */
async function displayCrops(pdf, block) {
  const tight = await crop(pdf, block.r, block.p, 800, 0.82);
  const context = await crop(pdf, paddedRegion(block.r, 0.01, 1.25, 0.025), block.p, 960, 0.92);
  return { tight, context };
}

function katex() {
  return require(path.join(ROOT, 'node_modules/katex'));
}

function katexError(latex, macros) {
  try {
    katex().renderToString(latex, {
      displayMode: true,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
      macros: { ...(macros || {}) },
    });
    return null;
  } catch (e) {
    return String(e.message || e);
  }
}

/**
 * One recognition request, as the app makes it. Recognition costs seconds per
 * formula, and the interesting work — framing, repair, deciding what to trust —
 * is downstream of it, so replies can be cached by image.
 */
async function recognize({ endpoint, cache, trace, evidence, service }, image, context, pageText, pageTextIsOcr) {
  const key = cache
    ? path.join(
        cache,
        crypto
          .createHash('sha256')
          // A traced reply carries the working and an untraced one does not,
          // so they are not interchangeable entries.
          .update(image + '|' + (context || '') + '|' + (pageText || '') + (trace ? '|trace' : ''))
          .update(JSON.stringify({ evidence, service, pageTextIsOcr }))
          .digest('hex')
          .slice(0, 32) + '.json'
      )
    : null;
  if (key && fs.existsSync(key)) return { result: JSON.parse(fs.readFileSync(key, 'utf8')), cached: true };
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      image: `data:image/jpeg;base64,${image}`,
      contextImage: context ? `data:image/jpeg;base64,${context}` : undefined,
      mimeType: 'image/jpeg',
      pageText: pageText || undefined,
      pageTextIsOcr: pageTextIsOcr || undefined,
      trace: trace ? true : undefined,
      ...evidence,
    }),
    signal: AbortSignal.timeout(240_000),
  });
  if (!response.ok) throw new Error(`${response.status}`);
  const result = await response.json();
  if (key && result.verification?.action !== 'retry') {
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(key, JSON.stringify(result));
  }
  return { result, cached: false };
}

/** Drive the app's actual page/crop retry policy from the diagnostic harness. */
function pageRecognizer(pdf, doc, options) {
  const ts = require('typescript');
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(path.join(ROOT, 'src/math/pageRecognition.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, { exports, require(name) {
    if (name !== './ocr') throw new Error(`Unexpected page recognizer dependency: ${name}`);
    return {
      mathOcrNeedsPage: () => true,
      recognizeEquation: async (image, context, text, isOcr, _force, evidence) =>
        (await recognize({ ...options, evidence }, image, context, text, isOcr)).result,
    };
  } });
  return exports.createEquationRecognizer({
    renderRegion: async (_id, page, rect, px, quality) => (await crop(pdf, rect, page, px, quality)).base64,
    renderPage: async (_id, page, targetPx) => {
      const out = await Layout.renderRegion(pdf, {
        page, x: 0, y: 0, w: 1, h: 1, targetPx, quality: 0.82, trim: 0, createCanvas,
      });
      return out.url.slice(out.url.indexOf(',') + 1);
    },
  }, 'diagnostic', doc);
}

async function health(endpoint) {
  try {
    const res = await fetch(endpoint.replace(/\/v1\/equation$/, '/health'), {
      signal: AbortSignal.timeout(3000),
    });
    return res.ok ? res.json() : null;
  } catch {
    return null;
  }
}

let texModules = null;

/**
 * The app's TeX converter, arXiv client and source matcher, compiled from
 * src/. Built inside node_modules so the compiled files resolve the app's own
 * dependencies (pako) the way the app does.
 */
function tex() {
  if (texModules) return texModules;
  const out = path.join(ROOT, 'node_modules/.cache/reading-tools');
  execFileSync(
    path.join(ROOT, 'node_modules/.bin/tsc'),
    [
      'src/tex/document.ts',
      'src/arxiv/api.ts',
      'src/arxiv/match.ts',
      '--ignoreConfig',
      '--ignoreDeprecations', '6.0',
      '--outDir', out,
      '--rootDir', 'src',
      '--module', 'commonjs',
      '--target', 'es2020',
      '--skipLibCheck',
      '--moduleResolution', 'node',
    ],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  texModules = {
    document: require(path.join(out, 'tex/document.js')),
    api: require(path.join(out, 'arxiv/api.js')),
    match: require(path.join(out, 'arxiv/match.js')),
  };
  return texModules;
}

module.exports = {
  ROOT,
  Layout,
  pdfjsLib,
  openPdf,
  extract,
  paddedRegion,
  crop,
  displayCrops,
  katex,
  katexError,
  recognize,
  pageRecognizer,
  health,
  tex,
};
