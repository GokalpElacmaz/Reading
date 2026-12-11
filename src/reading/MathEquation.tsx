import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { figureBus } from '../library/figureBus';
import { installMathRenderer } from '../math/assets';
import {
  getCachedEquationCrop,
  loadEquationCrop,
  type CachedEquationCrop,
} from '../math/equationCrop';
import {
  equationRenderKey,
  getEquationRenderSize,
  saveEquationRenderSize,
} from '../math/renderCache';
import { blockAnchor, getRecognition, type RecognitionResult } from '../math/results';
import { usePdfEngine } from '../pdf/PdfEngine';
import type { Block } from '../pdf/types';
import { sourceFile } from '../storage/paths';
import { fonts, useTheme } from '../theme';

function separateTag(latex: string) {
  let number: string | null = null;
  const body = latex.replace(/\\tag\*?\s*\{([^{}]+)\}/g, (_whole, value: string) => {
    number = value.trim();
    return '';
  });
  return { body: body.trim(), number };
}

const SUPER: Record<string, string> = {
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4',
  '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  '⁺': '+', '⁻': '-', 'ⁿ': 'n',
};
const SUB: Record<string, string> = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4',
  '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
  '₊': '+', '₋': '-', 'ₐ': 'a', 'ₑ': 'e', 'ₕ': 'h',
  'ᵢ': 'i', 'ⱼ': 'j', 'ₖ': 'k', 'ₗ': 'l', 'ₘ': 'm',
  'ₙ': 'n', 'ₒ': 'o', 'ₚ': 'p', 'ᵣ': 'r', 'ₛ': 's',
  'ₜ': 't', 'ᵤ': 'u', 'ᵥ': 'v', 'ₓ': 'x',
};

/**
 * Fallback provisional KaTeX builder when no PDF source exists to crop from.
 */
