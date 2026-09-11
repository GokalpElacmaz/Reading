#!/usr/bin/env node
/*
 * The number the PDF half of the maths pipeline is judged on.
 *
 * `verify-tex` measures the papers that arrive with their source. This one
 * measures the rest: a PDF with no LaTeX behind it, where every equation has
 * to be found on the page, cropped, and recognised. It runs the app's real
 * engine — the same detection, the same crops, the same recognition service —
 * so what it prints is what the reader would get.
 *
 *   node tools/verify-math.js paper.pdf [more.pdf] [--limit 20]
 *   node tools/verify-math.js paper.pdf --report out.html  # the whole working, per equation
 *   node tools/verify-math.js paper.pdf --crops out/    # write the images out
 *   node tools/verify-math.js paper.pdf --cache .ocr/   # keep the model's replies
 *   node tools/verify-math.js paper.pdf --full          # whole formulas, untruncated
 *   node tools/verify-math.js paper.pdf --no-ocr        # detection only
 *
 * Detection is free and always reported. Recognition needs the service in
 * server/local_math_ocr.py to be listening (--endpoint, or MATH_OCR_URL);
 * without it the run still says how many equations were found and how they
 * were framed.
 *
 * Drawing needs a canvas, which is why @napi-rs/canvas is a devDependency. The
 * `canvas` package pdf.js reaches for in node has a prebuilt binary that
 * paints nothing on this machine — every crop came out solid black, which is
 * an easy thing to mistake for a broken extractor.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const pdfjsLib = require(path.join(ROOT, 'node_modules/pdfjs-dist/legacy/build/pdf.js'));
pdfjsLib.GlobalWorkerOptions.workerSrc = path.join(ROOT, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.js');
const katex = require(path.join(ROOT, 'node_modules/katex'));
const { renderReport } = require('./math-report');
const { createCanvas } = require(path.join(ROOT, 'node_modules/@napi-rs/canvas'));

/**
 * pdf.js keeps scratch canvases of its own for masks and transparency groups,
 * and in node it reaches for the `canvas` package to make them. That package's
 * prebuilt binary paints nothing on this machine, so it is replaced here with
 * the same backend the crops are drawn on.
 */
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

vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'assets/pdfjs/engine.txt'), 'utf8'), {
  filename: 'engine.txt',
});
const Layout = globalThis.ReadingLayout;

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const has = (name) => args.includes(name);

const LIMIT = Number(flag('--limit', 24));
const CROPS = flag('--crops', null);
// The counts say how many equations reached the reader. This says why the rest
// did not: it asks the service for its working as well as its answer, and lays
// the two out against the picture that was recognised.
const REPORT = flag('--report', null);
// Recognition costs seconds per formula, and the interesting work — framing,
// repair, deciding what to trust — is all downstream of it. Cache by image so
// a second run over the same paper exercises that half in milliseconds.
const CACHE = flag('--cache', null);
const FULL = has('--full');
const ENDPOINT = flag('--endpoint', process.env.MATH_OCR_URL || 'http://127.0.0.1:8000/v1/equation');
const DO_OCR = !has('--no-ocr');
const VALUED = ['--limit', '--crops', '--cache', '--endpoint', '--report'];
const files = args.filter(
  (a, i) => !a.startsWith('--') && !(i > 0 && VALUED.includes(args[i - 1]))
);

/** The same padding the app asks for round a display equation. */
function paddedRegion(r, xFactor, yFactor, minY = 0) {
  const dx = r.w * xFactor;
  const dy = Math.max(r.h * yFactor, minY);
  const x = Math.max(0, r.x - dx);
  const y = Math.max(0, r.y - dy);
  return { x, y, w: Math.min(1 - x, r.w + dx * 2), h: Math.min(1 - y, r.h + dy * 2) };
}

function katexError(latex) {
  try {
    katex.renderToString(latex, { displayMode: true, throwOnError: true, strict: 'ignore', trust: false });
    return null;
  } catch (e) {
    return String(e.message || e);
  }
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
    createCanvas: (w, h) => createCanvas(w, h),
  });
  return { base64: out.url.slice(out.url.indexOf(',') + 1), w: out.w, h: out.h };
}

