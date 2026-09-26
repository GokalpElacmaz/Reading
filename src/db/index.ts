import * as SQLite from 'expo-sqlite';

export type DocStatus = 'pending' | 'processing' | 'ready' | 'original' | 'failed';

export type DocRow = {
  id: string;
  title: string;
  author: string | null;
  page_count: number;
  char_count: number;
  content_char_count: number;
  status: DocStatus;
  added_at: number;
  last_read_at: number | null;
  read_ms: number;
  chars_read: number;
  pos_block: number;
  pos_page: number;
  pos_section: string | null;
  finished_at: number | null;
  archived: number;
  error: string | null;
  content_hash: string | null;
  byte_size: number | null;
  source_kind: 'pdf' | 'tex' | null;
};

export type Highlight = {
  id: number;
  doc_id: string;
  block_index: number;
  page: number;
  text: string;
  created_at: number;
};

export type ShelfKind = 'continue' | 'new' | 'resurface';
export type ShelfRow = { slot: number; doc_id: string; kind: ShelfKind };

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let ftsAvailable = true;

const SCHEMA = `
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS documents (
  id                 TEXT PRIMARY KEY NOT NULL,
  title              TEXT NOT NULL,
  author             TEXT,
  page_count         INTEGER NOT NULL DEFAULT 0,
  char_count         INTEGER NOT NULL DEFAULT 0,
  content_char_count INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'pending',
  added_at           INTEGER NOT NULL,
  last_read_at       INTEGER,
  read_ms            INTEGER NOT NULL DEFAULT 0,
  chars_read         INTEGER NOT NULL DEFAULT 0,
  pos_block          INTEGER NOT NULL DEFAULT 0,
  pos_page           INTEGER NOT NULL DEFAULT 1,
  pos_section        TEXT,
  finished_at        INTEGER,
  archived           INTEGER NOT NULL DEFAULT 0,
  error              TEXT,
  content_hash       TEXT,
  byte_size          INTEGER,
  source_kind        TEXT
);

CREATE TABLE IF NOT EXISTS highlights (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id      TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  page        INTEGER NOT NULL DEFAULT 1,
  text        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS highlights_doc ON highlights (doc_id, block_index);

CREATE TABLE IF NOT EXISTS shelf (
  slot   INTEGER PRIMARY KEY NOT NULL,
  doc_id TEXT NOT NULL,
  kind   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT
);
`;

export async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync('reading.db');
      await db.execAsync(SCHEMA);
      // Add identity columns to libraries created before content-addressed
      // imports. SQLite has no ADD COLUMN IF NOT EXISTS, so inspect first.
      const columns = await db.getAllAsync<{ name: string }>('PRAGMA table_info(documents)');
      const names = new Set(columns.map((column) => column.name));
      if (!names.has('content_hash')) await db.execAsync('ALTER TABLE documents ADD COLUMN content_hash TEXT');
      if (!names.has('byte_size')) await db.execAsync('ALTER TABLE documents ADD COLUMN byte_size INTEGER');
      if (!names.has('source_kind')) await db.execAsync('ALTER TABLE documents ADD COLUMN source_kind TEXT');
      await db.execAsync(
        'CREATE UNIQUE INDEX IF NOT EXISTS documents_content_identity ON documents(source_kind, content_hash, byte_size) WHERE content_hash IS NOT NULL'
      );
      try {
        await db.execAsync(
          `CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
             doc_id UNINDEXED, block UNINDEXED, body, tokenize='unicode61'
           );`
        );
      } catch {
        ftsAvailable = false;
      }
      return db;
    })();
  }
  return dbPromise;
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

