import { Directory, File, Paths } from 'expo-file-system';
import { strToU8, zipSync } from 'fflate';
import { Share } from 'react-native';

import { LAYOUT_VERSION, type Block, type ExtractedDoc } from '../pdf/types';
import {
  arxivTexFile,
  docDir,
  layoutFile,
  recognitionFile,
  sourceFile,
} from './paths';

export type DebugBundleOptions = {
  docId: string;
  title?: string | null;
  currentPage?: number;
  currentBlock?: number;
  note?: string;
  appearance?: string;
  fontSize?: number;
};

function slugify(value: string): string {
  const clean = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return clean || 'document';
}

function formatBlockMarkdown(block: Block, index: number): string {
  const head = `[#${index} · ${block.t} · p.${block.p}]`;
  if (block.t === 'math') {
    const body = block.latex || block.raw || block.s || '(image-only math)';
    const rect = block.r
      ? ` r=(${block.r.x},${block.r.y},${block.r.w}x${block.r.h})`
      : '';
    return `${head}${rect}\n$$\n${body}\n$$\n`;
  }
  if (block.t === 'figure') {
    const rect = block.r
      ? ` r=(${block.r.x},${block.r.y},${block.r.w}x${block.r.h})`
      : '';
    return `${head}${rect} [figure]\n`;
  }
  if (block.runs?.length) {
    const rendered = block.runs
      .map((run) => {
        if (run.t === 'text') return run.s;
        const tex = run.latex || run.tex;
        return tex ? `$${tex}$` : run.source;
      })
      .join('');
    return `${head}\n${rendered}\n`;
  }
  return `${head}\n${block.s}\n`;
}

/**
 * Package the original uploaded PDF together with the exact generated layout,
 * visible blocks around the current reading position, and cached rendered
 * equation crops into one `.zip` archive and open the native iOS/Android
 * Share Sheet (AirDrop, Files, Messages, Mail).
 */
export async function shareDebugBundle(
  opts: DebugBundleOptions
): Promise<{ ok: boolean; message: string }> {
  const files: Record<string, Uint8Array> = {};
  const pdf = sourceFile(opts.docId);
  const layout = layoutFile(opts.docId);
  const recog = recognitionFile(opts.docId);
  const tex = arxivTexFile(opts.docId);

  let parsedLayout: ExtractedDoc | null = null;
  if (layout.exists) {
    try {
      const rawLayout = await layout.bytes();
      files['layout.json'] = rawLayout;
      parsedLayout = JSON.parse(layout.textSync()) as ExtractedDoc;
    } catch {
      // Include raw bytes even if JSON parse fails.
    }
  }

  if (pdf.exists) {
    files['original.pdf'] = await pdf.bytes();
  }
  if (recog.exists) {
    files['recognition.json'] = await recog.bytes();
  }
  if (tex.exists) {
    files['arxiv-tex.json'] = await tex.bytes();
  }

  // Gather visible blocks around the reader's current position (or page 1).
  const blocks = parsedLayout?.blocks ?? [];
  const targetPage =
    opts.currentPage ??
    (opts.currentBlock != null ? blocks[opts.currentBlock]?.p : undefined) ??
    1;

  const focusedBlocks: Array<{ index: number; block: Block }> = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const nearPage = Math.abs(b.p - targetPage) <= 1;
    const nearBlock =
      opts.currentBlock != null && Math.abs(i - opts.currentBlock) <= 15;
    if (nearPage || nearBlock) focusedBlocks.push({ index: i, block: b });
  }

  // Include cached rendered equation PNG crops (up to 40) so visual issues
  // match pixel-for-pixel what rendered on the device.
  const includedCrops: string[] = [];
  try {
    const dir = docDir(opts.docId);
    const entries = dir.list();
    let count = 0;
    for (const entry of entries) {
      if (!(entry instanceof File)) continue;
      if (!/^eq-[a-z0-9-]+\.(?:png|json)$/i.test(entry.name)) continue;
      if (entry.name.endsWith('.png') && count >= 40) continue;
      files[`crops/${entry.name}`] = await entry.bytes();
      if (entry.name.endsWith('.png')) {
        count++;
        includedCrops.push(entry.name);
      }
    }
  } catch {
    // Non-fatal if cache listing fails.
  }

  const report = {
    exportedAt: new Date().toISOString(),
    appLayoutVersion: LAYOUT_VERSION,
    docLayoutVersion: parsedLayout?.version ?? null,
    docId: opts.docId,
    title: opts.title ?? parsedLayout?.title ?? null,
    source: parsedLayout?.source ?? 'pdf',
    pageCount: parsedLayout?.pageCount ?? null,
    bodySize: parsedLayout?.bodySize ?? null,
    pageWidth: parsedLayout?.pageWidth ?? null,
    currentPage: targetPage,
    currentBlock: opts.currentBlock ?? null,
    appearance: opts.appearance ?? null,
    fontSize: opts.fontSize ?? null,
    note: opts.note?.trim() || null,
    hasOriginalPdf: pdf.exists,
    hasLayoutJson: layout.exists,
    includedCropCount: includedCrops.length,
    focusedBlockCount: focusedBlocks.length,
    focusedBlocks,
  };

  files['report.json'] = strToU8(JSON.stringify(report, null, 2));

  const mdLines = [
    `# Reading Debug Report`,
    ``,
    `- **Title**: ${report.title ?? opts.docId}`,
    `- **Exported**: ${report.exportedAt}`,
    `- **Layout version**: app v${LAYOUT_VERSION} / doc v${report.docLayoutVersion ?? 'none'}`,
    `- **Focused page**: p. ${targetPage} (block #${opts.currentBlock ?? 0})`,
    opts.note?.trim() ? `- **Note**: ${opts.note.trim()}` : null,
    `- **Included**: ${[
      pdf.exists ? 'original.pdf' : null,
      layout.exists ? 'layout.json' : null,
      includedCrops.length ? `${includedCrops.length} rendered equation PNGs` : null,
    ]
      .filter(Boolean)
      .join(', ')}`,
    ``,
    `## Generated output around p. ${targetPage}`,
    ``,
    ...focusedBlocks.map(({ index, block }) => formatBlockMarkdown(block, index)),
  ].filter((line): line is string => line !== null);

  files['rendered-text.md'] = strToU8(mdLines.join('\n'));

  if (!Object.keys(files).length) {
    return { ok: false, message: 'Nothing to export for this document yet.' };
  }

  // Level 0 (STORE) is instant even on large 20 MB PDFs and opens natively
  // everywhere (macOS Finder, unzip, Node, Python).
  const zipped = zipSync(files, { level: 0 });
  const exportDir = new Directory(Paths.cache, 'debug-exports');
  if (!exportDir.exists) exportDir.create({ intermediates: true });

  const slug = slugify(opts.title || parsedLayout?.title || opts.docId);
  const fileName = `Reading-debug-${slug}-p${targetPage}.zip`;
  const outFile = new File(exportDir, fileName);
  if (outFile.exists) outFile.delete();
  outFile.create();
  outFile.write(zipped);

  await Share.share({
    title: fileName,
    url: outFile.uri,
  });

  return {
    ok: true,
    message: `Packaged ${pdf.exists ? 'original PDF + ' : ''}generated output (${includedCrops.length} crops).`,
  };
}
