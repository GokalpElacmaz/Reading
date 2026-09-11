import { File, Paths } from 'expo-file-system';
import { copyAsync, getInfoAsync } from 'expo-file-system/legacy';

import { getDocument, insertDocument, listDocuments } from '../db';
import { LAYOUT_VERSION, type ExtractedDoc } from '../pdf/types';
import { arxivTexFile, docDir, layoutFile, sourceFile, writeText } from '../storage/paths';

/** Stable across renames and locations; size makes the MD5 identity explicit. */
export function docIdFor(md5: string, size: number): string {
  return `d${size.toString(36)}-${md5.toLowerCase()}`;
}

function ascii(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
}

/** MIME types and extensions are hints. Check the container itself. */
export function assertPdf(file: File) {
  if (!file.exists || file.size < 8) throw new Error('The selected file is empty.');
  const handle = file.open();
  try {
    handle.offset = 0;
    const head = ascii(handle.readBytes(Math.min(1024, file.size)));
    if (!/%PDF-[12]\.[0-9]/.test(head)) throw new Error('The selected file is not a PDF.');

    // Readers commonly tolerate trailing bytes, so inspect a generous tail
    // instead of requiring %%EOF to be the literal final token.
    handle.offset = Math.max(0, file.size - 4096);
    const tail = ascii(handle.readBytes(Math.min(4096, file.size)));
    if (!tail.includes('%%EOF')) throw new Error('The PDF is incomplete or damaged.');
  } finally {
    handle.close();
  }
}

function fingerprint(file: File): { md5: string; size: number; id: string } {
  const info = file.info({ md5: true });
  if (!info.exists || !info.size || !info.md5) {
    throw new Error('The selected PDF could not be identified.');
  }
  return { md5: info.md5, size: info.size, id: docIdFor(info.md5, info.size) };
}

/** Also recognize documents imported before content-addressed IDs existed. */
async function existingByContent(md5: string, size: number, canonicalId: string) {
  const canonical = await getDocument(canonicalId);
  if (canonical && sourceFile(canonicalId).exists) return canonical;

  for (const row of await listDocuments()) {
    const source = sourceFile(row.id);
    if (!source.exists || source.size !== size) continue;
    if (source.info({ md5: true }).md5?.toLowerCase() === md5.toLowerCase()) return row;
  }
  return null;
}

export function titleFromFilename(name: string): string {
  return (
    name
      .replace(/\.[a-z0-9]{1,5}$/i, '')
      .replace(/[_+]+/g, ' ')
      .replace(/\s*[-–]\s*(final|draft|v?\d+(\.\d+)*|copy|compressed|ocr)\b/gi, '')
      .replace(/\b\d{4}[a-z]?\b(?=\s*$)/i, '')
      .replace(/\s{2,}/g, ' ')
      .trim() || 'Untitled'
  );
}

export type ImportOutcome = { id: string; title: string; alreadyHad: boolean };

/** Store one local .tex file as authoritative source, with no PDF fallback. */
export async function ingestTexFile(uri: string, displayName: string): Promise<ImportOutcome> {
  if (!/\.tex$/i.test(displayName)) throw new Error('Choose a file whose name ends in .tex.');

  const input = new File(uri);
  const info = input.info({ md5: true });
  if (!info.exists || !info.size || !info.md5) {
    throw new Error('The selected TeX file could not be read.');
  }
  const text = await input.text();
  if (
    !text.trim() ||
    !/\\(?:documentclass\b|begin\s*\{document\}|section\b|chapter\b|def\b|input\b)/.test(text)
  ) {
    throw new Error('The selected file does not look like a TeX document.');
  }

  const id = `t${docIdFor(info.md5, info.size)}`;
  const title = titleFromFilename(displayName);
  const existing = await getDocument(id);
  if (existing && arxivTexFile(id).exists) {
    return { id, title: existing.title, alreadyHad: true };
  }

  docDir(id);
  writeText(
    arxivTexFile(id),
    JSON.stringify({ arxivId: 'local', files: [{ name: displayName, text }] })
  );
  await insertDocument({ id, title, addedAt: Date.now() });
  return { id, title, alreadyHad: false };
}

/**
 * Copy a picked or shared file into the library and register it. Extraction
 * happens afterwards, in the background — capture is one tap and nothing else.
 */
export async function ingestFile(uri: string, displayName: string): Promise<ImportOutcome> {
  // DocumentPicker gives us a cache URI. Keep the handoff URI-based: passing
  // File shared objects to `copy()` is brittle across picker URI providers.
  // The SDK 57 legacy relocation API crosses the bridge using two ordinary
  // URI strings and works for both cache and share-sheet files.
  const incoming = await getInfoAsync(uri);
  if (!incoming.exists || incoming.isDirectory) {
    throw new Error('The selected PDF is no longer available to the app.');
  }

  const input = new File(uri);
  assertPdf(input);
  const { md5, size, id } = fingerprint(input);
  const title = titleFromFilename(displayName);

  const existing = await existingByContent(md5, size, id);
  if (existing) {
    return { id: existing.id, title: existing.title, alreadyHad: true };
  }

  docDir(id);
  const dest = sourceFile(id);
  if (dest.exists) dest.delete();
  await copyAsync({ from: uri, to: dest.uri });

  await insertDocument({ id, title, addedAt: Date.now() });
  return { id, title, alreadyHad: false };
}

/**
 * Pull a PDF straight off the network into the library. Used for arXiv, where
 * we also know the paper's identity up front, so the title is right from the
 * first frame rather than guessed from a filename.
 */
export async function ingestFromUrl(
  url: string,
  displayName: string,
  knownTitle?: string
): Promise<ImportOutcome> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`download failed (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length < 1000) throw new Error('that download was empty');

  const temporary = new File(
    Paths.cache,
    `reading-download-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`
  );
  temporary.write(bytes);
  try {
    assertPdf(temporary);
    const { md5, size, id } = fingerprint(temporary);
    const title = knownTitle?.trim() || titleFromFilename(displayName);
    const existing = await existingByContent(md5, size, id);
    if (existing) {
      return { id: existing.id, title: existing.title, alreadyHad: true };
    }

    docDir(id);
    const dest = sourceFile(id);
    if (dest.exists) dest.delete();
    temporary.copy(dest);

    await insertDocument({ id, title, addedAt: Date.now() });
    return { id, title, alreadyHad: false };
  } finally {
    if (temporary.exists) temporary.delete();
  }
}

export function readLayout(docId: string): ExtractedDoc | null {
  const file = layoutFile(docId);
  if (!file.exists) return null;
  try {
    const layout = JSON.parse(file.textSync()) as ExtractedDoc;
    return layout.version === LAYOUT_VERSION ? layout : null;
  } catch {
    return null;
  }
}
