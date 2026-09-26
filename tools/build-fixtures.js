#!/usr/bin/env node
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, 'fixtures');
const source = path.join(root, 'pipeline.tex');
const result = spawnSync('pdflatex', [
  '-interaction=batchmode',
  '-halt-on-error',
  '-no-shell-escape',
  '-output-directory', root,
  source,
], { encoding: 'utf8' });

for (const suffix of ['aux', 'log']) {
  const file = path.join(root, `pipeline.${suffix}`);
  if (fs.existsSync(file)) fs.unlinkSync(file);
}
if (result.status !== 0) {
  process.stderr.write(result.stdout || result.stderr || 'pdflatex failed\n');
  process.exit(result.status || 1);
}
console.log(path.join(root, 'pipeline.pdf'));
