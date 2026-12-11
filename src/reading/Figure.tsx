import React, { useEffect, useState } from 'react';
import { Image, Pressable, StyleSheet, View } from 'react-native';

import { figureBus } from '../library/figureBus';
import { usePdfEngine } from '../pdf/PdfEngine';
import { FIGURE_RENDER_PX, type Block } from '../pdf/types';
import { figureFile, sourceFile, writeBase64 } from '../storage/paths';
import { useTheme } from '../theme';

/**
 * A real picture: a diagram, a plot, a plate. Something with no textual form,
 * which therefore has to come through as a slice of the original page.
 *
 * Equations do not come here. A formula has a textual form — LaTeX — and the
 * reader always uses it; see `MathEquation`.
 *
 * The slice is cropped to its ink by the engine, so what arrives is the figure
 * with no column margin around it, drawn at the same visual scale as the prose
 * it sits in: a figure set in 10pt type, read at 19pt, wants 1.9× its printed
 * size.
 */
export function Figure({
  docId,
  index,
  block,
  width,
  pageWidth,
  bodySize,
  fontSize,
  onPress,
}: {
  docId: string;
  index: number;
  block: Block;
  width: number;
  pageWidth: number;
  bodySize: number;
  fontSize: number;
  /** Unused here; present so a maths block and a figure share one call site. */
  macros?: Record<string, string>;
  onPress?: () => void;
}) {
  const theme = useTheme();
  const engine = usePdfEngine();
  const [uri, setUri] = useState<string | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    const check = () => {
      const file = figureFile(docId, index);
      if (file.exists && file.size > 0) {
        setUri(file.uri);
        return true;
      }
      return false;
    };
    if (check()) return;
    const unsubscribe = figureBus.on(docId, index, check);
    let cancelled = false;
    if (block.r && sourceFile(docId).exists) {
      void engine
        .renderRegion(docId, block.p, block.r, FIGURE_RENDER_PX, 0.84)
        .then((base64) => {
          if (cancelled) return;
          const file = figureFile(docId, index);
          writeBase64(file, base64);
          setUri(file.uri);
          figureBus.emit(docId, index);
        })
        .catch((error) => console.warn('[figure] render failed', docId, index, error));
    }
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [block.p, block.r, docId, engine, index]);

  useEffect(() => {
    if (!uri) return;
    let cancelled = false;
    Image.getSize(
      uri,
      (w, h) => {
        if (!cancelled && w > 0 && h > 0) setNatural({ w, h });
      },
      () => undefined
    );
    return () => {
      cancelled = true;
    };
  }, [uri]);

  const fallbackAspect = block.a && block.a > 0.05 && block.a < 40 ? block.a : 1.4;
  const aspect = natural ? natural.w / natural.h : fallbackAspect;

  let boxWidth = width;
  if (natural && block.r && pageWidth > 0 && bodySize > 0) {
    // How many PDF points of ink survived the crop, and how big that should be
    // at the reader's type size.
    const pxPerPoint = FIGURE_RENDER_PX / Math.max(1, block.r.w * pageWidth);
    const inkPoints = natural.w / pxPerPoint;
    const scaled = inkPoints * (fontSize / bodySize);
    boxWidth = Math.max(width * 0.3, Math.min(width, scaled));
  }
  const height = Math.min(boxWidth / aspect, width * 1.6);

  if (!uri) {
    return (
      <View style={styles.wrap}>
        <View
          style={[
            styles.frame,
            {
              width: Math.min(width, boxWidth),
              height: Math.max(80, Math.min(height, width * 0.7)),
              backgroundColor: theme.raised,
              borderColor: theme.line,
            },
          ]}
        />
      </View>
    );
  }

  return (
    <Pressable onPress={onPress} style={styles.wrap}>
      <View
        style={[
          styles.frame,
          {
            width: boxWidth,
            height,
            backgroundColor: theme.dark ? '#F5F2EA' : '#FFFFFF',
            borderColor: theme.line,
          },
        ]}
      >
        <Image
          key={uri}
          source={{ uri }}
          style={{ width: boxWidth, height }}
          resizeMode="contain"
          fadeDuration={140}
        />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: 8, marginBottom: 20, alignItems: 'center' },
  frame: {
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
