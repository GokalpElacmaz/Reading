import React, { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { installMathRenderer } from '../math/assets';
import {
  equationRenderKey,
  getEquationRenderSize,
  saveEquationRenderSize,
} from '../math/renderCache';
import { blockAnchor, getRecognition, type RecognitionResult } from '../math/results';
import { figureBus } from '../library/figureBus';
import type { Block } from '../pdf/types';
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
 * PDF text is structurally incomplete, but it is good enough for a typeset
 * placeholder while image recognition runs. Keeping this in KaTeX avoids the
 * visibly different Georgia/Unicode equation that used to appear first.
 *
 * Only ever call this on a block that `provisionalIsHonest` allows. See there.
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

/**
 * Whether the flattened glyphs of this block may stand in as typeset maths.
 *
 * They may when the page set the formula on one baseline, because then `raw`
 * is the equation read left to right. They may not when it took several: a
 * fraction arrives as its numerator, then the line carrying the "=", then its
 * denominator, and concatenating those gives `2Z 1 Z² + Z + 4 c = , Λ = − .
 * (4) Lˆ 2 Lˆ²`. KaTeX accepts that — it is syntactically fine — and sets it
 * confidently as `2Z1Z² + Z + 4c =, Λ = −.(4)L^`, which is not the author's
 * equation and does not announce itself as anything other than one. The same
 * class of silent failure as the layout-version drift: everything parses,
 * nothing is right.
 *
 * Set as plain characters instead, the reader can see it is a stand-in.
 */
export function provisionalIsHonest(block: Block): boolean {
  if (block.latexFromSource) return true;
  return (block.rows ?? 1) <= 1;
}

function provisionalFor(block: Block): string {
  return provisionalIsHonest(block) ? provisionalLatex(block.s || block.raw) : '';
}

/**
 * What to typeset: the author's LaTeX where the block has it, a verified
 * recognition, or the page's own glyphs while neither exists.
 */
function latexFor(block: Block, stored: RecognitionResult | null): string {
  if (block.latexFromSource) return block.latex ?? provisionalFor(block);
  if (stored?.verified) return stored.latex;
  return block.latex ?? provisionalFor(block);
}

/**
 * A display equation, set as type.
 *
 * There is deliberately no picture here. A slice of the original page is a
 * photograph of a formula: it cannot be resized with the rest of the text, it
 * is unreadable at a phone's column width unless it is scaled by guesswork,
 * and it arrives minutes after the prose does, so the paper reads as a column
 * of empty grey boxes while the conversion grinds. Every equation the reader
 * shows is LaTeX — the author's own where arXiv had the source, recognised
 * where it did not.
 *
 * Until the verified LaTeX lands, the glyphs the page set stand in its place —
 * unshapely, but every symbol is there and it wraps. It is replaced in place
 * the moment recognition finishes.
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
  onPress?: () => Promise<boolean> | boolean | void;
  onLongPress?: () => void;
}) {
  const theme = useTheme();
  const web = useRef<WebView>(null);
  const [uri, setUri] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [stored, setStored] = useState(() => getRecognition(props.docId, blockAnchor(props.block)));
  const [latex, setLatex] = useState(() => latexFor(props.block, stored));
  const [height, setHeight] = useState(Math.max(46, props.fontSize * 2.4));
  const [naturalWidth, setNaturalWidth] = useState(props.width);
  const [failed, setFailed] = useState(false);
  const [recheck, setRecheck] = useState<'idle' | 'checking' | 'rejected'>('idle');
  const tagged = separateTag(latex);
  const storedNumber = stored?.number ?? null;
  const equationNumber = tagged.number ?? storedNumber;
  const viewportWidth = Math.max(120, props.width - (equationNumber ? 58 : 0));
  const renderKey = equationRenderKey(tagged.body, props.fontSize, viewportWidth);
  // WebKit reports fractional glyph bounds while React Native lays the
  // WebView out in device pixels. Keep a small protected tail so the last
  // glyph is never exactly on (or fractionally beyond) the clipping edge.
  const overflows = naturalWidth > viewportWidth + 1;
  const renderedWidth = overflows ? naturalWidth + 24 : viewportWidth;
  // Give a wide formula plenty of runway past its final glyph. Stopping with
  // the last symbol pinned to the phone's edge makes dense source equations
  // difficult to inspect and can look like clipping even when nothing is
  // technically cut off.
  const scrollTail = overflows ? Math.max(120, Math.round(viewportWidth * 0.4)) : 0;

  useEffect(() => {
    installMathRenderer().then(setUri).catch(() => setFailed(true));
  }, []);

  // Recognition fills equations in one at a time and can run for a long while
  // over a paper with no source. Each one upgrades itself in place as its own
  // result lands, rather than the document waiting for all of them.
  useEffect(() => {
    const refresh = () => {
      // The block in hand is the reader's layout. Re-reading the whole
      // doc.json here, once per equation row, was a full parse of the
      // document for every formula that scrolled into view.
      const next = getRecognition(props.docId, blockAnchor(props.block));
      setStored(next);
      const value = latexFor(props.block, next);
      setLatex(value);
      if (value) {
        setFailed(false);
      }
    };
    // A row may mount after its equation finished while it was off-screen.
    refresh();
    return figureBus.on(props.docId, props.index, refresh);
  }, [props.block, props.block.latex, props.block.raw, props.block.s, props.docId, props.index]);

  useEffect(() => {
    if (!loaded) return;
    web.current?.injectJavaScript(
      // Authors define their own shorthand (\be, \boldell, \oneover). When an
      // equation comes from arXiv source it is written in those terms, so the
      // definitions have to travel with it or KaTeX cannot read it.
      `window.draw(${JSON.stringify(tagged.body)},${JSON.stringify(theme.ink)},${props.fontSize},${Math.floor(
        viewportWidth
      )},${JSON.stringify(props.macros ?? {})});true;`
    );
  }, [loaded, props.fontSize, props.macros, tagged.body, theme.ink, viewportWidth]);

  useEffect(() => {
    setNaturalWidth(viewportWidth);
    const cached = getEquationRenderSize(props.docId, renderKey);
    if (cached) {
      setNaturalWidth(Math.max(viewportWidth, cached.width));
      setHeight(cached.height);
    }
  }, [props.docId, renderKey, tagged.body, viewportWidth]);

  const requestRecheck = async () => {
    if (!props.onPress || recheck === 'checking') return;
    setRecheck('checking');
    try {
      const accepted = await props.onPress();
      setRecheck(accepted === false ? 'rejected' : 'idle');
      if (accepted === false) setTimeout(() => setRecheck('idle'), 2600);
    } catch {
      setRecheck('rejected');
      setTimeout(() => setRecheck('idle'), 2600);
    }
  };

  if (failed && latex) {
    return (
      <Pressable onPress={requestRecheck} onLongPress={props.onLongPress} delayLongPress={450}>
        {recheck !== 'idle' ? (
          <Text style={[styles.fallbackRecheck, { color: theme.inkFaint }]}>
            {recheck === 'checking' ? 'rechecking equation…' : 'could not verify a correction'}
          </Text>
        ) : null}
        <PlainEquation block={props.block} width={props.width} fontSize={props.fontSize} />
      </Pressable>
    );
  }

  // No LaTeX for this one — recognition has not reached it yet, is not
  // configured, or would not commit to what it read. Show the characters the
  // page itself set. An empty row waiting for a result that may never arrive
  // is indistinguishable from an equation the app failed to render, and it is
  // what "the equations aren't rendered" looks like from the outside.
  if (!latex || !uri) {
    return <PlainEquation block={props.block} width={props.width} fontSize={props.fontSize} />;
  }

  return (
    <View style={[styles.wrap, { width: props.width, height }]}>
      {recheck !== 'idle' ? (
        <Text style={[styles.recheck, { color: theme.inkFaint }]}>
          {recheck === 'checking' ? 'rechecking equation…' : 'could not verify a correction'}
        </Text>
      ) : null}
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
            onPress={requestRecheck}
            onLongPress={props.onLongPress}
            delayLongPress={450}
            accessible
            accessibilityRole={props.onPress ? 'button' : 'text'}
            accessibilityLabel={latex ? props.block.s || tagged.body : 'Equation being converted'}
            accessibilityHint={props.onPress ? 'Rechecks and corrects this equation' : undefined}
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
 * The equation as characters: `(∂_t-Δ)^s u(x,t) = f(u(x,t))`. Not typesetting,
 * but every symbol is there and it wraps, which is more than a grey box does.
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
  if (!body) return <View style={{ width, height: fontSize }} />;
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
  equationRow: { flexDirection: 'row', alignItems: 'center' },
  number: { width: 58, paddingLeft: 6, fontFamily: fonts.serif, fontSize: 13, textAlign: 'right' },
  recheck: { position: 'absolute', top: -10, left: 8, zIndex: 2, fontSize: 11 },
  fallbackRecheck: { textAlign: 'center', fontSize: 11 },
  web: { opacity: 0.99 },
  plainWrap: { marginTop: 10, marginBottom: 20, alignItems: 'center' },
  plain: { fontFamily: fonts.serif, textAlign: 'center' },
});
