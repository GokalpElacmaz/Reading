import * as DocumentPicker from 'expo-document-picker';
import * as Linking from 'expo-linking';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  finishExtraction,
  getDocument,
  getMeta,
  indexDocumentText,
  listDocuments,
  setDocStatus,
} from '../db';
import { usePdfEngine } from '../pdf/PdfEngine';
import { LAYOUT_VERSION, type ExtractedDoc } from '../pdf/types';
import {
  applyMathOcrEndpointOverride,
  mathOcrConfigured,
  mathOcrReachable,
  mathOcrService,
  resetMathOcrReachability,
  shouldRecognizeInlineMath,
} from '../math/ocr';
import { evictEquationCropMemory } from '../math/equationCrop';
import { createEquationRecognizer } from '../math/pageRecognition';
import {
  adoptIndexedRecognitions,
  applyRecognitions,
  blockAnchor,
  discardLegacyRecognitions,
  markRecognitionJobsPending,
  recognitionOutstanding,
  recordRecognition,
  runAnchor,
  type RecognitionAnchor,
} from '../math/results';
import {
  arxivTexFile,
  legacyArxivSourceFile,
  clearFigureCache,
  layoutFile,
  sourceFile,
  writeText,
} from '../storage/paths';
import {
  fetchSourceFiles,
  normalizeArxivId,
  type ArxivPaper,
  type SourceFile,
} from '../arxiv/api';
import { parseSource } from '../arxiv/source';
import { matchSourceToBlocks } from '../arxiv/match';
import { buildDocFromTex } from '../tex/document';
import {
  ingestFile,
  ingestFromUrl,
  ingestTexFiles,
  readLayout,
  readLayoutBlocks,
  titleFromFilename,
  type ImportOutcome,
} from './documents';
import { figureBus } from './figureBus';
import { encodeFailure } from './errors';

export type JobState = {
  phase: 'source' | 'text' | 'figures' | 'equations';
  page: number;
  total: number;
  /** True while the model is reading equations off the page, which is slow
   *  enough that the reader has to say so rather than just spin. */
  slow?: boolean;
  /**
   * Why no equation is being converted, when none is.
   *
   * Recognition used to stop here in silence: with the service asleep the pass
   * returned before its first request and the job was cleared, so the reader
   * showed a paper full of flattened glyphs and said nothing at all. There is
   * no way to tell that apart, from the outside, from an app that cannot
   * typeset mathematics — which is exactly what it looked like.
   */
  blocked?: 'offline' | 'unconfigured';
};

type LibraryApi = {
  /** Bumped whenever library data changes; screens refetch on it. */
  version: number;
  refresh(): void;
  importViaPicker(): Promise<ImportOutcome[]>;
  importTexViaPicker(): Promise<ImportOutcome | null>;
  ingest(uri: string, name: string): Promise<ImportOutcome>;
  ingestArxiv(paper: ArxivPaper): Promise<ImportOutcome>;
  ensureProcessed(docId: string): Promise<void>;
  retryEquations(docId: string): void;
  /** Retry a failed document extraction from scratch. */
  retryDocument(docId: string): void;
  /** Attach an arXiv LaTeX source to an existing PDF document and rebuild its reading view. */
  linkArxivSource(docId: string, arxivInput: string): Promise<{ ok: boolean; message: string }>;
  /** Immediately rerender and reverify one PDF equation at higher quality. */
  reevaluateEquation(docId: string, blockIndex: number): Promise<boolean>;
  jobs: Record<string, JobState>;
  /** Readable layouts already produced in this session. Published before
   * optional figures and equation recognition begin. */
  layouts: Record<string, ExtractedDoc>;
  lastImport: ImportOutcome | null;
  clearLastImport(): void;
};

const LibraryContext = createContext<LibraryApi | null>(null);

type StoredTexSource = { arxivId: string; files: SourceFile[] };

/** The author's LaTeX, if this document came from arXiv with its source. */
function readTexSource(docId: string): StoredTexSource | null {
  const file = arxivTexFile(docId);
  if (!file.exists) return null;
  try {
    const value = JSON.parse(file.textSync()) as StoredTexSource;
    return Array.isArray(value?.files) && value.files.length ? value : null;
  } catch {
    return null;
  }
}

