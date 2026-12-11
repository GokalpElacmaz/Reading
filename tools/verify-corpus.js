#!/usr/bin/env node
/**
 * Universal PDF Readability & Equation Verification Harness
 *
 * Runs the app's exact extraction and rendering engine (`assets/pdfjs/engine.txt`)
 * across an arbitrary corpus of real-world PDFs (arXiv, journals, books, lecture
 * notes, scans, essays) and scores every document on objective readability and
 * equation-crop quality — without requiring LaTeX ground truth.
 *
 * Usage:
 *   node tools/verify-corpus.js <pdf-or-dir> [more...]
 *     [--json .trace/corpus-baseline.json]
 *     [--compare .trace/corpus-baseline.json]
 *     [--crops 8]                  # check up to N equation crops per PDF (default 8)
 *     [--sheet .trace/eq-sheet.png] # write a visual contact sheet of worst/sampled crops
 *     [--detail]                   # print per-document diagnostics & examples
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createCanvas } = require('@napi-rs/canvas');

const engine = require('./lib/engine');

// Load the real bundled KaTeX to validate every emitted inline `run.latex`.
let katex = null;
try {
  const katexSrc = fs.readFileSync(path.join(__dirname, '..', 'assets', 'katex', 'katex.min.txt'), 'utf8');
  const box = { module: { exports: {} }, exports: {} };
  vm.runInNewContext(katexSrc, box);
  katex = box.module.exports && box.module.exports.renderToString ? box.module.exports : box.katex;
} catch {}

const args = process.argv.slice(2);
const VALUED = ['--json', '--compare', '--crops', '--sheet', '--limit'];
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const has = (name) => args.includes(name);

const JSON_OUT = flag('--json', null);
const COMPARE = flag('--compare', null);
const MAX_CROPS = Number(flag('--crops', 8));
const SHEET_OUT = flag('--sheet', null);
const LIMIT = Number(flag('--limit', 0));
const DETAIL = has('--detail');
const INPUTS = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && VALUED.includes(args[i - 1])));

function collectPdfs(inputs) {
  const out = [];
  for (const input of inputs) {
    if (!fs.existsSync(input)) continue;
    const st = fs.statSync(input);
    if (st.isFile() && /\.pdf$/i.test(input)) out.push(path.resolve(input));
    else if (st.isDirectory()) {
      (function walk(dir) {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.name.startsWith('.')) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full);
          else if (/\.pdf$/i.test(e.name)) out.push(path.resolve(full));
        }
      })(path.resolve(input));
    }
  }
  out.sort();
  return LIMIT > 0 ? out.slice(0, LIMIT) : out;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'can', 'will', 'which', 'where', 'when',
  'into', 'also', 'between', 'under', 'over', 'such', 'these', 'those', 'their',
  'there', 'here', 'then', 'than', 'each', 'both', 'some', 'more', 'most',
  'only', 'very', 'since', 'because', 'while', 'however', 'therefore', 'thus',
  'equation', 'section', 'figure', 'table', 'theorem', 'lemma', 'proof',
]);

const BAD_TITLE_RE = /^(?:physical review|phys\.?\s*rev\.?|journal of|proceedings of|annals of|communications in|nature\b|science\b|arxiv:|doi:|http|www\.|downloaded from|accepted|published|received|vol\.?\s*\d|volume\s+\d|\d+\s*$)/i;

const RUNNING_FURNITURE_RE = /(?:downloaded from|all rights reserved|copyright\s*©|©\s*\d{4}|^page\s+\d+\b|^\d+\s+of\s+\d+$|^phys\.?\s*rev\.?\s*[a-z]?\s+\d|^prl\s+\d|^proc\.?\s*r\.?\s*soc\.?)/i;

const ACCENT_LEAK_RE = /[¨´ˆ˜¸˚ˇ¯˘˙˝]\s?[A-Za-zıȷ]|[A-Za-z][¨´ˆ˜¸˚ˇ¯˘˙˝](?![A-Za-zıȷ])/;
const HYPHEN_LEAK_RE = /[a-z]{3,}-\s+(?!(?:and|or|to|nor|but|vs|versus|through|thru)\b)[a-z]{3,}/g;
const GARBAGE_CHAR_RE = /[\ufffd\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;
const EQ_NUM_ONLY_RE = /^\s*(?:\(\s*\d+(?:\.\d+)?[a-z]?\s*\)|\[\s*\d+(?:\.\d+)?\s*\])\s*$/;

function wordTokens(s) {
  return (s.toLowerCase().match(/[a-z]{2,}/g) || []);
}

function stopwordCount(s) {
  let n = 0;
  for (const w of wordTokens(s)) if (STOPWORDS.has(w)) n++;
  return n;
}

function rectIou(a, b) {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Inspect an untrimmed equation crop to detect:
 *  - blank/empty crops
 *  - edge clipping (ink hitting the top/bottom/left/right boundary of block.r)
 *  - excessive height (likely swallowed surrounding prose)
 */
