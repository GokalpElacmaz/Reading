import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { installEngine, type EngineFiles } from './engineAssets';
import type { Block, ExtractedDoc, ExtractProgress } from './types';
import { sourceFile } from '../storage/paths';

/**
 * A single hidden WebView runs pdf.js for the whole app. It holds one open
 * document at a time; everything (extraction, figures, original pages) is
 * serialised through it so memory stays flat.
 */

type Job = {
  parts: string[];
  resolve: (value: { payload: string; info: any }) => void;
  reject: (error: Error) => void;
  onProgress?: (p: ExtractProgress) => void;
};

export type PdfPageInfo = { pages: number; width: number; height: number };

export type PdfEngineApi = {
  ready: boolean;
  extract(docId: string, onProgress?: (p: ExtractProgress) => void): Promise<ExtractedDoc>;
  /** Page count and page box, without paying for a full extraction. */
  pageInfo(docId: string): Promise<PdfPageInfo>;
  renderRegion(
    docId: string,
    page: number,
    rect: { x: number; y: number; w: number; h: number },
    targetPx: number,
    quality?: number
  ): Promise<string>;
  renderPage(docId: string, page: number, targetPx: number): Promise<string>;
};

const EngineContext = createContext<PdfEngineApi | null>(null);

const TRANSFER_CHUNK = 180 * 1024;