/** A PDF layout was cached before the document's TeX source became available. */
function texLayoutOutstanding(docId: string, layout = readLayout(docId)) {
  return Boolean(layout && layout.source !== 'tex' && readTexSource(docId));
}

/**
 * The paper's arXiv number as an earlier version of the app recorded it. Those
 * documents stored a bag of equations rather than the submission, which is not
 * enough to build a reading view from — but the number is enough to fetch the
 * submission again, so a library that predates this pipeline upgrades itself
 * on the next pass rather than staying on the old one.
 */
function legacyArxivId(docId: string): string | null {
  const file = legacyArxivSourceFile(docId);
  if (!file.exists) return null;
  try {
    const value = JSON.parse(file.textSync()) as { arxivId?: unknown };
    return typeof value.arxivId === 'string' ? normalizeArxivId(value.arxivId) : null;
  } catch {
    return null;
  }
}

/**
 * The paper's arXiv number, from the PDF itself.
 *
 * A PDF shared out of Safari is the same paper as one added from the arXiv
 * screen, and its source is just as available — the app simply was not told
 * where it came from. The stamp in the margin says. The engine reads it off
 * the raw text layer and only in the stamp's own shape: the extracted prose
 * is no place to look, because an abstract that cites "[arXiv:1206.4916]"
 * names somebody else's paper.
 */
function stampedArxivId(found: { arxivId?: string | null } | null | undefined): string | null {
  return found?.arxivId ? normalizeArxivId(found.arxivId) : null;
}

/**
 * Fetch a submission and keep it beside the document. Returns null when arXiv
 * has no source for it — the author uploaded a PDF — or when the phone is not
 * on the network, in which case the PDF path still works.
 */
async function fetchAndStoreSource(docId: string, arxivId: string): Promise<SourceFile[] | null> {
  try {
    const files = await fetchSourceFiles(arxivId);
    if (!files?.length) return null;
    writeText(arxivTexFile(docId), JSON.stringify({ arxivId, files }));
    return files;
  } catch (e) {
    console.warn('[arxiv] source unavailable', String((e as any)?.message ?? e));
    return null;
  }
}

/**
 * The fallback tier: a document extracted from its PDF, whose arXiv source we
 * still hold. Matching the source's equations onto the detected maths blocks
 * gives the author's own LaTeX for most of them without a model.
 */
function applySourceEquations(doc: ExtractedDoc, files: SourceFile[]) {
  try {
    const parsed = parseSource(files.map((f) => f.text).join('\n'));
    if (!parsed.equations.length) return;
    const { matched } = matchSourceToBlocks(doc.blocks, parsed.equations, parsed.macros);
    doc.macros = parsed.macros;
    matched.forEach((tex, index) => {
      doc.blocks[index].latex = tex;
      doc.blocks[index].latexConfidence = 1;
      doc.blocks[index].latexFromSource = true;
    });
  } catch (e) {
    console.warn('[arxiv] could not apply source equations', String((e as any)?.message ?? e));
  }
}

type Pending =
  | { kind: 'block'; block: number; anchor: RecognitionAnchor }
  | { kind: 'run'; block: number; run: number; anchor: RecognitionAnchor };

/**
 * Notation still waiting to be turned into LaTeX, display equations first.
 * `service` is the recognition service's current fingerprint, if known: an
 * equation it has already rejected is not sent to it again.
 */
