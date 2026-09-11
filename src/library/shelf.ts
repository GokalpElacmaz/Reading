import {
  countDocuments,
  getMetaNumber,
  listDocuments,
  loadShelf,
  saveShelf,
  setMeta,
  type DocRow,
  type ShelfKind,
} from '../db';
import { agoShort, awayFor, DAY, daysSince, LONG_GAP, minutesLeft } from '../util/time';

/**
 * The home screen is six doors: 2 you are already inside, 2 you have just
 * collected, 2 that were slipping out of your mental universe.
 *
 * The choice is deliberately deterministic — no ranking model, nothing you
 * cannot predict — and deliberately *stable*: it is regenerated only after a
 * real stretch of reading, a new capture, or half a day. Staring at the screen
 * never reshuffles it.
 */

export const SHELF_SIZE = 6;
const PER_KIND = 2;
const SHELF_TTL = 12 * 60 * 60 * 1000;
const READ_MS_TO_REFRESH = 2 * 60 * 1000;

export type ShelfCard = {
  doc: DocRow;
  kind: ShelfKind;
  progress: number;
  /** "34% · yesterday" — the line under the author. */
  meta: string;
  /** Where you are in the argument, not the page number. */
  location: string | null;
  preparing: boolean;
};

export function progressOf(d: DocRow): number {
  if (!d.content_char_count) return 0;
  return Math.max(0, Math.min(1, d.chars_read / d.content_char_count));
}

/** Has this actually been read, as opposed to opened for twelve seconds? */
function started(d: DocRow): boolean {
  return d.read_ms >= 45_000 || d.chars_read >= 1200;
}

function unfinished(d: DocRow): boolean {
  return d.finished_at == null && progressOf(d) < 0.95;
}

function readable(d: DocRow): boolean {
  return d.status === 'ready' || d.status === 'original';
}

function pending(d: DocRow): boolean {
  return d.status === 'pending' || d.status === 'processing';
}

export function selectShelf(docs: DocRow[], now = Date.now()): { doc: DocRow; kind: ShelfKind }[] {
  const live = docs.filter((d) => !d.archived && d.status !== 'failed');

  const recencyBonus = (d: DocRow) => {
    const days = daysSince(d.last_read_at, now);
    if (days < 2) return 0.25;
    if (days < 5) return 0.12;
    return 0;
  };

  // Momentum: what you are already inside of.
  const continues = live
    .filter((d) => readable(d) && started(d) && unfinished(d) && daysSince(d.last_read_at, now) * DAY <= LONG_GAP)
    .sort((a, b) => progressOf(b) + recencyBonus(b) - (progressOf(a) + recencyBonus(a)));

  // Novelty: what curious-you collected and tired-you has not opened.
  const fresh = live
    .filter((d) => (readable(d) || pending(d)) && !started(d) && unfinished(d))
    .sort((a, b) => b.added_at - a.added_at);

  // Rescue: real progress, long silence. Weighted so a paper you were 31%
  // through outranks one you glanced at for twelve seconds.
  const resurface = live
    .filter((d) => readable(d) && started(d) && unfinished(d) && daysSince(d.last_read_at, now) * DAY > LONG_GAP)
    .sort(
      (a, b) =>
        daysSince(b.last_read_at, now) * (0.35 + progressOf(b)) -
        daysSince(a.last_read_at, now) * (0.35 + progressOf(a))
    );

  const chosen: { doc: DocRow; kind: ShelfKind }[] = [];
  const taken = new Set<string>();

  const take = (pool: DocRow[], kind: ShelfKind, n: number) => {
    for (const d of pool) {
      if (chosen.length >= SHELF_SIZE || n <= 0) return;
      if (taken.has(d.id)) continue;
      taken.add(d.id);
      chosen.push({ doc: d, kind });
      n--;
    }
  };

  take(continues, 'continue', PER_KIND);
  take(fresh, 'new', PER_KIND);
  take(resurface, 'resurface', PER_KIND);

  // Six doors if we can manage it, even when a category runs dry.
  if (chosen.length < SHELF_SIZE) take(continues, 'continue', SHELF_SIZE);
  if (chosen.length < SHELF_SIZE) take(fresh, 'new', SHELF_SIZE);
  if (chosen.length < SHELF_SIZE) take(resurface, 'resurface', SHELF_SIZE);
  if (chosen.length < SHELF_SIZE) {
    take(
      live.filter((d) => readable(d) && unfinished(d)).sort((a, b) => (b.last_read_at ?? b.added_at) - (a.last_read_at ?? a.added_at)),
      'continue',
      SHELF_SIZE
    );
  }

  return chosen.slice(0, SHELF_SIZE);
}