async function auditEquationCrop(pdf, block) {
  // Run the real trimmed + tinted + contour-masked render path used by the app
  const tinted = await engine.Layout.renderRegion(pdf, {
    page: block.p,
    x: block.r.x,
    y: block.r.y,
    w: block.r.w,
    h: block.r.h,
    targetPx: 1200,
    quality: 1,
    trim: 1,
    padRatio: 0.08,
    format: 'png',
    tint: { bg: '#FBF9F5', fg: '#1A1714' },
    seed: block.seed || null,
    forbid: block.forbid || null,
    createCanvas,
  });

  const { loadImage } = require('@napi-rs/canvas');
  const img = await loadImage(Buffer.from(tinted.url.slice(tinted.url.indexOf(',') + 1), 'base64'));
  const w = img.width;
  const h = img.height;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, w, h).data;

  // Background is guaranteed #FBF9F5 (lum ~249); real ink pixels are markedly darker.
  const isInk = (x, y) => {
    const o = (y * w + x) * 4;
    const lum = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
    return lum < 225;
  };

  let inkPixels = 0;
  let topHit = 0, botHit = 0, leftHit = 0, rightHit = 0;
  // On a properly un-clipped equation crop with padRatio=0.08, the outer 1-2px
  // border should be clean paper (#FBF9F5). Ink touching the outer border means
  // the equation hit the canvas limit and got clipped.
  const band = 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!isInk(x, y)) continue;
      inkPixels++;
      if (y < band) topHit++;
      if (y >= h - band) botHit++;
      if (x < band) leftHit++;
      if (x >= w - band) rightHit++;
    }
  }

  const ptW = tinted.w / Math.max(0.1, tinted.scale);
  const ptH = tinted.h / Math.max(0.1, tinted.scale);
  const inkRatio = inkPixels / Math.max(1, w * h);
  const blank = inkPixels < 20 || tinted.w < 12 || tinted.h < 10;
  const clippedTop = topHit >= Math.max(4, Math.round(w * 0.008));
  const clippedBottom = botHit >= Math.max(4, Math.round(w * 0.008));
  const clippedLeft = leftHit >= Math.max(4, Math.round(h * 0.04));
  const clippedRight = rightHit >= Math.max(4, Math.round(h * 0.04));
  const clipped = clippedTop || clippedBottom || clippedLeft || clippedRight;

  return {
    page: block.p,
    raw: (block.raw || '').slice(0, 80),
    rows: block.rows || 1,
    w: tinted.w,
    h: tinted.h,
    ptW: Number(ptW.toFixed(1)),
    ptH: Number(ptH.toFixed(1)),
    inkRatio: Number(inkRatio.toFixed(4)),
    blank,
    clipped,
    clipEdges: [
      clippedTop && 'T',
      clippedBottom && 'B',
      clippedLeft && 'L',
      clippedRight && 'R',
    ].filter(Boolean).join(''),
    tintedDataUrl: tinted.url,
  };
}