function pendingRecognition(docId: string, doc: ExtractedDoc, service: string | null) {
  const pending: Pending[] = [];
  // Display equations first, all of them, before any inline notation. They are
  // the ones the reader is waiting on — a paper's argument is carried by its
  // numbered equations — and interleaving the two meant equation (40) waited
  // behind three hundred inline fragments.
  const inline: Pending[] = [];
  doc.blocks.forEach((block, blockIndex) => {
    const anchor = block.latex ? null : blockAnchor(block);
    if (anchor && recognitionOutstanding(docId, anchor, service)) {
      pending.push({ kind: 'block', block: blockIndex, anchor });
    }
    block.runs?.forEach((run, runIndex) => {
      if (run.t !== 'math' || run.latex || !shouldRecognizeInlineMath(run.source)) return;
      const at = runAnchor(run);
      if (at && recognitionOutstanding(docId, at, service)) {
        inline.push({ kind: 'run', block: blockIndex, run: runIndex, anchor: at });
      }
    });
  });
  return pending.concat(inline);
}

function paddedRegion(
  region: { x: number; y: number; w: number; h: number },
  xFactor: number,
  yFactor: number,
  minY = 0
) {
  const dx = region.w * xFactor;
  // A percentage of a bad, one-row detection is still a bad crop. Display
  // fractions and aligned environments need an absolute minimum allowance in
  // page coordinates as well as proportional growth.
  const dy = Math.max(region.h * yFactor, minY);
  const x = Math.max(0, region.x - dx);
  const y = Math.max(0, region.y - dy);
  return {
    x,
    y,
    w: Math.min(1 - x, region.w + dx * 2),
    h: Math.min(1 - y, region.h + dy * 2),
  };
}

