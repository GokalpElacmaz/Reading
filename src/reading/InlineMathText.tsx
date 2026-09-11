import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { TextStyle } from 'react-native';
import { Text, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { figureBus } from '../library/figureBus';
import { readLayout } from '../library/documents';
import { installMathRenderer } from '../math/assets';
import { getRecognition } from '../math/results';
import type { Block, InlineRun } from '../pdf/types';

function renderRuns(runs: InlineRun[]) {
  return runs.map((run) => {
    if (run.t === 'text') return run;
    if (run.latex) return { ...run, latex: run.latex };
    // No LaTeX for this run — either it was never worth recognising (these
    // short symbols are the characters extracted directly from the PDF, and
    // are intentionally not sent to OCR), or its recognition has not landed.
    // Either way it is set as those characters. An empty maths run renders as
    // nothing at all, which takes the symbol out of the middle of the
    // sentence and is far worse than the flattened form of it.
    return { t: 'text' as const, s: run.source };
  });
}

export function InlineMathText(props: {
  docId: string; index: number; block: Block; width: number;
  fontSize: number; lineHeight: number; fontFamily?: TextStyle['fontFamily']; color: string;
  macros?: Record<string, string>;
  onHeight?: (height: number) => void;
}) {
  const web = useRef<WebView>(null);
  const [uri, setUri] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [runs, setRuns] = useState(props.block.runs ?? []);
  const [height, setHeight] = useState(props.lineHeight * 2);
  const payload = useMemo(() => renderRuns(runs), [runs]);

  useEffect(() => { installMathRenderer().then(setUri).catch(() => undefined); }, []);
  useEffect(() => {
    const refresh = () => {
      const next = readLayout(props.docId)?.blocks[props.index]?.runs;
      if (next) {
        setRuns(
          next.map((run, runIndex) => {
            if (run.t !== 'math' || run.latex) return run;
            const stored = getRecognition(props.docId, props.index, runIndex);
            return stored?.verified
              ? { ...run, latex: stored.latex, latexConfidence: stored.confidence }
              : run;
          })
        );
      }
    };
    // Pick up results completed while this virtualized row was off-screen,
    // then continue receiving each newly verified inline equation.
    refresh();
    return figureBus.on(props.docId, props.index, refresh);
  }, [props.docId, props.index]);
  useEffect(() => {
    if (!loaded || !uri) return;
    web.current?.injectJavaScript(
      `window.drawRich(${JSON.stringify(payload)},${JSON.stringify(props.color)},${props.fontSize},${Math.floor(props.width)},${props.lineHeight},${JSON.stringify(props.fontFamily || 'Georgia')},${JSON.stringify(props.macros ?? {})});true;`
    );
  }, [loaded, payload, props.color, props.fontFamily, props.fontSize, props.lineHeight, props.macros, props.width, uri]);

  if (!uri) {
    return (
      <Text
        style={{
          width: props.width,
          minHeight: props.lineHeight,
          color: props.color,
          fontFamily: props.fontFamily,
          fontSize: props.fontSize,
          lineHeight: props.lineHeight,
        }}
      >
        {runs.map((run) => ('s' in run ? run.s : run.source)).join('')}
      </Text>
    );
  }
  return (
    <View pointerEvents="none" style={{ width: props.width, height, overflow: 'visible' }}>
      <WebView
        ref={web}
        source={{ uri }}
        originWhitelist={['*']}
        allowFileAccess
        allowFileAccessFromFileURLs
        allowingReadAccessToURL={uri.slice(0, uri.lastIndexOf('/') + 1)}
        scrollEnabled={false}
        onLoadEnd={() => setLoaded(true)}
        onMessage={({ nativeEvent }) => {
          try {
            const value = JSON.parse(nativeEvent.data) as { ok: boolean; height?: number };
            if (value.ok && value.height) {
              const next = Math.min(2400, Math.ceil(value.height));
              setHeight(next);
              props.onHeight?.(next);
            }
          } catch { /* retain estimated height */ }
        }}
        style={{ width: props.width, height, backgroundColor: 'transparent', opacity: 0.99 }}
      />
    </View>
  );
}