async function recognize(image, context, pageText, pageTextIsOcr) {
  const key = CACHE
    ? path.join(
        CACHE,
        crypto
          .createHash('sha256')
          // A traced reply carries the working and an untraced one does not,
          // so they are not interchangeable entries.
          .update(image + '|' + (context || '') + '|' + (pageText || '') + (REPORT ? '|trace' : ''))
          .digest('hex')
          .slice(0, 32) + '.json'
      )
    : null;
  if (key && fs.existsSync(key)) return JSON.parse(fs.readFileSync(key, 'utf8'));
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      image: `data:image/jpeg;base64,${image}`,
      contextImage: context ? `data:image/jpeg;base64,${context}` : undefined,
      mimeType: 'image/jpeg',
      pageText: pageText || undefined,
      pageTextIsOcr: pageTextIsOcr || undefined,
      trace: REPORT ? true : undefined,
    }),
  });
  if (!response.ok) throw new Error(`${response.status}`);
  const value = await response.json();
  if (key) {
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(key, JSON.stringify(value));
  }
  return value;
}

async function reachable() {
  try {
    const res = await fetch(ENDPOINT.replace(/\/v1\/equation$/, '/health'), {
      signal: AbortSignal.timeout(3000),
    });
    return res.ok ? res.json() : null;
  } catch {
    return null;
  }
}