export async function insertDocument(row: {
  id: string;
  title: string;
  author?: string | null;
  addedAt: number;
  contentHash?: string;
  byteSize?: number;
  sourceKind?: 'pdf' | 'tex';
}) {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO documents
       (id, title, author, status, added_at, content_hash, byte_size, source_kind)
     VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`,
    row.id,
    row.title,
    row.author ?? null,
    row.addedAt,
    row.contentHash ?? null,
    row.byteSize ?? null,
    row.sourceKind ?? null
  );
}

export async function getDocumentByIdentity(
  sourceKind: 'pdf' | 'tex',
  contentHash: string,
  byteSize: number
): Promise<DocRow | null> {
  const db = await getDb();
  return await db.getFirstAsync<DocRow>(
    'SELECT * FROM documents WHERE source_kind = ? AND content_hash = ? AND byte_size = ?',
    sourceKind,
    contentHash,
    byteSize
  );
}

export async function setDocumentIdentity(
  id: string,
  sourceKind: 'pdf' | 'tex',
  contentHash: string,
  byteSize: number
) {
  const db = await getDb();
  await db.runAsync(
    'UPDATE documents SET source_kind = ?, content_hash = ?, byte_size = ? WHERE id = ?',
    sourceKind,
    contentHash,
    byteSize,
    id
  );
}

export async function setDocStatus(id: string, status: DocStatus, error?: string | null) {
  const db = await getDb();
  await db.runAsync(`UPDATE documents SET status = ?, error = ? WHERE id = ?`, status, error ?? null, id);
}

export async function finishExtraction(
  id: string,
  data: {
    title: string;
    author: string | null;
    pageCount: number;
    charCount: number;
    contentCharCount: number;
    status: DocStatus;
  }
) {
  const db = await getDb();
  await db.runAsync(
    `UPDATE documents SET title = ?, author = COALESCE(?, author), page_count = ?,
       char_count = ?, content_char_count = ?, status = ?, error = NULL WHERE id = ?`,
    data.title,
    data.author,
    data.pageCount,
    data.charCount,
    data.contentCharCount,
    data.status,
    id
  );
}

export async function getDocument(id: string): Promise<DocRow | null> {
  const db = await getDb();
  return (await db.getFirstAsync<DocRow>(`SELECT * FROM documents WHERE id = ?`, id)) ?? null;
}

export async function listDocuments(): Promise<DocRow[]> {
  const db = await getDb();
  return await db.getAllAsync<DocRow>(
    `SELECT * FROM documents WHERE archived = 0
     ORDER BY COALESCE(last_read_at, added_at) DESC`
  );
}

/** Documents you have open right now — the switching set. */
export async function listActive(limit = 12): Promise<DocRow[]> {
  const db = await getDb();
  return await db.getAllAsync<DocRow>(
    `SELECT * FROM documents
     WHERE archived = 0 AND last_read_at IS NOT NULL AND finished_at IS NULL
     ORDER BY last_read_at DESC LIMIT ?`,
    limit
  );
}

export async function savePosition(
  id: string,
  pos: { block: number; page: number; section: string | null; charsRead: number }
) {
  const db = await getDb();
  await db.runAsync(
    `UPDATE documents SET pos_block = ?, pos_page = ?, pos_section = ?,
       chars_read = MAX(chars_read, ?), last_read_at = ? WHERE id = ?`,
    pos.block,
    pos.page,
    pos.section,
    Math.max(0, Math.round(pos.charsRead)),
    Date.now(),
    id
  );
}

export async function addReadingTime(id: string, ms: number) {
  if (ms < 500) return;
  const db = await getDb();
  await db.runAsync(
    `UPDATE documents SET read_ms = read_ms + ?, last_read_at = ? WHERE id = ?`,
    Math.round(ms),
    Date.now(),
    id
  );
  await bumpMeta('read_ms_total', Math.round(ms));
}

export async function markFinished(id: string, finished: boolean) {
  const db = await getDb();
  await db.runAsync(`UPDATE documents SET finished_at = ? WHERE id = ?`, finished ? Date.now() : null, id);
}

export async function setArchived(id: string, archived: boolean) {
  const db = await getDb();
  await db.runAsync(`UPDATE documents SET archived = ? WHERE id = ?`, archived ? 1 : 0, id);
}

export async function deleteDocument(id: string) {
  const db = await getDb();
  await db.runAsync(`DELETE FROM documents WHERE id = ?`, id);
  await db.runAsync(`DELETE FROM highlights WHERE doc_id = ?`, id);
  await db.runAsync(`DELETE FROM shelf WHERE doc_id = ?`, id);
  if (ftsAvailable) {
    try {
      await db.runAsync(`DELETE FROM doc_fts WHERE doc_id = ?`, id);
    } catch {
      /* fts optional */
    }
  }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export type SearchHit = { doc_id: string; block: number; snippet: string };

/**
 * expo-sqlite hands out one shared connection and `withTransactionAsync` is not
 * reentrant, so two overlapping writers fail with "cannot start a transaction
 * within a transaction" and then "cannot rollback - no transaction is active".
 * Every transaction goes through one chain instead.
 */
let writeChain: Promise<unknown> = Promise.resolve();

function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeChain.then(fn, fn);
  writeChain = run.catch(() => undefined);
  return run;
}

export async function indexDocumentText(id: string, entries: { block: number; body: string }[]) {
  if (!ftsAvailable) return;
  const db = await getDb();
  try {
    await db.runAsync(`DELETE FROM doc_fts WHERE doc_id = ?`, id);
    const stmt = await db.prepareAsync(`INSERT INTO doc_fts (doc_id, block, body) VALUES (?, ?, ?)`);
    try {
      await withWriteLock(() =>
        db.withTransactionAsync(async () => {
          for (const e of entries) await stmt.executeAsync(id, e.block, e.body);
        })
      );
    } finally {
      await stmt.finalizeAsync();
    }
  } catch {
    ftsAvailable = false;
  }
}

function ftsQuery(raw: string) {
  const terms = raw
    .toLowerCase()
    .replace(/["*()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (!terms.length) return null;
  return terms.map((t) => `"${t}"*`).join(' AND ');
}

export async function searchText(query: string, limit = 40): Promise<SearchHit[]> {
  if (!ftsAvailable) return [];
  const match = ftsQuery(query);
  if (!match) return [];
  const db = await getDb();
  try {
    return await db.getAllAsync<SearchHit>(
      `SELECT doc_id, CAST(block AS INTEGER) AS block,
              snippet(doc_fts, 2, '', '', '…', 14) AS snippet
       FROM doc_fts WHERE doc_fts MATCH ? ORDER BY rank LIMIT ?`,
      match,
      limit
    );
  } catch {
    return [];
  }
}

export async function searchDocuments(query: string): Promise<DocRow[]> {
  const db = await getDb();
  const like = `%${query.trim()}%`;
  return await db.getAllAsync<DocRow>(
    `SELECT * FROM documents WHERE archived = 0 AND (title LIKE ? OR author LIKE ?)
     ORDER BY COALESCE(last_read_at, added_at) DESC LIMIT 50`,
    like,
    like
  );
}

// ---------------------------------------------------------------------------
// Highlights
// ---------------------------------------------------------------------------

export async function addHighlight(docId: string, blockIndex: number, page: number, text: string) {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO highlights (doc_id, block_index, page, text, created_at) VALUES (?, ?, ?, ?, ?)`,
    docId,
    blockIndex,
    page,
    text.slice(0, 4000),
    Date.now()
  );
}

