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
  kind: string;
  timer: ReturnType<typeof setTimeout>;
  touch: () => void;
  resolve: (value: { payload: string; info: any }) => void;
  reject: (error: Error) => void;
  onProgress?: (p: ExtractProgress) => void;
};

export type PdfPageInfo = {
  pages: number;
  width: number;
  height: number;
  /** The submission number from arXiv's margin stamp, when page one has one. */
  arxivId?: string | null;
};

export type EquationCropResult = {
  base64: string;
  w: number;
  h: number;
  scale: number;
};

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
  /** Render a paper-matched, lossless PNG crop of an equation with exact PDF point scale. */
  renderEquationCrop(
    docId: string,
    page: number,
    rect: { x: number; y: number; w: number; h: number },
    targetPx: number,
    tint: { bg: string; fg: string },
    mask?: {
      seed?: { x: number; y: number; w: number; h: number };
      forbid?: Array<{ x: number; y: number; w: number; h: number }>;
    }
  ): Promise<EquationCropResult>;
  renderPage(docId: string, page: number, targetPx: number): Promise<string>;
};

const EngineContext = createContext<PdfEngineApi | null>(null);

// 135 KiB becomes exactly 180 KiB of base64. Only one native chunk and one
// encoded string exist in React Native at a time, regardless of PDF size.
const TRANSFER_BYTES = 135 * 1024;
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const hasB = i + 1 < bytes.length;
    const hasC = i + 2 < bytes.length;
    const b = hasB ? bytes[i + 1] : 0;
    const c = hasC ? bytes[i + 2] : 0;
    const value = (a << 16) | (b << 8) | c;
    out +=
      BASE64[(value >> 18) & 63] +
      BASE64[(value >> 12) & 63] +
      (hasB ? BASE64[(value >> 6) & 63] : '=') +
      (hasC ? BASE64[value & 63] : '=');
  }
  return out;
}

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

  const rejectAll = useCallback(
    (error: Error) => {
      readyRef.current = false;
      setReady(false);
      openKey.current = null;
      jobs.forEach((job) => {
        clearTimeout(job.timer);
        job.reject(error);
      });
      jobs.clear();
      readyWaiters.current.splice(0).forEach((waiter) => waiter.reject(error));
    },
    [jobs]
  );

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
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        const index = readyWaiters.current.indexOf(waiter);
        if (index >= 0) readyWaiters.current.splice(index, 1);
        reject(new Error('PDF engine did not become ready within 30 seconds'));
      }, 30_000);
      readyWaiters.current.push(waiter);
    });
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
          job.touch();
          job.onProgress?.({ page: msg.page, total: msg.total });
          break;
        case 'res':
          job.touch();
          job.parts[msg.i] = msg.s;
          break;
        case 'done':
          clearTimeout(job.timer);
          jobs.delete(msg.id);
          job.resolve({ payload: job.parts.join(''), info: msg });
          break;
        case 'error':
          clearTimeout(job.timer);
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
      kind: string,
      build: (id: number) => string,
      onProgress?: (p: ExtractProgress) => void,
      inactivityMs = 90_000
    ): Promise<{ payload: string; info: any }> => {
      const id = nextId.current++;
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout>;
        const touch = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            jobs.delete(id);
            reject(new Error(`PDF engine ${kind} timed out after ${Math.round(inactivityMs / 1000)} seconds`));
            rejectAll(new Error(`PDF engine stopped responding during ${kind}`));
            webRef.current?.reload();
          }, inactivityMs);
          const job = jobs.get(id);
          if (job) job.timer = timer;
        };
        timer = setTimeout(() => undefined, inactivityMs);
        jobs.set(id, { parts: [], kind, timer, touch, resolve, reject, onProgress });
        touch();
        inject(build(id));
      });
    },
    [inject, jobs, rejectAll]
  );

  /** Make sure `docId` is the document currently loaded in the engine. */
  const ensureOpen = useCallback(
    async (docId: string) => {
      await waitReady();
      const file = sourceFile(docId);
      if (!file.exists) throw new Error('source file is missing');
      const key = `${docId}:${file.size}`;
      if (openKey.current === key) return;

      inject(`window.RE.begin(${JSON.stringify(key)})`);
      const handle = file.open();
      try {
        while ((handle.offset ?? 0) < file.size) {
          const bytes = handle.readBytes(Math.min(TRANSFER_BYTES, file.size - (handle.offset ?? 0)));
          inject(`window.RE.chunk(${JSON.stringify(key)},"${encodeBase64(bytes)}")`);
          // Let the UI and native bridge drain before reading the next chunk.
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      } finally {
        handle.close();
      }
      await call('open', (id) => `window.RE.open(${id},${JSON.stringify(key)})`);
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
          const { payload } = await call('extract', (id) => `window.RE.extract(${id})`, onProgress);
          const doc = JSON.parse(payload) as ExtractedDoc;
          return doc;
        }),
      pageInfo: (docId) =>
        enqueue(async () => {
          await ensureOpen(docId);
          const { payload } = await call('page info', (id) => `window.RE.info(${id})`);
          return JSON.parse(payload) as PdfPageInfo;
        }),
      renderRegion: (docId, page, rect, targetPx, quality) =>
        enqueue(async () => {
          await ensureOpen(docId);
          const { payload } = await call(
            'region render',
            (id) =>
              `window.RE.region(${id},${page},${rect.x},${rect.y},${rect.w},${rect.h},${Math.round(
                targetPx
              )},${quality ?? 0.72},1)`
          );
          return payload;
        }),
      renderEquationCrop: (docId, page, rect, targetPx, tint, mask) =>
        enqueue(async () => {
          await ensureOpen(docId);
          const seedArg = mask?.seed ? JSON.stringify(mask.seed) : 'null';
          const forbidArg = mask?.forbid?.length ? JSON.stringify(mask.forbid) : 'null';
          const { payload, info } = await call(
            'equation crop',
            (id) =>
              `window.RE.region(${id},${page},${rect.x},${rect.y},${rect.w},${rect.h},${Math.round(
                targetPx
              )},1,1,0.08,"png",${JSON.stringify(tint.bg)},${JSON.stringify(tint.fg)},${seedArg},${forbidArg})`
          );
          return {
            base64: payload,
            w: Number(info?.w) || 0,
            h: Number(info?.h) || 0,
            scale: Number(info?.scale) || 1,
          };
        }),
      renderPage: (docId, page, targetPx) =>
        enqueue(async () => {
          await ensureOpen(docId);
          const { payload } = await call(
            'page render',
            (id) => `window.RE.region(${id},${page},0,0,1,1,${Math.round(targetPx)},0.82,0)`
          );
          return payload;
        }),
    }),
    [call, ensureOpen, enqueue, ready]
  );

  const resetAfterCrash = useCallback(() => {
    rejectAll(new Error('PDF engine restarted'));
    webRef.current?.reload();
  }, [rejectAll]);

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
            onError={(e) => {
              console.warn('[engine] webview error', e.nativeEvent);
              resetAfterCrash();
            }}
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
