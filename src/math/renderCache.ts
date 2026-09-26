import { equationRenderCacheFile, writeText } from '../storage/paths';

type Size = { width: number; height: number };
type Store = { version: 1; sizes: Record<string, Size> };
const memory = new Map<string, Store>();

function load(docId: string): Store {
  const found = memory.get(docId);
  if (found) return found;
  const file = equationRenderCacheFile(docId);
  try {
    const parsed = JSON.parse(file.textSync()) as Store;
    if (parsed.version === 1 && parsed.sizes) {
      memory.set(docId, parsed);
      return parsed;
    }
  } catch {}
  const fresh: Store = { version: 1, sizes: {} };
  memory.set(docId, fresh);
  return fresh;
}

export function equationRenderKey(latex: string, fontSize: number, viewport: number) {
  let hash = 0x811c9dc5;
  const value = `${fontSize}:${Math.round(viewport)}:${latex}`;
  for (let i = 0; i < value.length; i++) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function getEquationRenderSize(docId: string, key: string): Size | null {
  return load(docId).sizes[key] ?? null;
}

export function saveEquationRenderSize(docId: string, key: string, size: Size) {
  const store = load(docId);
  const previous = store.sizes[key];
  if (previous?.width === size.width && previous.height === size.height) return;
  store.sizes[key] = size;
  // Bound cache growth when readers repeatedly change type size.
  const keys = Object.keys(store.sizes);
  for (const old of keys.slice(0, Math.max(0, keys.length - 800))) delete store.sizes[old];
  writeText(equationRenderCacheFile(docId), JSON.stringify(store));
}