export function provisionalLatex(source: string | undefined): string {
  let value = (source ?? '').trim();
  if (!value) return '';
  let number = '';
  value = value.replace(/\s*\(\s*([0-9]+(?:\.[0-9]+)?[a-z]?)\s*\)\s*$/i, (_all, n: string) => {
    number = n;
    return '';
  });
  value = value
    .replace(/[\u2070\u00b9\u00b2\u00b3\u2074-\u2079\u207a\u207b\u207f]+/g, (run) =>
      `^{${Array.from(run).map((c) => SUPER[c] ?? c).join('')}}`
    )
    .replace(/[\u2080-\u2089\u208a\u208b\u2090-\u209c\u1d62\u1d63\u1d64\u1d65\u2c7c]+/g, (run) =>
      `_{${Array.from(run).map((c) => SUB[c] ?? c).join('')}}`
    )
    .replace(/−/g, '-')
    .replace(/×/g, '\\times ')
    .replace(/·/g, '\\cdot ')
    .replace(/≤/g, '\\le ')
    .replace(/≥/g, '\\ge ')
    .replace(/≠/g, '\\ne ')
    .replace(/→/g, '\\to ')
    .replace(/∞/g, '\\infty ')
    .replace(/∑/g, '\\sum ')
    .replace(/∏/g, '\\prod ')
    .replace(/∫/g, '\\int ')
    .replace(/√/g, '\\sqrt{}')
    .replace(/Ω/g, '\\Omega ')
    .replace(/ω/g, '\\omega ')
    .replace(/μ/g, '\\mu ')
    .replace(/ρ/g, '\\rho ')
    .replace(/θ/g, '\\theta ')
    .replace(/φ/g, '\\phi ')
    .replace(/Φ/g, '\\Phi ')
    .replace(/Δ/g, '\\Delta ')
    .replace(/δ/g, '\\delta ')
    .replace(/χ/g, '\\chi ')
    .replace(/η/g, '\\eta ')
    .replace(/κ/g, '\\kappa ')
    .replace(/([%#&])/g, '\\$1')
    .trim();
  return number ? `${value}\\tag{${number}}` : value;
}

export function provisionalIsHonest(block: Block): boolean {
  if (block.latexFromSource) return true;
  return (block.rows ?? 1) <= 1;
}

function verifiedLatexFor(block: Block, stored: RecognitionResult | null): string {
  if (block.latexFromSource) return block.latex ?? '';
  if (stored?.verified && stored.latex) return stored.latex;
  return block.latex ?? '';
}

/**
 * A display equation, always crisp and legible — online or offline.
 *
 * 1. Author TeX (arXiv / local .tex) or verified OCR LaTeX → typeset via KaTeX.
 * 2. Any PDF equation without verified LaTeX (or when KaTeX fails, or when the
 *    reader chooses Original in the inspector) → on-demand, lossless,
 *    paper-matched PDF crop scaled to match the reader's chosen `Aa` type size,
 *    with horizontal scrolling for wide formulas so nothing is ever squished.
 * 3. Tap any equation to inspect (pinch-zoom, compare, copy LaTeX, recheck,
 *    or jump to the original page).
 */
export function MathEquation(props: {
  docId: string;
  index: number;
  block: Block;
  width: number;
  pageWidth: number;
  bodySize: number;
  fontSize: number;
  macros?: Record<string, string>;
  preferCrop?: boolean;
  onInspect?: (info: {
    latex: string;
    source: 'tex' | 'ocr' | 'pdf';
    equationNumber: string | null;
  }) => void;
  onLongPress?: () => void;
}) {
  const theme = useTheme();
  const engine = usePdfEngine();
  const web = useRef<WebView>(null);
  const [uri, setUri] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [stored, setStored] = useState(() => getRecognition(props.docId, blockAnchor(props.block)));
  const [verifiedLatex, setVerifiedLatex] = useState(() => verifiedLatexFor(props.block, stored));
  const [height, setHeight] = useState(Math.max(46, props.fontSize * 2.4));
  const [naturalWidth, setNaturalWidth] = useState(props.width);
  const [failed, setFailed] = useState(false);

  const canCrop = Boolean(props.block.r && sourceFile(props.docId).exists);
  const tint = useMemo(
    () => ({ bg: theme.paper, fg: theme.ink }),
    [theme.ink, theme.paper]
  );

  // If we have neither verified LaTeX nor a PDF to crop, fall back to honest
  // provisional LaTeX for single-row formulas.
  const activeLatex = verifiedLatex
    ? verifiedLatex
    : !canCrop && provisionalIsHonest(props.block)
      ? provisionalLatex(props.block.s || props.block.raw)
      : '';

  const useCrop = Boolean(
    canCrop && (props.preferCrop || !activeLatex || failed)
  );

  const mask = useMemo(
    () =>
      props.block.seed || props.block.forbid?.length
        ? { seed: props.block.seed, forbid: props.block.forbid }
        : undefined,
    [props.block.forbid, props.block.seed]
  );

  const [crop, setCrop] = useState<CachedEquationCrop | null>(() =>
    props.block.r
      ? getCachedEquationCrop(props.docId, props.block.p, props.block.r, tint, 1280, mask)
      : null
  );

  const tagged = separateTag(activeLatex);
  const storedNumber = stored?.number ?? null;
  const equationNumber = tagged.number ?? storedNumber;
  const viewportWidth = Math.max(120, props.width - (equationNumber ? 58 : 0));
  const renderKey = equationRenderKey(tagged.body, props.fontSize, viewportWidth);
  const overflows = naturalWidth > viewportWidth + 1;
  const renderedWidth = overflows ? naturalWidth + 24 : viewportWidth;
  const scrollTail = overflows ? Math.max(96, Math.round(viewportWidth * 0.35)) : 0;

  // Pick up background OCR upgrades or manual rechecks in place.
  useEffect(() => {
    const refresh = () => {
      const next = getRecognition(props.docId, blockAnchor(props.block));
      setStored(next);
      const value = verifiedLatexFor(props.block, next);
      setVerifiedLatex(value);
      if (value) setFailed(false);
    };
    refresh();
    return figureBus.on(props.docId, props.index, refresh);
  }, [props.block, props.block.latex, props.block.raw, props.block.s, props.docId, props.index]);

  // Load KaTeX WebView asset only when actually typesetting LaTeX.
  useEffect(() => {
    if (useCrop || !activeLatex) return;
    installMathRenderer().then(setUri).catch(() => setFailed(true));
  }, [activeLatex, useCrop]);

  // Lazy on-demand paper-matched crop render for PDF equations.
  useEffect(() => {
    if (!useCrop || !props.block.r) return;
    const cached = getCachedEquationCrop(props.docId, props.block.p, props.block.r, tint, 1280, mask);
    if (cached) {
      setCrop(cached);
      return;
    }
    let cancelled = false;
    void loadEquationCrop(engine, props.docId, props.block.p, props.block.r, tint, 1280, mask).then((res) => {
      if (!cancelled && res) setCrop(res);
    });
    return () => {
      cancelled = true;
    };
  }, [engine, mask, props.block.p, props.block.r, props.docId, tint, useCrop]);

  useEffect(() => {
    if (useCrop || !loaded || !tagged.body) return;
    web.current?.injectJavaScript(
      `window.draw(${JSON.stringify(tagged.body)},${JSON.stringify(theme.ink)},${props.fontSize},${Math.floor(
        viewportWidth
      )},${JSON.stringify(props.macros ?? {})});true;`
    );
  }, [loaded, props.fontSize, props.macros, tagged.body, theme.ink, useCrop, viewportWidth]);

  useEffect(() => {
    if (useCrop) return;
    setNaturalWidth(viewportWidth);
    const cached = getEquationRenderSize(props.docId, renderKey);
    if (cached) {
      setNaturalWidth(Math.max(viewportWidth, cached.width));
      setHeight(cached.height);
    }
  }, [props.docId, renderKey, tagged.body, useCrop, viewportWidth]);

  const openInspector = () => {
    const source: 'tex' | 'ocr' | 'pdf' = props.block.latexFromSource
      ? 'tex'
      : verifiedLatex
        ? 'ocr'
        : 'pdf';
    props.onInspect?.({
      latex: verifiedLatex,
      source,
      equationNumber,
    });
  };

  // ---- Route 1: Paper-matched on-device PDF equation crop -------------------
  if (useCrop) {
    if (!crop) {
      // Brief ~30ms stand-in while pdf.js renders the equation into PNG.
      return (
        <Pressable
          onPress={openInspector}
          onLongPress={props.onLongPress}
          delayLongPress={420}
        >
          <PlainEquation block={props.block} width={props.width} fontSize={props.fontSize} />
        </Pressable>
      );
    }

    const ptW = crop.w / crop.scale;
    const ptH = crop.h / crop.scale;
    const bodyPt = Math.max(7, props.bodySize || 10);
    // Match surrounding prose scale with a touch of breathing room for subscripts.
    const mag = (props.fontSize / bodyPt) * 1.04;
    const maxHeight = Math.max(460, props.width * 1.45);
    let displayW = Math.max(24, Math.round(ptW * mag));
    let displayH = Math.max(22, Math.round(ptH * mag));
    if (displayH > maxHeight) {
      const ratio = maxHeight / displayH;
      displayH = Math.round(maxHeight);
      displayW = Math.max(24, Math.round(displayW * ratio));
    }

    // Fit moderately wide equations (up to 1.48x column width) smoothly into
    // the reading column so phone readers see the entire formula — brackets,
    // roots, and equation number — without any right-edge cutoff. Only scroll
    // genuinely ultra-wide equations, and show a subtle swipe hint.
    const availW = Math.max(120, props.width - 4);
    if (displayW > availW && displayW <= availW * 1.48) {
      const fit = availW / displayW;
      displayW = Math.round(availW);
      displayH = Math.max(20, Math.round(displayH * fit));
    } else if (displayW > availW * 1.48) {
      const gentle = 0.86;
      displayW = Math.round(displayW * gentle);
      displayH = Math.max(22, Math.round(displayH * gentle));
    }

    const cropOverflows = displayW > availW + 2;
    const cropContentW = cropOverflows ? displayW + 28 : props.width;

    return (
      <View style={[styles.cropWrap, { width: props.width }]}>
        {cropOverflows ? (
          <>
            <ScrollView
              horizontal
              bounces={false}
              alwaysBounceHorizontal={false}
              directionalLockEnabled
              nestedScrollEnabled
              showsHorizontalScrollIndicator
              style={{ width: props.width }}
              contentContainerStyle={{
                width: cropContentW,
                paddingVertical: 6,
                paddingRight: 24,
                alignItems: 'center',
              }}
            >
              <Pressable
                onPress={openInspector}
                onLongPress={props.onLongPress}
                delayLongPress={420}
                accessible
                accessibilityRole="button"
                accessibilityLabel={props.block.s || props.block.raw || `Equation on page ${props.block.p}`}
                accessibilityHint="Tap to inspect or zoom this equation"
              >
                <Image
                  source={{ uri: crop.uri }}
                  style={{ width: displayW, height: displayH }}
                  resizeMode="contain"
                  fadeDuration={90}
                />
              </Pressable>
            </ScrollView>
            <Text style={[styles.scrollHint, { color: theme.inkFaint }]}>swipe →</Text>
          </>
        ) : (
          <Pressable
            onPress={openInspector}
            onLongPress={props.onLongPress}
            delayLongPress={420}
            style={styles.cropCenter}
            accessible
            accessibilityRole="button"
            accessibilityLabel={props.block.s || props.block.raw || `Equation on page ${props.block.p}`}
            accessibilityHint="Tap to inspect or zoom this equation"
          >
            <Image
              source={{ uri: crop.uri }}
              style={{ width: displayW, height: displayH }}
              resizeMode="contain"
              fadeDuration={90}
            />
          </Pressable>
        )}
      </View>
    );
  }

  // ---- Route 2: Plain fallback when no LaTeX and no backing PDF exist -------
  if (!activeLatex || !uri || failed) {
    return (
      <Pressable
        onPress={openInspector}
        onLongPress={props.onLongPress}
        delayLongPress={420}
      >
        <PlainEquation block={props.block} width={props.width} fontSize={props.fontSize} />
      </Pressable>
    );
  }

  // ---- Route 3: KaTeX native typesetting (author TeX or verified OCR) -------
  return (
    <View style={[styles.wrap, { width: props.width, height }]}>
      <View style={styles.equationRow}>
        <ScrollView
          horizontal
          bounces={false}
          alwaysBounceHorizontal={false}
          directionalLockEnabled
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={overflows}
          style={{ width: viewportWidth, height }}
          contentContainerStyle={{
            minWidth: viewportWidth,
            width: renderedWidth + scrollTail,
          }}
        >
          <Pressable
            style={{ width: renderedWidth, height }}
            onPress={openInspector}
            onLongPress={props.onLongPress}
            delayLongPress={420}
            accessible
            accessibilityRole="button"
            accessibilityLabel={props.block.s || tagged.body || 'Equation'}
            accessibilityHint="Tap to inspect this equation"
          >
            <WebView
              ref={web}
              source={{ uri }}
              originWhitelist={['*']}
              allowFileAccess
              allowFileAccessFromFileURLs
              allowingReadAccessToURL={uri.slice(0, uri.lastIndexOf('/') + 1)}
              scrollEnabled={false}
              pointerEvents="none"
              showsHorizontalScrollIndicator={false}
              showsVerticalScrollIndicator={false}
              onLoadEnd={() => setLoaded(true)}
              onMessage={({ nativeEvent }) => {
                try {
                  const message = JSON.parse(nativeEvent.data) as {
                    ok: boolean;
                    height?: number;
                    width?: number;
                  };
                  if (!message.ok) setFailed(true);
                  else {
                    if (message.height) {
                      setHeight(Math.max(40, Math.min(2400, Math.ceil(message.height))));
                    }
                    if (message.width) {
                      setNaturalWidth(Math.max(viewportWidth, Math.ceil(message.width)));
                    }
                    if (message.width && message.height) {
                      saveEquationRenderSize(props.docId, renderKey, {
                        width: Math.ceil(message.width),
                        height: Math.max(40, Math.min(2400, Math.ceil(message.height))),
                      });
                    }
                  }
                } catch {
                  setFailed(true);
                }
              }}
              style={[styles.web, { width: renderedWidth, height, backgroundColor: 'transparent' }]}
            />
          </Pressable>
        </ScrollView>
        {equationNumber ? (
          <Text style={[styles.number, { color: theme.inkFaint }]}>{equationNumber}</Text>
        ) : null}
      </View>
    </View>
  );
}

/**
 * Quiet text fallback while a crop renders or when no PDF/LaTeX is available.
 */
function PlainEquation({
  block,
  width,
  fontSize,
}: {
  block: Block;
  width: number;
  fontSize: number;
}) {
  const theme = useTheme();
  const body = (block.s || block.raw || '').trim();
  if (!body) return <View style={{ width, height: fontSize * 1.8 }} />;
  return (
    <View style={[styles.plainWrap, { width }]}>
      <Text
        style={[
          styles.plain,
          { color: theme.inkSoft, fontSize: fontSize * 0.94, lineHeight: fontSize * 1.5 },
        ]}
      >
        {body}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: 8, marginBottom: 20, overflow: 'visible' },
  cropWrap: { marginTop: 10, marginBottom: 22 },
  cropCenter: { alignItems: 'center', paddingVertical: 6 },
  scrollHint: {
    fontSize: 11,
    letterSpacing: 0.4,
    textAlign: 'right',
    marginTop: 2,
    opacity: 0.65,
  },
  equationRow: { flexDirection: 'row', alignItems: 'center' },
  number: { width: 58, paddingLeft: 6, fontFamily: fonts.serif, fontSize: 13, textAlign: 'right' },
  web: { opacity: 0.99 },
  plainWrap: { marginTop: 10, marginBottom: 20, alignItems: 'center' },
  plain: { fontFamily: fonts.serif, textAlign: 'center' },
});
