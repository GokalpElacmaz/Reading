// Build a source-known PDF and rasterize it with the reader's actual engine.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const engine = require('./lib/engine');

async function main() {
  const output = process.argv[2] || '.trace/live-verification';
  fs.mkdirSync(output, { recursive: true });
  const cases = JSON.parse(fs.readFileSync('tools/fixtures/equation-accuracy.json', 'utf8'));
  const tex = String.raw`\documentclass[12pt]{article}
\usepackage{amsmath,amssymb}
\pagestyle{empty}
\begin{document}
` + cases.map(c => `${c.before}\n\\begin{equation}\n${c.latex}\n\\end{equation}\n${c.after}`).join('\n\\newpage\n') + '\n\\end{document}\n';
  fs.writeFileSync(path.join(output, 'accuracy.tex'), tex);
  execFileSync('pdflatex', ['-interaction=batchmode', '-halt-on-error', '-no-shell-escape', '-output-directory', output, path.join(output, 'accuracy.tex')]);
  const pdf = await engine.openPdf(path.join(output, 'accuracy.pdf'));
  try {
    const doc = await engine.extract(pdf);
    const manifest = [];
    for (let i = 0; i < cases.length; i++) {
      const blocks = doc.blocks.filter(b => b.p === i + 1 && b.t === 'math' && b.r);
      // Missing detections are recorded, not silently counted as successful.
      // A source-known box lets us test the downstream verifier independently.
      let oracle;
      if (!blocks.length) {
        const p = await pdf.getPage(i + 1);
        const viewport = p.getViewport({ scale: 1 });
        const items = (await p.getTextContent()).items.slice(1, -1).filter(t => t.str.trim() && !/^\(\d+\)$/.test(t.str));
        const x = Math.min(...items.map(t => t.transform[4])) - 3;
        const right = Math.max(...items.map(t => t.transform[4] + t.width)) + 3;
        const top = viewport.height - Math.max(...items.map(t => t.transform[5] + t.height)) - 3;
        const bottom = viewport.height - Math.min(...items.map(t => t.transform[5])) + 3;
        oracle = { p: i + 1, raw: items.map(t => t.str).join(' '), r: {
          x: x / viewport.width, y: top / viewport.height,
          w: (right - x) / viewport.width, h: (bottom - top) / viewport.height,
        } };
      }
      const x = Math.min(...blocks.map(b => b.r.x));
      const y = Math.min(...blocks.map(b => b.r.y));
      const block = oracle || (blocks.length === 1 ? blocks[0] : { p: i + 1,
        raw: blocks.map(b => b.raw).join(' '), r: { x, y,
          w: Math.max(...blocks.map(b => b.r.x + b.r.w)) - x,
          h: Math.max(...blocks.map(b => b.r.y + b.r.h)) - y } });
      const { tight, context } = await engine.displayCrops(pdf, block);
      const page = await engine.Layout.renderRegion(pdf, {
        page: block.p, x: 0, y: 0, w: 1, h: 1, targetPx: 1600, quality: 0.82, trim: 0,
        createCanvas: require('@napi-rs/canvas').createCanvas,
      });
      const sourcePage = await pdf.getPage(block.p);
      const viewport = sourcePage.getViewport({ scale: 1 });
      const equationItems = (await sourcePage.getTextContent()).items.filter(t => {
        const y = 1 - t.transform[5] / viewport.height;
        return t.str.trim() && !/^\(\d+\)$/.test(t.str) && y >= block.r.y && y <= block.r.y + block.r.h;
      });
      const formulaRight = Math.max(...equationItems.map(t => t.transform[4] + t.width)) / viewport.width;
      // Clip the formula itself, not merely whitespace before its margin label.
      const clippedRect = { ...block.r, w: (formulaRight - block.r.x) * 0.62 };
      const clipped = await engine.crop(pdf, clippedRect, block.p, 800, 0.9);
      const files = {};
      for (const [name, base64] of Object.entries({ crop: tight.base64, context: context.base64,
        page: page.url.split(',')[1], clipped: clipped.base64 })) {
        files[name] = path.join(output, `${cases[i].id}-${name}.jpg`);
        fs.writeFileSync(files[name], Buffer.from(base64, 'base64'));
      }
      manifest.push({ ...cases[i], pageNumber: block.p, rect: block.r, clippedRect,
        detectedRegions: blocks.map(b => b.r), requiresGrouping: blocks.length !== 1,
        regionText: block.raw, files });
    }
    fs.writeFileSync(path.join(output, 'inputs.json'), JSON.stringify(manifest, null, 2));
    console.log(`Prepared ${manifest.length} source-known equations; ${manifest.filter(c => c.requiresGrouping).length} require oracle grouping/boxes. Output: ${output}`);
  } finally { await pdf.destroy(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