function describe(entry: { doc: DocRow; kind: ShelfKind }, now: number): ShelfCard {
  const d = entry.doc;
  const progress = progressOf(d);
  const pct = Math.round(progress * 100);
  const preparing = pending(d);

  let meta: string;
  if (preparing) {
    meta = 'preparing…';
  } else if (entry.kind === 'new') {
    const pages = d.page_count ? `${d.page_count} pages` : '';
    const left = d.content_char_count ? `${minutesLeft(d.content_char_count)} min` : '';
    meta = [`saved ${agoShort(d.added_at, now)}`, pages || left].filter(Boolean).join(' · ');
  } else if (entry.kind === 'resurface') {
    meta = `${pct}% · ${awayFor(d.last_read_at, now)}`;
  } else {
    const left = d.content_char_count
      ? `${minutesLeft(Math.max(0, d.content_char_count - d.chars_read))} min left`
      : '';
    meta = [`${pct}%`, agoShort(d.last_read_at, now), left].filter(Boolean).join(' · ');
  }

  let location: string | null = null;
  if (entry.kind === 'resurface' && d.pos_section) location = `You had reached ${lower(d.pos_section)}`;
  else if (entry.kind === 'continue' && d.pos_section) location = d.pos_section;
  else if (entry.kind === 'new' && d.author) location = null;

  return { doc: d, kind: entry.kind, progress, meta, location, preparing };
}

function lower(s: string) {
  return s.length > 2 && s === s.toUpperCase() ? s.toLowerCase() : s.charAt(0).toLowerCase() + s.slice(1);
}

/** Should the six change? Only for a reason you would recognise. */
async function shelfIsStale(docCount: number, now: number): Promise<boolean> {
  const at = await getMetaNumber('shelf_at', 0);
  if (!at) return true;
  if (now - at > SHELF_TTL) return true;
  if ((await getMetaNumber('shelf_docs', -1)) !== docCount) return true;
  const readNow = await getMetaNumber('read_ms_total', 0);
  const readThen = await getMetaNumber('shelf_read_ms', 0);
  return readNow - readThen >= READ_MS_TO_REFRESH;
}

export async function getShelf(options?: { force?: boolean }): Promise<ShelfCard[]> {
  const now = Date.now();
  const docs = await listDocuments();
  const byId = new Map(docs.map((d) => [d.id, d]));
  const count = await countDocuments();

  let entries: { doc: DocRow; kind: ShelfKind }[] = [];
  const stale = options?.force || (await shelfIsStale(count, now));

  if (!stale) {
    const saved = await loadShelf();
    entries = saved
      .map((r) => {
        const doc = byId.get(r.doc_id);
        return doc ? { doc, kind: r.kind } : null;
      })
      .filter((x): x is { doc: DocRow; kind: ShelfKind } => x !== null);
  }

  // Regenerate if stale, or if the stored shelf lost documents.
  if (stale || entries.length < Math.min(SHELF_SIZE, count)) {
    entries = selectShelf(docs, now);
    await saveShelf(entries.map((e) => ({ doc_id: e.doc.id, kind: e.kind })));
    await setMeta('shelf_at', String(now));
    await setMeta('shelf_docs', String(count));
    await setMeta('shelf_read_ms', String(await getMetaNumber('read_ms_total', 0)));
  }

  return entries.map((e) => describe(e, now));
}

export const KIND_LABEL: Record<ShelfKind, string> = {
  continue: 'Continue',
  new: 'New',
  resurface: 'Resurface',
};
