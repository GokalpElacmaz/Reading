import { File, Paths } from 'expo-file-system';
import { copyAsync, getInfoAsync } from 'expo-file-system/legacy';
import { strFromU8, unzipSync } from 'fflate';

import {
  getDocument,
  getDocumentByIdentity,
  insertDocument,
  listDocuments,
  setDocumentIdentity,
} from '../db';
import { LAYOUT_VERSION, type Block, type ExtractedDoc } from '../pdf/types';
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
  const indexed = await getDocumentByIdentity('pdf', md5.toLowerCase(), size);
  if (indexed && sourceFile(indexed.id).exists) return indexed;
  const canonical = await getDocument(canonicalId);
  if (canonical && sourceFile(canonicalId).exists) {
    await setDocumentIdentity(canonical.id, 'pdf', md5.toLowerCase(), size);
    return canonical;
  }

  for (const row of await listDocuments()) {
    const source = sourceFile(row.id);
    if (!source.exists || source.size !== size) continue;
    if (source.info({ md5: true }).md5?.toLowerCase() === md5.toLowerCase()) {
      await setDocumentIdentity(row.id, 'pdf', md5.toLowerCase(), size);
      return row;
    }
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

type PickedSource = { uri: string; name: string };
const TEX_PROJECT_FILE = /\.(?:tex|bib|bbl|sty|cls)$/i;
const MAX_TEX_FILES = 300;
const MAX_TEX_EXPANDED_BYTES = 40 * 1024 * 1024;

function safeSourcePath(name: string): string | null {
  const clean = name.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean || clean.startsWith('/') || clean.split('/').includes('..')) return null;
  return TEX_PROJECT_FILE.test(clean) ? clean : null;
}

function shortHash(value: string): string {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b + value.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return a.toString(36) + b.toString(36);
}

/** Store local TeX files or a ZIP project as authoritative source. */
export async function ingestTexFiles(inputs: PickedSource[]): Promise<ImportOutcome> {
  if (!inputs.length) throw new Error('Choose at least one TeX source file.');
  const files: { name: string; text: string }[] = [];
  const fingerprints: string[] = [];

  for (const picked of inputs) {
    const input = new File(picked.uri);
    const info = input.info({ md5: true });
    if (!info.exists || !info.size || !info.md5) throw new Error(`${picked.name} could not be read.`);
    if (info.size > 25 * 1024 * 1024) throw new Error(`${picked.name} is too large for a TeX source bundle.`);
    fingerprints.push(`${picked.name}:${info.size}:${info.md5}`);

    if (/\.zip$/i.test(picked.name)) {
      let acceptedFiles = 0;
      let acceptedBytes = 0;
      const archive = unzipSync(await input.bytes(), {
        // fflate exposes central-directory sizes before inflation. Enforce the
        // limits here so a small, hostile archive cannot first expand in RAM.
        filter(entry) {
          if (!safeSourcePath(entry.name) || entry.originalSize === 0) return false;
          acceptedFiles += 1;
          acceptedBytes += entry.originalSize;
          if (acceptedFiles > MAX_TEX_FILES) {
            throw new Error('The TeX archive contains too many source files.');
          }
          if (acceptedBytes > MAX_TEX_EXPANDED_BYTES) {
            throw new Error('The expanded TeX project is too large.');
          }
          return true;
        },
      });
      for (const [rawName, bytes] of Object.entries(archive)) {
        const name = safeSourcePath(rawName);
        if (!name || !bytes.length) continue;
        files.push({ name, text: strFromU8(bytes) });
        if (files.length > MAX_TEX_FILES) throw new Error('The TeX archive contains too many source files.');
      }
    } else {
      const name = safeSourcePath(picked.name);
      if (!name) throw new Error(`${picked.name} is not a supported TeX project file.`);
      files.push({ name, text: await input.text() });
    }
  }

  const total = files.reduce((sum, file) => sum + file.text.length, 0);
  if (total > MAX_TEX_EXPANDED_BYTES) throw new Error('The expanded TeX project is too large.');
  const tex = files.filter((file) => /\.tex$/i.test(file.name));
  if (!tex.length || !tex.some((file) => /\\(?:documentclass\b|begin\s*\{document\})/.test(file.text))) {
    throw new Error('No main TeX document was found in the selected source.');
  }

  fingerprints.sort();
  const id = `t-${shortHash(fingerprints.join('|'))}`;
  const contentHash = shortHash(
    files
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((file) => `${file.name}\0${file.text}`)
      .join('\0')
  );
  const main = tex.find((file) => /\\documentclass\b/.test(file.text)) ?? tex[0];
  const title = titleFromFilename(main.name.split('/').pop() || 'document.tex');
  const existing =
    (await getDocumentByIdentity('tex', contentHash, total)) ?? (await getDocument(id));
  if (existing && arxivTexFile(existing.id).exists) {
    return { id: existing.id, title: existing.title, alreadyHad: true };
  }

  docDir(id);
  writeText(arxivTexFile(id), JSON.stringify({ arxivId: 'local', files }));
  await insertDocument({
    id,
    title,
    addedAt: Date.now(),
    contentHash,
    byteSize: total,
    sourceKind: 'tex',
  });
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

  await insertDocument({
    id,
    title,
    addedAt: Date.now(),
    contentHash: md5.toLowerCase(),
    byteSize: size,
    sourceKind: 'pdf',
  });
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
  const temporary = new File(
    Paths.cache,
    `reading-download-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`
  );
  try {
    // SDK 57 streams this into the file destination instead of materialising
    // the complete response as an ArrayBuffer in the JavaScript heap.
    await File.downloadFileAsync(url, temporary);
    if (!temporary.exists || temporary.size < 1000) throw new Error('that download was empty');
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

    await insertDocument({
      id,
      title,
      addedAt: Date.now(),
      contentHash: md5.toLowerCase(),
      byteSize: size,
      sourceKind: 'pdf',
    });
    return { id, title, alreadyHad: false };
  } finally {
    if (temporary.exists) temporary.delete();
  }
}

/**
 * The blocks of whatever layout is on disk, of any version. Only for anchoring
 * what was saved against that layout; the reader must use `readLayout`.
 */
export function readLayoutBlocks(docId: string): Block[] | null {
  const file = layoutFile(docId);
  if (!file.exists) return null;
  try {
    const layout = JSON.parse(file.textSync()) as Partial<ExtractedDoc>;
    return Array.isArray(layout.blocks) ? layout.blocks : null;
  } catch {
    return null;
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