export async function removeHighlight(docId: string, blockIndex: number) {
  const db = await getDb();
  await db.runAsync(`DELETE FROM highlights WHERE doc_id = ? AND block_index = ?`, docId, blockIndex);
}

export async function listHighlights(docId: string): Promise<Highlight[]> {
  const db = await getDb();
  return await db.getAllAsync<Highlight>(
    `SELECT * FROM highlights WHERE doc_id = ? ORDER BY block_index ASC`,
    docId
  );
}

// ---------------------------------------------------------------------------
// Shelf + meta
// ---------------------------------------------------------------------------

export async function loadShelf(): Promise<ShelfRow[]> {
  const db = await getDb();
  return await db.getAllAsync<ShelfRow>(`SELECT * FROM shelf ORDER BY slot ASC`);
}

export async function saveShelf(rows: { doc_id: string; kind: ShelfKind }[]) {
  const db = await getDb();
  await withWriteLock(() =>
    db.withTransactionAsync(async () => {
      await db.runAsync(`DELETE FROM shelf`);
      for (let i = 0; i < rows.length; i++) {
        await db.runAsync(
          `INSERT INTO shelf (slot, doc_id, kind) VALUES (?, ?, ?)`,
          i,
          rows[i].doc_id,
          rows[i].kind
        );
      }
    })
  );
}

export async function getMeta(key: string): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string | null }>(
    `SELECT value FROM meta WHERE key = ?`,
    key
  );
  return row?.value ?? null;
}

export async function setMeta(key: string, value: string) {
  const db = await getDb();
  await db.runAsync(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`, key, value);
}

export async function getMetaNumber(key: string, fallback = 0): Promise<number> {
  const v = await getMeta(key);
  const n = v == null ? NaN : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

async function bumpMeta(key: string, delta: number) {
  const current = await getMetaNumber(key, 0);
  await setMeta(key, String(current + delta));
}

export async function countDocuments(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM documents WHERE archived = 0`
  );
  return row?.n ?? 0;
}