async function auditPdf(file) {
  const t0 = Date.now();
  const pdf = await engine.openPdf(file);
  try {
    const meta = await engine.Layout.readMeta(pdf);
    const pages = await engine.Layout.collectPages(engine.pdfjsLib, pdf);
    const doc = engine.Layout.buildDoc(pages, meta);
    const ms = Date.now() - t0;

    const blocks = doc.blocks;
    const body = doc.referencesAt >= 0 ? blocks.slice(0, doc.referencesAt) : blocks;
    const prose = body.filter((b) => b.t === 'p');
    const heads = body.filter((b) => /^h[123]$/.test(b.t));
    const maths = body.filter((b) => b.t === 'math');
    const figs = body.filter((b) => b.t === 'figure');

    // 1. Title checks
    const title = doc.title || '';
    const badTitle = !title || title.length < 4 || BAD_TITLE_RE.test(title) || title.length > 260;

    // 2. Prose & paragraph assembly checks
    const lens = prose.map((b) => b.s.length).sort((a, b) => a - b);
    const medianProse = lens.length ? lens[Math.floor((lens.length - 1) * 0.5)] : 0;
    const p75Prose = lens.length ? lens[Math.floor((lens.length - 1) * 0.75)] : 0;
    const microProse = prose.filter((b) => b.s.length < 45).length;

    let brokenContinuations = 0;
    let eqNumOrphans = 0;
    let eqFragOrphans = 0;
    let furnitureLeaks = 0;
    let pageNumLeaks = 0;
    let accentLeaks = 0;
    let hyphenLeaks = 0;
    let garbageChars = 0;
    let weldedLines = 0;
    let suspiciousProseMath = 0;
    let richInlineRuns = 0;
    let katexErrors = 0;
    const sampleIssues = [];

    for (let i = 0; i < body.length; i++) {
      const b = body[i];
      const s = (b.s || '').trim();
      if (!s) continue;

      if (b.runs && katex) {
        for (const run of b.runs) {
          const texStr = run.t === 'math' ? (run.latex || run.tex) : null;
          if (texStr) {
            richInlineRuns++;
            try {
              katex.renderToString(texStr, { displayMode: false, throwOnError: true, strict: 'ignore' });
            } catch (err) {
              katexErrors++;
              if (sampleIssues.length < 12) {
                sampleIssues.push(`katexErr p${b.p}: ${texStr.slice(0, 50)} (${String(err.message).slice(0, 40)})`);
              }
            }
          }
        }
      }

      if ((b.t === 'p' || /^h[123]$/.test(b.t)) && /^\s*[-–—|]?\s*\d{1,4}\s*[-–—|]?\s*$/.test(s)) {
        pageNumLeaks++;
        if (sampleIssues.length < 12) sampleIssues.push(`pageNum p${b.p} [${b.t}]: "${s}"`);
      }

      if (RUNNING_FURNITURE_RE.test(s) && s.length < 140) {
        furnitureLeaks++;
        if (sampleIssues.length < 12) sampleIssues.push(`furniture p${b.p} [${b.t}]: ${s.slice(0, 80)}`);
      }
      if (ACCENT_LEAK_RE.test(s)) accentLeaks++;
      const hy = s.match(HYPHEN_LEAK_RE);
      if (hy) hyphenLeaks += hy.length;
      const gc = s.match(GARBAGE_CHAR_RE);
      if (gc) garbageChars += gc.length;

      if (b.t === 'p') {
        // Standalone equation number orphaned as a paragraph
        if (EQ_NUM_ONLY_RE.test(s)) {
          eqNumOrphans++;
          if (sampleIssues.length < 12) sampleIssues.push(`eqNumOrphan p${b.p}: ${s}`);
        }
        // Tiny fragment right next to a math block
        const prev = body[i - 1];
        const next = body[i + 1];
        if (s.length <= 18 && !/[.!?]$/.test(s) && (prev?.t === 'math' || next?.t === 'math') && stopwordCount(s) === 0) {
          eqFragOrphans++;
          if (sampleIssues.length < 12) sampleIssues.push(`eqFragOrphan p${b.p}: "${s}"`);
        }
        // Broken mid-sentence paragraph continuation
        if (next && next.t === 'p' && s.length >= 40) {
          const endsOpen = /[a-z,;(\-–—]$/.test(s) && !/(?:et al\.|e\.g\.|i\.e\.|eq\.|fig\.|sec\.|ref\.)$/i.test(s);
          const startsLower = /^[a-z]/.test((next.s || '').trim());
          if (endsOpen && startsLower) {
            brokenContinuations++;
            if (sampleIssues.length < 12) {
              sampleIssues.push(`brokenBreak p${b.p}->p${next.p}: "...${s.slice(-30)}" | "${next.s.slice(0, 35)}..."`);
            }
          }
        }
        // Welded column heuristic: large multi-space gap inside prose or sudden title-case mid-word weld
        if (/\s{5,}/.test(s) && s.length > 60) weldedLines++;
        // Missed display equation leaked as plain prose (short, relation + equation number at end, almost no stopwords)
        if (s.length < 120 && /[=≈≃≡≤≥→←∫∑∏]/.test(s) && /\(\d+(?:\.\d+)?[a-z]?\)\s*$/.test(s) && stopwordCount(s) <= 1) {
          suspiciousProseMath++;
          if (sampleIssues.length < 12) sampleIssues.push(`missedEq p${b.p}: ${s.slice(0, 80)}`);
        }
      }
    }

    // 3. Heading quality
    const badHeads = heads.filter(
      (h) =>
        h.s.length > 140 ||
        RUNNING_FURNITURE_RE.test(h.s) ||
        /^\s*\d+\s*$/.test(h.s) ||
        /^fig(?:ure)?\.?\s*\d/i.test(h.s)
    );
    for (const h of badHeads.slice(0, 3)) {
      sampleIssues.push(`badHead p${h.p}: ${h.s.slice(0, 80)}`);
    }

    // 4. Math block quality (overlapping, false-positive prose math, crop audit)
    let overlappingMath = 0;
    let proseInMath = 0;
    for (let i = 0; i < maths.length; i++) {
      const m = maths[i];
      if (stopwordCount(m.raw || '') >= 5 && (m.raw || '').length > 50) {
        proseInMath++;
        if (sampleIssues.length < 12) sampleIssues.push(`proseInMath p${m.p}: ${(m.raw || '').slice(0, 80)}`);
      }
      for (let j = i + 1; j < maths.length; j++) {
        if (maths[j].p !== m.p) continue;
        if (m.r && maths[j].r && rectIou(m.r, maths[j].r) > 0.25) {
          overlappingMath++;
          if (sampleIssues.length < 12) sampleIssues.push(`overlapMath p${m.p}: IoU=${rectIou(m.r, maths[j].r).toFixed(2)}`);
        }
      }
    }

    // 5. Stray tiny figures
    const tinyFigs = figs.filter((f) => f.r && (f.r.h < 0.025 || f.r.w < 0.04));

    // 6. OCR gibberish rate (for scanned PDFs with bad embedded OCR)
    let nonWordRatio = 0;
    if (prose.length) {
      const allTokens = prose.map((b) => b.s).join(' ').split(/\s+/).filter(Boolean);
      const weird = allTokens.filter((t) => {
        if (t.length <= 2) return false;
        const letters = (t.match(/[A-Za-z]/g) || []).length;
        const digits = (t.match(/[0-9]/g) || []).length;
        if (digits > 0 && letters === 0) return false;
        // Token has weird mixed symbols/digits inside word
        return letters / t.length < 0.55 && !/^[\(\[\{]?[A-Za-z0-9.,;:'"?!\-–—+=/()\[\]]+[\)\]\}]?$/.test(t);
      }).length;
      nonWordRatio = allTokens.length ? weird / allTokens.length : 0;
    }

    // 7. Real crop audit on evenly sampled equations
    const cropResults = [];
    if (!doc.scanned && maths.length && MAX_CROPS > 0) {
      const step = Math.max(1, Math.floor(maths.length / MAX_CROPS));
      const picked = [];
      for (let i = 0; i < maths.length && picked.length < MAX_CROPS; i += step) {
        if (maths[i].r) picked.push(maths[i]);
      }
      for (const m of picked) {
        try {
          cropResults.push(await auditEquationCrop(pdf, m));
        } catch (e) {
          // @napi-rs/canvas lacks Path2D support for legacy pdf.js Type3 outline fonts;
          // skip those Node-only font errors instead of counting false BLANK crops.
          if (/Value is none of these types|drawOutline/i.test(String(e?.message ?? ''))) continue;
          cropResults.push({ page: m.p, raw: m.raw || '', blank: true, clipped: false, error: e.message });
        }
      }
    }

    const blankCrops = cropResults.filter((c) => c.blank).length;
    const clippedCrops = cropResults.filter((c) => c.clipped).length;
    const tallCrops = cropResults.filter((c) => c.ptH > 140 && c.rows <= 2).length;
    for (const c of cropResults.filter((x) => x.clipped || x.blank).slice(0, 3)) {
      sampleIssues.push(`crop ${c.blank ? 'BLANK' : 'CLIP(' + c.clipEdges + ')'} p${c.page} (${c.ptW}x${c.ptH}pt): ${c.raw.slice(0, 55)}`);
    }

    // Compute composite 0..100 readability score
    let score = 100;
    if (!doc.scanned) {
      if (badTitle) score -= 8;
      if (prose.length && p75Prose < 140) score -= 18;
      if (prose.length && microProse / prose.length > 0.35) score -= 10;
      score -= Math.min(18, brokenContinuations * 1.5);
      score -= Math.min(12, eqNumOrphans * 2.5);
      score -= Math.min(10, eqFragOrphans * 1.5);
      score -= Math.min(12, furnitureLeaks * 2);
      score -= Math.min(8, badHeads.length * 2.5);
      score -= Math.min(12, overlappingMath * 3);
      score -= Math.min(10, proseInMath * 2.5);
      score -= Math.min(10, suspiciousProseMath * 2);
      score -= Math.min(12, blankCrops * 6);
      score -= Math.min(14, clippedCrops * 3);
      score -= Math.min(6, tallCrops * 2);
      score -= Math.min(6, tinyFigs.length * 1.5);
      if (accentLeaks > 3) score -= Math.min(6, accentLeaks * 0.5);
      if (garbageChars > 5) score -= Math.min(8, garbageChars * 0.3);
      if (nonWordRatio > 0.12) score -= 12;
    }
    score = Math.max(0, Math.round(score));

    return {
      file: path.basename(file),
      relPath: path.relative(process.cwd(), file),
      pages: doc.pageCount,
      ms,
      scanned: !!doc.scanned,
      ocrText: !!doc.ocrText,
      arxivId: doc.arxivId || null,
      twoColumn: (doc.diagnostics?.twoColumnPages?.length || 0) > 0,
      title: doc.title,
      badTitle,
      counts: {
        blocks: blocks.length,
        prose: prose.length,
        heads: heads.length,
        math: maths.length,
        figures: figs.length,
        refsAt: doc.referencesAt,
      },
      prose: {
        median: medianProse,
        p75: p75Prose,
        micro: microProse,
        brokenContinuations,
        weldedLines,
        accentLeaks,
        hyphenLeaks,
        garbageChars,
        nonWordRatio: Number(nonWordRatio.toFixed(3)),
      },
      structure: {
        badHeads: badHeads.length,
        furnitureLeaks,
        pageNumLeaks,
        tinyFigs: tinyFigs.length,
      },
      inline: {
        richInlineRuns,
        katexErrors,
      },
      equations: {
        total: maths.length,
        eqNumOrphans,
        eqFragOrphans,
        overlappingMath,
        proseInMath,
        suspiciousProseMath,
        cropsChecked: cropResults.length,
        blankCrops,
        clippedCrops,
        tallCrops,
      },
      score,
      sampleIssues,
      cropVisuals: cropResults.map((c) => ({
        file: path.basename(file),
        page: c.page,
        ptW: c.ptW,
        ptH: c.ptH,
        clipped: c.clipped,
        clipEdges: c.clipEdges,
        blank: c.blank,
        dataUrl: c.tintedDataUrl,
      })),
    };
  } finally {
    await pdf.destroy();
  }
}

async function writeContactSheet(visuals, outPath) {
  if (!visuals.length) return;
  const { loadImage } = require('@napi-rs/canvas');
  // Prioritize clipped/blank crops first, then evenly sampled healthy crops
  const sorted = [
    ...visuals.filter((v) => v.blank || v.clipped),
    ...visuals.filter((v) => !v.blank && !v.clipped),
  ].slice(0, 24);

  const cellW = 540;
  const cellH = 128;
  const cols = 2;
  const rows = Math.ceil(sorted.length / cols);
  const canvas = createCanvas(cols * cellW, rows * cellH);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#EFE9DD';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = col * cellW;
    const y = row * cellH;

    ctx.fillStyle = '#FBF9F5';
    ctx.fillRect(x + 6, y + 6, cellW - 12, cellH - 12);
    ctx.strokeStyle = item.blank ? '#C0392B' : item.clipped ? '#D35400' : '#D7CFC1';
    ctx.lineWidth = item.blank || item.clipped ? 2 : 1;
    ctx.strokeRect(x + 6, y + 6, cellW - 12, cellH - 12);

    ctx.fillStyle = item.blank || item.clipped ? '#A85F32' : '#7C756A';
    ctx.font = '12px sans-serif';
    const tag = item.blank ? 'BLANK' : item.clipped ? `CLIP(${item.clipEdges})` : 'OK';
    ctx.fillText(`${item.file.slice(0, 32)} · p.${item.page} · ${item.ptW}x${item.ptH}pt · ${tag}`, x + 14, y + 23);

    if (item.dataUrl) {
      try {
        const img = await loadImage(Buffer.from(item.dataUrl.slice(item.dataUrl.indexOf(',') + 1), 'base64'));
        const maxW = cellW - 28;
        const maxH = cellH - 42;
        const scale = Math.min(maxW / Math.max(1, img.width), maxH / Math.max(1, img.height), 1);
        const dw = Math.round(img.width * scale);
        const dh = Math.round(img.height * scale);
        ctx.drawImage(img, x + 14 + Math.floor((maxW - dw) / 2), y + 30 + Math.floor((maxH - dh) / 2), dw, dh);
      } catch {}
    }
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, canvas.toBuffer('image/png'));
  console.log(`\nWrote visual equation contact sheet: ${outPath} (${sorted.length} crops)`);
}

function aggregate(results) {
  const sum = (fn) => results.reduce((a, r) => a + fn(r), 0);
  const reflowable = results.filter((r) => !r.scanned);
  const avgScore = results.length ? Number((sum((r) => r.score) / results.length).toFixed(1)) : 0;
  return {
    pdfs: results.length,
    scanned: results.filter((r) => r.scanned).length,
    reflowable: reflowable.length,
    avgScore,
    badTitle: sum((r) => (r.scanned ? 0 : r.badTitle ? 1 : 0)),
    brokenContinuations: sum((r) => r.prose.brokenContinuations),
    furnitureLeaks: sum((r) => r.structure.furnitureLeaks),
    pageNumLeaks: sum((r) => r.structure.pageNumLeaks || 0),
    badHeads: sum((r) => r.structure.badHeads),
    tinyFigs: sum((r) => r.structure.tinyFigs),
    accentLeaks: sum((r) => r.prose.accentLeaks),
    hyphenLeaks: sum((r) => r.prose.hyphenLeaks),
    richInlineRuns: sum((r) => r.inline?.richInlineRuns || 0),
    katexErrors: sum((r) => r.inline?.katexErrors || 0),
    eqTotal: sum((r) => r.equations.total),
    eqNumOrphans: sum((r) => r.equations.eqNumOrphans),
    eqFragOrphans: sum((r) => r.equations.eqFragOrphans),
    overlappingMath: sum((r) => r.equations.overlappingMath),
    proseInMath: sum((r) => r.equations.proseInMath),
    suspiciousProseMath: sum((r) => r.equations.suspiciousProseMath),
    cropsChecked: sum((r) => r.equations.cropsChecked),
    blankCrops: sum((r) => r.equations.blankCrops),
    clippedCrops: sum((r) => r.equations.clippedCrops),
    tallCrops: sum((r) => r.equations.tallCrops),
  };
}

(async () => {
  const files = collectPdfs(INPUTS);
  if (!files.length) {
    console.error('usage: node tools/verify-corpus.js <pdf-or-dir> [more...] [--json out.json] [--compare base.json] [--sheet sheet.png] [--detail]');
    process.exit(1);
  }

  const results = [];
  const allVisuals = [];
  const failures = [];

  for (const file of files) {
    try {
      const r = await auditPdf(file);
      allVisuals.push(...r.cropVisuals);
      delete r.cropVisuals;
      results.push(r);
    } catch (e) {
      failures.push({ file: path.basename(file), error: String(e?.message ?? e) });
    }
  }

  // Print concise per-PDF table
  console.log('\nPDF'.padEnd(40) + ' Pg  Mode  Score  Eqs  Clip  Orph  Brk  Furn  Head  Title');
  console.log('-'.repeat(108));
  for (const r of results) {
    const name = r.file.length > 38 ? r.file.slice(0, 35) + '...' : r.file;
    const mode = r.scanned ? 'SCAN' : r.ocrText ? 'OCR ' : r.twoColumn ? '2COL' : '1COL';
    const orph = r.equations.eqNumOrphans + r.equations.eqFragOrphans;
    const titleFlag = r.scanned ? '-' : r.badTitle ? 'BAD' : 'ok ';
    console.log(
      name.padEnd(40) +
      String(r.pages).padStart(3) + '  ' +
      mode + '  ' +
      String(r.score).padStart(5) + '  ' +
      String(r.equations.total).padStart(3) + '  ' +
      String(r.equations.clippedCrops).padStart(4) + '  ' +
      String(orph).padStart(4) + '  ' +
      String(r.prose.brokenContinuations).padStart(3) + '  ' +
      String(r.structure.furnitureLeaks).padStart(4) + '  ' +
      String(r.structure.badHeads).padStart(4) + '  ' +
      titleFlag + '  ' + (r.title || '').slice(0, 28)
    );
    if (DETAIL && r.sampleIssues.length) {
      for (const issue of r.sampleIssues) console.log('    · ' + issue);
    }
  }

  if (failures.length) {
    console.log('\nCRASHED / UNOPENED PDFs:');
    for (const f of failures) console.log(`  - ${f.file}: ${f.error}`);
  }

  const totals = aggregate(results);
  console.log('\n=== CORPUS TOTALS ===');
  console.log(JSON.stringify(totals, null, 2));

  if (COMPARE && fs.existsSync(COMPARE)) {
    const prev = JSON.parse(fs.readFileSync(COMPARE, 'utf8')).totals;
    console.log('\n=== DIFF VS BASELINE ===');
    for (const key of Object.keys(totals)) {
      if (typeof totals[key] !== 'number' || typeof prev?.[key] !== 'number') continue;
      const d = Number((totals[key] - prev[key]).toFixed(1));
      if (d !== 0) {
        const sign = d > 0 ? '+' : '';
        console.log(`  ${key.padEnd(22)} ${prev[key]} -> ${totals[key]} (${sign}${d})`);
      }
    }
  }

  if (JSON_OUT) {
    fs.mkdirSync(path.dirname(JSON_OUT), { recursive: true });
    fs.writeFileSync(JSON_OUT, JSON.stringify({ generatedAt: new Date().toISOString(), totals, results, failures }, null, 2));
    console.log(`\nSaved JSON report: ${JSON_OUT}`);
  }

  if (SHEET_OUT) {
    await writeContactSheet(allVisuals, SHEET_OUT);
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