function shorten(s, n) {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

async function run(file, health) {
  const data = new Uint8Array(fs.readFileSync(file));
  const pdf = await pdfjsLib.getDocument({
    data,
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
    canvasFactory,
  }).promise;
  const meta = await Layout.readMeta(pdf);
  const pages = await Layout.collectPages(pdfjsLib, pdf);
  const doc = Layout.buildDoc(pages, meta);

  const equations = [];
  doc.blocks.forEach((block, index) => {
    if (block.t === 'math' && block.r) equations.push({ index, block });
  });

  console.log('\n' + '='.repeat(78));
  console.log(path.basename(file));
  console.log('='.repeat(78));
  console.log(`pages          ${doc.pageCount}`);
  console.log(`blocks         ${doc.blocks.length}`);
  console.log(`display maths  ${equations.length} detected  (${(equations.length / doc.pageCount).toFixed(1)} per page)`);
  if (doc.scanned) console.log('scanned        yes — opens in original-page view');
  if (doc.ocrText) {
    console.log("text layer     somebody else's OCR — no maths fonts anywhere.");
    console.log('               Equations are found by their typography, and a reading');
    console.log('               cannot be checked against these characters.');
  }

  if (!equations.length) {
    console.log('\nNo display equation was detected. Nothing to recognise: every formula on');
    console.log('these pages is currently reaching the reader as extracted glyphs.');
    pdf.destroy();
    return { detected: 0, sent: 0, accepted: 0, valid: 0, pages: doc.pageCount };
  }

  // Spread the sample over the whole document. Taking the first N would judge
  // the pipeline on a paper's opening definitions, which are its simplest
  // equations and sit on the page whose layout is least like the rest.
  const step = Math.max(1, equations.length / Math.min(LIMIT, equations.length));
  const sample = [];
  for (let at = 0; at < equations.length && sample.length < LIMIT; at += step) {
    sample.push(equations[Math.floor(at)]);
  }
  if (CROPS) fs.mkdirSync(CROPS, { recursive: true });

  let sent = 0;
  let accepted = 0;
  let valid = 0;
  const rows = [];
  const traced = [];

  for (const { index, block } of sample) {
    const tight = await crop(pdf, block.r, block.p, 800, 0.82);
    const context = await crop(pdf, paddedRegion(block.r, 0.01, 1.25, 0.025), block.p, 960, 0.92);
    if (CROPS) {
      const stem = path.join(CROPS, `${path.basename(file, '.pdf').replace(/\W+/g, '-')}-b${index}`);
      fs.writeFileSync(`${stem}.jpg`, Buffer.from(tight.base64, 'base64'));
      fs.writeFileSync(`${stem}-context.jpg`, Buffer.from(context.base64, 'base64'));
    }

    const row = {
      index,
      page: block.p,
      px: `${tight.w}x${tight.h}`,
      raw: block.raw || '',
      latex: '',
      draft: '',
      verified: false,
      confidence: 0,
      valid: false,
      error: null,
    };

    if (DO_OCR && health) {
      try {
        const result = await recognize(tight.base64, context.base64, block.raw, doc.ocrText);
        sent++;
        row.latex = result.latex || '';
        row.draft = result.draft || '';
        row.verified = result.verified === true && (result.confidence ?? 0) >= 0.86;
        row.confidence = result.confidence ?? 0;
        row.agreement = result.agreement ?? 0;
        row.visual = result.visual ?? null;
        row.error = row.latex ? katexError(row.latex) : 'empty';
        row.valid = !row.error;
        if (row.verified) accepted++;
        if (row.valid) valid++;
        row.result = result;
      } catch (e) {
        row.latex = `(request failed: ${e.message})`;
        row.failed = `the service could not be reached: ${e.message}`;
      }
    }
    if (REPORT) {
      traced.push({
        index,
        page: block.p,
        px: row.px,
        contextPx: `${context.w}x${context.h}`,
        tight: tight.base64,
        context: context.base64,
        raw: block.raw || '',
        result: row.result ?? null,
        katexError: row.error,
        failed: row.failed ?? null,
      });
    }
    rows.push(row);
    process.stderr.write(`\r  recognising ${rows.length}/${sample.length}…    `);
  }
  process.stderr.write('\r' + ' '.repeat(40) + '\r');

  console.log(`\n--- ${sample.length} equations ---`);
  for (const row of rows) {
    const mark = row.verified ? '✓' : row.valid ? '~' : '✗';
    console.log(`\n${mark} block ${row.index}  p${row.page}  ${row.px}px  conf ${row.confidence.toFixed(2)}  agree ${(row.agreement ?? 0).toFixed(2)}${row.valid ? '' : row.latex ? '  KATEX-REJECTS' : ''}`);
    if (row.visual) {
      console.log(
        `   visual    score ${(row.visual.score ?? 0).toFixed(2)}  original ${(row.visual.original_coverage ?? 0).toFixed(2)}  rendered ${(row.visual.render_coverage ?? 0).toFixed(2)}  width Δ ${(row.visual.width_error ?? 1).toFixed(2)}${row.visual.accepted ? '  PASS' : '  REJECT'}`
      );
    }
    const width = FULL ? 4000 : 96;
    console.log(`   page says  ${shorten(row.raw, width)}`);
    if (row.draft) console.log(`   draft      ${shorten(row.draft, width)}`);
    if (row.latex && row.latex !== row.draft) console.log(`   final      ${shorten(row.latex, width)}`);
    if (row.error) console.log(`   katex      ${shorten(row.error, width)}`);
  }

  if (DO_OCR && health) {
    console.log('\n' + '-'.repeat(78));
    console.log(`recognised     ${sent}/${sample.length}`);
    console.log(`KaTeX accepts  ${valid}/${sample.length}  (${((valid / sample.length) * 100).toFixed(0)}%)`);
    console.log(`reaches reader ${accepted}/${sample.length}  (${((accepted / sample.length) * 100).toFixed(0)}%)  — verified and above 0.86`);
  }

  pdf.destroy();
  return {
    detected: equations.length,
    sent,
    accepted,
    valid,
    sampled: sample.length,
    pages: doc.pageCount,
    report: REPORT
      ? {
          file: path.basename(file),
          pageCount: doc.pageCount,
          blocks: doc.blocks.length,
          detected: equations.length,
          sampled: sample.length,
          scanned: !!doc.scanned,
          ocrText: !!doc.ocrText,
          equations: traced,
        }
      : null,
  };
}

(async () => {
  if (!files.length) {
    console.log(
      'usage: node tools/verify-math.js paper.pdf [--limit 24] [--crops dir]\n' +
        '                                 [--report out.html] [--cache dir] [--full]\n' +
        '                                 [--no-ocr] [--endpoint url]'
    );
    process.exit(1);
  }
  const health = DO_OCR ? await reachable() : null;
  if (DO_OCR) {
    if (!health) {
      console.log(`\n! no recognition service at ${ENDPOINT} — reporting detection only.`);
    } else {
      console.log(
        `\nservice  ocr=${health.ocr}  verifier=${health.verifier ?? 'NONE'}  visual=${health.visualVerification ?? 'NONE'}`
      );
    }
  }

  const totals = { detected: 0, sampled: 0, accepted: 0, valid: 0, pages: 0 };
  const documents = [];
  for (const file of files) {
    try {
      const r = await run(file, health);
      totals.detected += r.detected;
      totals.sampled += r.sampled || 0;
      totals.accepted += r.accepted;
      totals.valid += r.valid;
      totals.pages += r.pages;
      if (r.report) documents.push(r.report);
    } catch (e) {
      console.log(`\n${path.basename(file)}: failed — ${e.message}`);
    }
  }

  if (REPORT && documents.length) {
    fs.mkdirSync(path.dirname(path.resolve(REPORT)), { recursive: true });
    fs.writeFileSync(REPORT, renderReport({ service: health, documents }));
    console.log(`\nworking written to ${REPORT}`);
  }

  if (files.length > 1) {
    console.log('\n' + '='.repeat(78));
    console.log(`all documents: ${totals.detected} equations detected over ${totals.pages} pages`);
    if (totals.sampled) {
      console.log(
        `sampled ${totals.sampled}: KaTeX accepts ${totals.valid} (${((totals.valid / totals.sampled) * 100).toFixed(0)}%), ` +
          `reaches reader ${totals.accepted} (${((totals.accepted / totals.sampled) * 100).toFixed(0)}%)`
      );
    }
  }
})();
