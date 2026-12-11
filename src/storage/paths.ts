import { Directory, File, Paths } from 'expo-file-system';

/** documents/library/<docId>/{source.pdf, doc.json, fig-N.jpg} */

export function libraryDir(): Directory {
  const dir = new Directory(Paths.document, 'library');
  if (!dir.exists) dir.create({ intermediates: true });
  return dir;
}

export function docDir(docId: string): Directory {
  const dir = new Directory(libraryDir(), docId);
  if (!dir.exists) dir.create({ intermediates: true });
  return dir;
}

export function sourceFile(docId: string): File {
  return new File(docDir(docId), 'source.pdf');
}

/**
 * The author's own LaTeX, when the paper came from arXiv: the submission's
 * files, kept whole. This is what the reading view is built from — the PDF is
 * then only needed for the original-page view.
 */
export function arxivTexFile(docId: string): File {
  return new File(docDir(docId), 'arxiv-tex.json');
}

/**
 * What earlier versions stored beside an arXiv paper: its equations, already
 * pulled out of the source. Only read now for the paper's number, which is
 * enough to fetch the source again and build the document from it properly.
 */
export function legacyArxivSourceFile(docId: string): File {
  return new File(docDir(docId), 'arxiv-source.json');
}

export function layoutFile(docId: string): File {
  return new File(docDir(docId), 'doc.json');
}

export function figureFile(docId: string, index: number): File {
  return new File(docDir(docId), `fig-${index}.jpg`);
}

export function equationCropFile(docId: string, key: string): File {
  return new File(docDir(docId), `eq-${key}.png`);
}

export function equationCropMetaFile(docId: string, key: string): File {
  return new File(docDir(docId), `eq-${key}.json`);
}

export function clearFigureCache(docId: string) {
  for (const entry of docDir(docId).list()) {
    if (entry instanceof File && (/^fig-\d+\.jpg$/.test(entry.name) || /^eq-[a-z0-9-]+\.(?:png|json)$/i.test(entry.name))) {
      entry.delete();
    }
  }
}

export function mathFile(docId: string, index: number): File {
  return new File(docDir(docId), `math-${index}.json`);
}

/** Versioned PDF-recognition candidates, deliberately separate from layout. */
export function recognitionFile(docId: string): File {
  return new File(docDir(docId), 'recognition.json');
}

/** An index-keyed recognition store, set aside until it is re-anchored. */
export function legacyRecognitionFile(docId: string): File {
  return new File(docDir(docId), 'recognition.v5.json');
}

export function equationRenderCacheFile(docId: string): File {
  return new File(docDir(docId), 'equation-render-cache.json');
}

export function pageCacheFile(docId: string, page: number): File {
  return new File(docDir(docId), `page-${page}.jpg`);
}

export function writeText(file: File, contents: string) {
  // File.write creates or truncates in place. Deleting first exposed a window
  // where readers saw no layout at all while each equation result was saved.
  file.write(contents);
}

export function writeBase64(file: File, base64: string) {
  // Expo's native File.write API accepts the content as its sole argument.
  // Passing the old `{ encoding: 'base64' }` option reaches iOS as a second
  // native argument and throws. Decode explicitly so the API receives bytes.
  const clean = base64.replace(/\s/g, '');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array(Math.max(0, (clean.length * 3) / 4 - padding));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let offset = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = alphabet.indexOf(clean[i]);
    const b = alphabet.indexOf(clean[i + 1]);
    const c = clean[i + 2] === '=' ? 0 : alphabet.indexOf(clean[i + 2]);
    const d = clean[i + 3] === '=' ? 0 : alphabet.indexOf(clean[i + 3]);
    const value = (a << 18) | (b << 12) | (c << 6) | d;
    if (offset < bytes.length) bytes[offset++] = value >> 16;
    if (offset < bytes.length) bytes[offset++] = value >> 8;
    if (offset < bytes.length) bytes[offset++] = value;
  }
  if (file.exists) file.delete();
  file.create();
  file.write(bytes);
}

export function removeDoc(docId: string) {
  const dir = new Directory(libraryDir(), docId);
  if (dir.exists) dir.delete();
}