export function LibraryProvider({ children }: { children: React.ReactNode }) {
  const engine = usePdfEngine();
  const [version, setVersion] = useState(0);
  const [jobs, setJobs] = useState<Record<string, JobState>>({});
  const [layouts, setLayouts] = useState<Record<string, ExtractedDoc>>({});
  const [lastImport, setLastImport] = useState<ImportOutcome | null>(null);

  const queue = useRef<string[]>([]);
  const inflight = useRef(new Map<string, Promise<void>>()).current;
  const equationRechecks = useRef(new Map<string, Promise<boolean>>()).current;

  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  const setJob = useCallback((docId: string, state: JobState | null) => {
    setJobs((prev) => {
      if (!state) {
        if (!(docId in prev)) return prev;
        const next = { ...prev };
        delete next[docId];
        return next;
      }
      return { ...prev, [docId]: state };
    });
  }, []);

  /**
   * Turn one document into reflowable blocks.
   *
   * Two routes, and the first one is much the better: when arXiv gave us the
   * author's LaTeX the whole reading view is built from it — every equation is
   * the author's own, and the document is ready in a few tens of milliseconds.
   * Only a paper with no source is extracted from the rendered PDF, and only
   * then does anything have to be recognised.
   */
  const processDocument = useCallback(
    async (docId: string) => {
      const row = await getDocument(docId);
      if (!row) return;

      await setDocStatus(docId, 'processing');
      refresh();

      // Recognitions saved by block index refer to the layout on disk right
      // now. Anchor them to it before anything below can rewrite it.
      adoptIndexedRecognitions(docId, readLayoutBlocks(docId));

      // Resuming an interrupted import must not start over: re-extracting
      // would rewrite the layout and throw away every equation already
      // recognised. Reuse what is on disk and go straight to the notation.
      const existing = readLayout(docId);
      let source = readTexSource(docId);
      let doc: ExtractedDoc;

      // A cached PDF extraction must never outrank source that arrived later
      // (for example after an interrupted arXiv import). TeX is the primary
      // route whenever it exists; the cached PDF layout is only a fallback.
      if (existing && !source) {
        doc = existing;
      } else {
        let built: ExtractedDoc | null = null;
        // The submission already asked arXiv for, so the slower check after
        // extraction does not ask again for a paper that has no source.
        let asked: string | null = null;
        if (!source) {
          const known = legacyArxivId(docId);
          if (known) {
            asked = known;
            setJob(docId, { phase: 'source', page: 0, total: 0 });
            const files = await fetchAndStoreSource(docId, known);
            if (files) source = { arxivId: known, files };
          }
        }
        if (!source) {
          // Look at the margin before extracting. A stamped paper's reading
          // view comes from its source, and page one's text is all it takes to
          // know that — the whole-document extraction would be thrown away.
          let stamped: string | null = null;
          try {
            stamped = stampedArxivId(await engine.pageInfo(docId));
          } catch {
            stamped = null;
          }
          if (stamped && stamped !== asked) {
            asked = stamped;
            setJob(docId, { phase: 'source', page: 0, total: 0 });
            const files = await fetchAndStoreSource(docId, stamped);
            if (files) source = { arxivId: stamped, files };
          }
        }

        if (source) {
          setJob(docId, { phase: 'source', page: 0, total: 0 });
          // The page count is the one thing the source cannot tell us, and the
          // reader wants it for "original page". It is one open, not an
          // extraction, so a paper with source never pays for the slow path.
          let pageCount: number | undefined;
          try {
            pageCount = (await engine.pageInfo(docId)).pages;
          } catch {
            pageCount = undefined;
          }
          try {
            built = buildDocFromTex(source.files, { pageCount, title: row.title });
          } catch (e) {
            console.warn('[tex] could not build from source', String((e as any)?.message ?? e));
          }
        }

        if (!built) {
          setJob(docId, { phase: 'text', page: 0, total: 0 });
          let extracted = existing;
          if (!extracted) {
            try {
              extracted = await engine.extract(docId, ({ page, total }) =>
                setJob(docId, { phase: 'text', page, total })
              );
              // The engine is a separately installed script. If it is not the
              // one this reader was built with, every layout it writes is
              // rejected on load, and the reader would wait for ever on a
              // layout that never becomes readable. Say so instead.
              if (extracted.version !== LAYOUT_VERSION) {
                throw new Error(
                  `the installed PDF engine writes layout ${extracted.version}; this reader reads ${LAYOUT_VERSION}`
                );
              }
            } catch (e: any) {
              await setDocStatus(docId, 'failed', encodeFailure('layout', e));
              setJob(docId, null);
              refresh();
              return;
            }
          }

          // A PDF shared out of Safari carries arXiv's own stamp in its margin,
          // so a paper the app was never told the provenance of can still be
          // read from its source rather than recognised from its pixels.
          let files = source?.files ?? null;
          if (!files) {
            const stamped = stampedArxivId(extracted);
            if (stamped && stamped !== asked) {
              setJob(docId, { phase: 'source', page: 0, total: 0 });
              files = await fetchAndStoreSource(docId, stamped);
            }
          }
          if (files && !source) {
            try {
              built = buildDocFromTex(files, { pageCount: extracted.pageCount, title: row.title });
            } catch (e) {
              console.warn('[tex] could not build from source', String((e as any)?.message ?? e));
            }
          }

          if (!built) {
            built = extracted;
            // A submission whose body would not build still holds its
            // equations, and matching them onto the extracted maths blocks is
            // exact where it lands — no model, no waiting.
            if (files) applySourceEquations(built, files);
          }
        }

        doc = built;
        if (doc.source === 'tex') doc.originalAvailable = sourceFile(docId).exists;
        // Block indexes can move whenever extraction improves. Old indexed
        // image files must not be displayed under a new figure block.
        clearFigureCache(docId);
        evictEquationCropMemory(docId);
        writeText(layoutFile(docId), JSON.stringify(doc));

        // Text is ready now. Publish it before indexing so database work can
        // never hold the reader on its opening screen.
        setLayouts((prev) => (prev[docId] === doc ? prev : { ...prev, [docId]: doc }));

        await indexDocumentText(
          docId,
          doc.blocks.map((b, i) => ({ block: i, body: b.s })).filter((e) => e.body.length > 24)
        );
      }

      discardLegacyRecognitions(doc);
      applyRecognitions(docId, doc);

      // Publish the document directly to readers before any optional visual
      // work starts. The JSON file is persistence; it must not be a live
      // synchronization boundary while equation results rewrite it.
      setLayouts((prev) => (prev[docId] === doc ? prev : { ...prev, [docId]: doc }));

      await finishExtraction(docId, {
        title: doc.title || row.title,
        author: doc.author,
        pageCount: doc.pageCount,
        charCount: doc.charCount,
        contentCharCount: doc.contentCharCount || doc.charCount,
        status: doc.scanned ? 'original' : 'ready',
      });
      refresh();

      // Everything below is recognition, and only a document with no source
      // ever needs it. One probe first: if nothing is listening — the usual
      // case on a phone whose Mac is asleep — the whole pass is skipped rather
      // than each equation waiting out its own timeout.
      if (readTexSource(docId)) {
        setJob(docId, null);
        refresh();
        return;
      }
      // What is outstanding by what is already known. A document whose every
      // equation is settled never waits on a probe.
      let outstanding = pendingRecognition(docId, doc, mathOcrService());
      if (!outstanding.length) {
        setJob(docId, null);
        refresh();
        return;
      }
      // One probe first: if nothing is listening — the usual case on a phone
      // whose Mac is asleep — the whole pass is skipped rather than each
      // equation waiting out its own timeout. The probe also reports the
      // service's policy, which decides whether an old rejection still stands.
      const reachable = mathOcrConfigured() && (await mathOcrReachable());
      const service = mathOcrService();
      outstanding = pendingRecognition(docId, doc, service);
      markRecognitionJobsPending(docId, outstanding.map((target) => target.anchor));
      if (!outstanding.length) {
        setJob(docId, null);
        refresh();
        return;
      }
      if (!reachable) {
        if (!mathOcrConfigured()) {
          // Equations are rendered directly from the PDF at full typographic
          // clarity on-device — no need to show an error pill when no optional
          // OCR server is configured.
          setJob(docId, null);
          refresh();
          return;
        }
        setJob(docId, {
          phase: 'equations',
          page: 0,
          total: outstanding.length,
          blocked: 'offline',
        });
        refresh();
        return;
      }

      const total = outstanding.length;
      const recognize = createEquationRecognizer(engine, docId, doc);
      for (let position = 0; position < outstanding.length; position++) {
        const target = outstanding[position];
        setJob(docId, { phase: 'equations', page: position + 1, total, slow: true });

        const block = doc.blocks[target.block];
        const run = target.kind === 'run' ? block.runs?.[target.run] : undefined;
        // A display equation and an inline run are framed differently: a run
        // is a few glyphs inside a sentence, so its context reaches further
        // sideways and less far up and down.
        const crop =
          target.kind === 'block'
            ? block.r && {
                page: block.p,
                region: block.r,
                text: block.raw,
                px: 800,
                quality: 0.82,
                context: paddedRegion(block.r, 0.01, 1.25, 0.025),
                contextPx: 960,
              }
            : run?.t === 'math' &&
              run.r &&
              run.p != null && {
                page: run.p,
                region: run.r,
                text: run.source,
                px: 480,
                quality: 0.9,
                context: paddedRegion(run.r, 0.45, 0.65),
                contextPx: 560,
              };
        if (!crop) continue;
        const label = target.kind === 'block' ? `block ${target.block}` : `inline ${target.block}:${target.run}`;
        try {
          console.info('[math] rendering', label, 'page', crop.page);
          const recognized = await recognize(crop, target.block, target.kind === 'run');
          if (!recognized?.verified) {
            recordRecognition(docId, target.anchor, {
              result: recognized ?? undefined,
              state: recognized?.verification?.action === 'retry' ? 'retryable' : 'rejected',
              error: recognized?.verification?.reason,
              service,
            });
            console.info('[math] rejected', label);
            continue;
          }
          const into = run?.t === 'math' ? run : block;
          into.latex = recognized.latex;
          into.latexConfidence = recognized.confidence;
          recordRecognition(docId, target.anchor, { result: recognized, state: 'verified', service });
          figureBus.emit(docId, target.block);
          console.info('[math] accepted', label);
        } catch (e) {
          const message = String((e as any)?.message ?? e);
          recordRecognition(docId, target.anchor, { state: 'retryable', error: message });
          console.warn('[math]', label, message);
        }
      }

      setJob(docId, null);
      refresh();
    },
    [engine, refresh, setJob]
  );

  const drain = useCallback(async () => {
    // A document can spend minutes waiting for each remote equation check.
    // That wait must not hold the whole library queue: start queued documents
    // independently. PdfEngine still serializes the brief WebView operations,
    // while network verification can overlap text extraction for another PDF.
    while (queue.current.length) {
      const docId = queue.current.shift()!;
      if (inflight.has(docId)) continue;
      const task = processDocument(docId)
        .catch(async (e) => {
          console.warn('[process] document', docId, String((e as any)?.message ?? e));
          await setDocStatus(docId, 'failed', encodeFailure('layout', e));
          setJob(docId, null);
          refresh();
        })
        .finally(() => inflight.delete(docId));
      inflight.set(docId, task);
    }
  }, [inflight, processDocument]);

  const enqueue = useCallback(
    (docId: string) => {
      if (!queue.current.includes(docId) && !inflight.has(docId)) queue.current.push(docId);
      void drain();
    },
    [drain, inflight]
  );

  /**
   * True when a document still has notation waiting to be typeset. Conversion
   * happens once, at import, and can take a long time — so it has to survive
   * being interrupted by a reload, a crash or the app being closed. Without
   * this an interrupted import leaves equations unconverted forever, because
   * `ensureProcessed` sees a layout on disk and returns.
   */
  const mathOutstanding = useCallback((docId: string) => {
    if (!mathOcrConfigured()) return false;
    if (readTexSource(docId)) return false;
    const doc = readLayout(docId);
    if (!doc) return false;
    return pendingRecognition(docId, doc, mathOcrService()).length > 0;
  }, []);

  const ensureProcessed = useCallback(
    async (docId: string) => {
      const layout = readLayout(docId);
      if (layout) {
        // Layout is done, but recognition may still be running or may have been
        // cut short. Make sure it is queued — then return immediately. Awaiting
        // the job here is what left a freshly added paper on a blank "opening"
        // screen for the whole ten minutes: the text is ready, and every
        // equation upgrades itself in place as its own result lands.
        if ((texLayoutOutstanding(docId, layout) || mathOutstanding(docId)) && !inflight.has(docId)) {
          queue.current = [docId, ...queue.current.filter((id) => id !== docId)];
          void drain();
        }
        return;
      }
      if (!inflight.has(docId)) {
        queue.current = [docId, ...queue.current.filter((id) => id !== docId)];
        void drain();
      }
      // The readable layout is committed before optional figures and OCR. Do
      // not make opening a book wait for a LAN model or hundreds of images.
      // Extraction time grows with the size and complexity of the PDF. A
      // fixed timeout made a healthy, still-running conversion look like a
      // failure in the reader. Keep waiting while the job is alive; the
      // processor records genuine extraction errors as `failed` below.
      while (true) {
        if (readLayout(docId)) return;
        const row = await getDocument(docId);
        if (row?.status === 'failed') return;
        await new Promise((r) => setTimeout(r, 120));
      }
    },
    [drain, inflight, mathOutstanding]
  );

  const retryEquations = useCallback(
    (docId: string) => {
      resetMathOcrReachability();
      queue.current = [docId, ...queue.current.filter((id) => id !== docId)];
      void drain();
    },
    [drain]
  );

  const retryDocument = useCallback(
    (docId: string) => {
      queue.current = [docId, ...queue.current.filter((id) => id !== docId)];
      void drain();
    },
    [drain]
  );

  const linkArxivSource = useCallback(
    async (docId: string, arxivInput: string): Promise<{ ok: boolean; message: string }> => {
      const id = normalizeArxivId(arxivInput);
      if (!id) return { ok: false, message: 'That does not look like an arXiv number.' };
      const files = await fetchAndStoreSource(docId, id);
      if (!files?.length) {
        return { ok: false, message: `arXiv has no LaTeX source for ${id}.` };
      }
      // Rebuild immediately from the author's LaTeX source.
      await processDocument(docId);
      return { ok: true, message: `Upgraded to author LaTeX (${id}).` };
    },
    [processDocument]
  );

  const ingest = useCallback(
    async (uri: string, name: string) => {
      const outcome = await ingestFile(uri, name);
      if (!outcome.alreadyHad) enqueue(outcome.id);
      refresh();
      setLastImport(outcome);
      return outcome;
    },
    [enqueue, refresh]
  );

  /**
   * Adding from arXiv gets us something a file never can: the author's own
   * LaTeX. Fetch it alongside the PDF and keep it next to the document — the
   * reading view is then built from the source itself, and every equation in
   * it is the author's, exactly as written. A paper with no source falls back
   * to reading the PDF and recognising its formulas, which is slower and less
   * certain but still never a picture.
   */
  const ingestArxiv = useCallback(
    async (paper: ArxivPaper) => {
      const outcome = await ingestFromUrl(paper.pdfUrl, `${paper.id}.pdf`, paper.title);
      let sourceAdded = false;
      // Content identity means a PDF first imported from Files can later be
      // recognized as the same paper when added from arXiv. Attach the newly
      // known source even though the PDF itself is not a new document.
      if (!readTexSource(outcome.id)) {
        try {
          const files = await fetchSourceFiles(paper.id);
          if (files?.length) {
            writeText(arxivTexFile(outcome.id), JSON.stringify({ arxivId: paper.id, files }));
            sourceAdded = true;
          }
        } catch (e) {
          // No source is not a failure: the PDF is extracted instead.
          console.warn('[arxiv] source unavailable', e);
        }
      }
      if (!outcome.alreadyHad || sourceAdded) {
        enqueue(outcome.id);
      }
      refresh();
      setLastImport(outcome);
      return outcome;
    },
    [enqueue, refresh]
  );

  const importViaPicker = useCallback(async () => {
    const result = await DocumentPicker.getDocumentAsync({
      type: 'application/pdf',
      multiple: true,
      copyToCacheDirectory: true,
    });
    if (result.canceled || !result.assets?.length) return [];
    const outcomes: ImportOutcome[] = [];
    const failures: string[] = [];
    for (const asset of result.assets) {
      try {
        outcomes.push(await ingest(asset.uri, asset.name || 'Document.pdf'));
      } catch (e) {
        console.warn('[import] failed', e);
        failures.push(`${asset.name || 'Document.pdf'}: ${String((e as any)?.message ?? e)}`);
      }
    }
    // Previously every native copy failure was swallowed here. The Add screen
    // then stayed put with no explanation, which looked like a dead upload
    // button. Successful files still import; if none did, show the real cause.
    if (!outcomes.length && failures.length) {
      throw new Error(failures.join('\n'));
    }
    return outcomes;
  }, [ingest]);

  const importTexViaPicker = useCallback(async () => {
    const result = await DocumentPicker.getDocumentAsync({
      // iOS commonly exposes .tex as public.data rather than a TeX or plain-
      // text MIME type. Filtering by MIME therefore greys out valid sources.
      // The importer validates both the .tex suffix and its contents after the
      // user chooses it.
      type: '*/*',
      multiple: true,
      copyToCacheDirectory: true,
    });
    if (result.canceled || !result.assets?.[0]) return null;
    const outcome = await ingestTexFiles(
      result.assets.map((asset) => ({ uri: asset.uri, name: asset.name || 'document.tex' }))
    );
    if (!outcome.alreadyHad) enqueue(outcome.id);
    refresh();
    setLastImport(outcome);
    return outcome;
  }, [enqueue, refresh]);

  const reevaluateEquation = useCallback(
    async (docId: string, blockIndex: number): Promise<boolean> => {
      const key = `${docId}:${blockIndex}`;
      const running = equationRechecks.get(key);
      if (running) return running;

      const task = (async () => {
        const doc = layouts[docId] ?? readLayout(docId);
        const block = doc?.blocks[blockIndex];
        // Author TeX is already the source of truth. Re-evaluation is only for
        // image recognition from PDFs.
        if (
          !doc ||
          readTexSource(docId) ||
          !block ||
          block.t !== 'math' ||
          block.latexFromSource ||
          !block.r
        ) {
          return false;
        }
        if (!mathOcrConfigured() || !(await mathOcrReachable())) {
          throw new Error('The equation recognizer is not reachable.');
        }

        // A manual correction gets more pixels and more surrounding context
        // than the background pass. PdfEngine serializes only the brief page
        // renders; this request does not wait behind the remaining OCR queue.
        const recognized = await createEquationRecognizer(engine, docId, doc)({
          page: block.p, region: block.r, text: block.raw, px: 1280, quality: 0.96,
          context: paddedRegion(block.r, 0.02, 2.0, 0.04), contextPx: 1280,
        }, blockIndex, false, true);
        if (!recognized) throw new Error('The equation could not be read.');

        // Always overwrite the old decision. If the stronger pass cannot
        // verify the old formula, keeping it on screen would preserve the very
        // answer the reader reported as wrong.
        const anchor = blockAnchor(block);
        if (anchor) {
          recordRecognition(docId, anchor, {
            result: recognized,
            state: recognized.verified ? 'verified' : recognized.verification?.action === 'retry' ? 'retryable' : 'rejected',
            error: recognized.verification?.reason,
            service: mathOcrService(),
          });
        }
        if (recognized.verified) {
          block.latex = recognized.latex;
          block.latexConfidence = recognized.confidence;
        } else {
          delete block.latex;
          delete block.latexConfidence;
        }
        figureBus.emit(docId, blockIndex);
        return recognized.verified;
      })().finally(() => equationRechecks.delete(key));

      equationRechecks.set(key, task);
      return task;
    },
    [engine, equationRechecks, layouts]
  );

  // Anything left half-processed by a previous launch.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const savedEndpoint = await getMeta('math_ocr_url').catch(() => null);
      if (savedEndpoint !== null) applyMathOcrEndpointOverride(savedEndpoint);
      const docs = await listDocuments();
      if (cancelled) return;
      // Whether an earlier rejection still stands depends on the service's
      // current policy, so ask it once before deciding what is outstanding.
      if (mathOcrConfigured()) await mathOcrReachable();
      if (cancelled) return;
      // Half-extracted documents, and documents whose notation was only
      // partly typeset before the app was closed. Conversion is a one-time
      // cost per paper, but it is a long one, so it has to be picked back up
      // rather than abandoned wherever it stopped.
      docs
        .filter(
          (d) =>
            d.status === 'pending' ||
            d.status === 'processing' ||
            texLayoutOutstanding(d.id) ||
            mathOutstanding(d.id)
        )
        .forEach((d) => enqueue(d.id));
    })();
    return () => {
      cancelled = true;
    };
  }, [enqueue, mathOutstanding]);

  // Share sheet / "Open in Reading".
  const handleUrl = useCallback(
    (url: string | null) => {
      if (!url || !url.startsWith('file://')) return;
      const name = decodeURIComponent(url.split('/').pop() || 'Document.pdf');
      ingest(url, name).catch((e) => console.warn('[share] failed', e));
    },
    [ingest]
  );

  useEffect(() => {
    Linking.getInitialURL().then(handleUrl).catch(() => undefined);
    const sub = Linking.addEventListener('url', ({ url }) => handleUrl(url));
    return () => sub.remove();
  }, [handleUrl]);

  const api = useMemo<LibraryApi>(
    () => ({
      version,
      refresh,
      importViaPicker,
      importTexViaPicker,
      ingest,
      ingestArxiv,
      ensureProcessed,
      retryEquations,
      retryDocument,
      linkArxivSource,
      reevaluateEquation,
      jobs,
      layouts,
      lastImport,
      clearLastImport: () => setLastImport(null),
    }),
    [ensureProcessed, importTexViaPicker, importViaPicker, ingest, ingestArxiv, jobs, lastImport, layouts, linkArxivSource, reevaluateEquation, refresh, retryDocument, retryEquations, version]
  );

  return <LibraryContext.Provider value={api}>{children}</LibraryContext.Provider>;
}

export function useLibrary(): LibraryApi {
  const ctx = useContext(LibraryContext);
  if (!ctx) throw new Error('useLibrary must be used inside LibraryProvider');
  return ctx;
}

export { titleFromFilename };