export function PdfEngineProvider({ children }: { children: React.ReactNode }) {
  const [files, setFiles] = useState<EngineFiles | null>(null);
  const [ready, setReady] = useState(false);

  const webRef = useRef<WebView>(null);
  const jobs = useRef(new Map<number, Job>()).current;
  const nextId = useRef(1);
  const openKey = useRef<string | null>(null);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const readyWaiters = useRef<{ resolve: () => void; reject: (e: Error) => void }[]>([]);
  const readyRef = useRef(false);
  const fatal = useRef<Error | null>(null);

  useEffect(() => {
    installEngine()
      .then(setFiles)
      .catch((e) => {
        // Without the engine nothing can be read; fail loudly rather than
        // leaving every reader spinning on a promise that never settles.
        console.warn('[engine] install failed', e);
        fatal.current = new Error('the pdf engine could not start');
        readyWaiters.current.splice(0).forEach((w) => w.reject(fatal.current!));
      });
  }, []);

  const markReady = useCallback(() => {
    readyRef.current = true;
    fatal.current = null;
    setReady(true);
    readyWaiters.current.splice(0).forEach((w) => w.resolve());
  }, []);

  const waitReady = useCallback(() => {
    if (readyRef.current) return Promise.resolve();
    if (fatal.current) return Promise.reject(fatal.current);
    return new Promise<void>((resolve, reject) => readyWaiters.current.push({ resolve, reject }));
  }, []);

  const inject = useCallback((js: string) => {
    webRef.current?.injectJavaScript(js + '\ntrue;');
  }, []);

  const onMessage = useCallback(
    (event: { nativeEvent: { data: string } }) => {
      let msg: any;
      try {
        msg = JSON.parse(event.nativeEvent.data);
      } catch {
        return;
      }
      if (msg.k === 'ready') {
        openKey.current = null;
        markReady();
        return;
      }
      const job = jobs.get(msg.id);
      if (!job) return;
      switch (msg.k) {
        case 'progress':
          job.onProgress?.({ page: msg.page, total: msg.total });
          break;
        case 'res':
          job.parts[msg.i] = msg.s;
          break;
        case 'done':
          jobs.delete(msg.id);
          job.resolve({ payload: job.parts.join(''), info: msg });
          break;
        case 'error':
          jobs.delete(msg.id);
          job.reject(new Error(msg.m || 'engine error'));
          break;
      }
    },
    [jobs, markReady]
  );

  /** Send one command and wait for its `done`. */
  const call = useCallback(
    (
      build: (id: number) => string,
      onProgress?: (p: ExtractProgress) => void
    ): Promise<{ payload: string; info: any }> => {
      const id = nextId.current++;
      return new Promise((resolve, reject) => {
        jobs.set(id, { parts: [], resolve, reject, onProgress });
        inject(build(id));
      });
    },
    [inject, jobs]
  );

  /** Make sure `docId` is the document currently loaded in the engine. */
  const ensureOpen = useCallback(
    async (docId: string) => {
      await waitReady();
      const file = sourceFile(docId);
      if (!file.exists) throw new Error('source file is missing');
      const key = `${docId}:${file.size}`;
      if (openKey.current === key) return;

      const base64 = await file.base64();
      inject(`window.RE.begin(${JSON.stringify(key)})`);
      for (let i = 0; i < base64.length; i += TRANSFER_CHUNK) {
        inject(`window.RE.chunk(${JSON.stringify(key)},"${base64.substr(i, TRANSFER_CHUNK)}")`);
        // Let the UI breathe between chunks on large files.
        if (i + TRANSFER_CHUNK < base64.length) await new Promise((r) => setTimeout(r, 0));
      }
      await call((id) => `window.RE.open(${id},${JSON.stringify(key)})`);
      openKey.current = key;
    },
    [call, inject, waitReady]
  );

  /** Serialise everything — one document in flight at a time. */
  const enqueue = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.current.then(fn, fn);
    chain.current = run.catch(() => undefined);
    return run;
  }, []);

  const api = useMemo<PdfEngineApi>(
    () => ({
      ready,
      extract: (docId, onProgress) =>
        enqueue(async () => {
          await ensureOpen(docId);
          const { payload } = await call((id) => `window.RE.extract(${id})`, onProgress);
          const doc = JSON.parse(payload) as ExtractedDoc;
          return doc;
        }),
      pageInfo: (docId) =>
        enqueue(async () => {
          await ensureOpen(docId);
          const { payload } = await call((id) => `window.RE.info(${id})`);
          return JSON.parse(payload) as PdfPageInfo;
        }),
      renderRegion: (docId, page, rect, targetPx, quality) =>
        enqueue(async () => {
          await ensureOpen(docId);
          const { payload } = await call(
            (id) =>
              `window.RE.region(${id},${page},${rect.x},${rect.y},${rect.w},${rect.h},${Math.round(
                targetPx
              )},${quality ?? 0.72},1)`
          );
          return payload;
        }),
      renderPage: (docId, page, targetPx) =>
        enqueue(async () => {
          await ensureOpen(docId);
          const { payload } = await call(
            (id) => `window.RE.region(${id},${page},0,0,1,1,${Math.round(targetPx)},0.82,0)`
          );
          return payload;
        }),
    }),
    [call, ensureOpen, enqueue, ready]
  );

  const resetAfterCrash = useCallback(() => {
    readyRef.current = false;
    setReady(false);
    openKey.current = null;
    jobs.forEach((job) => job.reject(new Error('engine restarted')));
    jobs.clear();
    webRef.current?.reload();
  }, [jobs]);

  return (
    <EngineContext.Provider value={api}>
      {children}
      {files ? (
        <View style={styles.host} pointerEvents="none">
          <WebView
            ref={webRef}
            source={{ uri: files.htmlUri }}
            originWhitelist={['*']}
            allowFileAccess
            allowFileAccessFromFileURLs
            allowUniversalAccessFromFileURLs
            allowingReadAccessToURL={files.dirUri}
            javaScriptEnabled
            domStorageEnabled
            cacheEnabled={false}
            androidLayerType="software"
            onMessage={onMessage}
            onContentProcessDidTerminate={resetAfterCrash}
            onRenderProcessGone={resetAfterCrash}
            onError={(e) => console.warn('[engine] webview error', e.nativeEvent)}
            style={styles.web}
          />
        </View>
      ) : null}
    </EngineContext.Provider>
  );
}

export function usePdfEngine(): PdfEngineApi {
  const ctx = useContext(EngineContext);
  if (!ctx) throw new Error('usePdfEngine must be used inside PdfEngineProvider');
  return ctx;
}

/** Figures are rendered at roughly twice the column width. */
export function figureTargetPx(screenWidth: number) {
  return Math.min(1400, Math.round(screenWidth * 2.4));
}

export function isFigure(block: Block) {
  return block.t === 'figure' || block.t === 'math';
}

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: -2,
    top: -2,
    width: 1,
    height: 1,
    opacity: 0.01,
  },
  web: { width: 1, height: 1, backgroundColor: 'transparent' },
});
