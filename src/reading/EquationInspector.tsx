import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  getCachedEquationCrop,
  loadEquationCrop,
  type CachedEquationCrop,
} from '../math/equationCrop';
import { mathOcrConfigured } from '../math/ocr';
import { usePdfEngine } from '../pdf/PdfEngine';
import type { Block } from '../pdf/types';
import { sourceFile } from '../storage/paths';
import { fonts, useTheme } from '../theme';

/**
 * Clean, distraction-free equation loupe & inspector.
 *
 * Pinch-to-zoom the exact PDF print of any equation at ultra-high resolution,
 * toggle between PDF print and recognized LaTeX, copy LaTeX, trigger an OCR
 * recheck, or jump straight to the original PDF page.
 */
export function EquationInspector({
  docId,
  block,
  latex,
  source,
  equationNumber,
  hasOriginal,
  preferCrop,
  onTogglePreferCrop,
  onRecheck,
  onOpenPage,
  onShareDebug,
  onClose,
}: {
  docId: string;
  block: Block;
  latex: string;
  source: 'tex' | 'ocr' | 'pdf';
  equationNumber: string | null;
  hasOriginal: boolean;
  preferCrop: boolean;
  onTogglePreferCrop?: () => void;
  onRecheck?: () => Promise<boolean>;
  onOpenPage?: () => void;
  onShareDebug?: () => Promise<void>;
  onClose: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const engine = usePdfEngine();
  const { width } = useWindowDimensions();

  const canCrop = Boolean(block.r && sourceFile(docId).exists);
  const tint = useMemo(
    () => ({ bg: theme.raised, fg: theme.ink }),
    [theme.ink, theme.raised]
  );

  const mask = useMemo(
    () =>
      block.seed || block.forbid?.length
        ? { seed: block.seed, forbid: block.forbid }
        : undefined,
    [block.forbid, block.seed]
  );

  const [crop, setCrop] = useState<CachedEquationCrop | null>(() =>
    block.r ? getCachedEquationCrop(docId, block.p, block.r, tint, 1800, mask) : null
  );
  const [loadingCrop, setLoadingCrop] = useState(canCrop && !crop);
  const [rechecking, setRechecking] = useState(false);
  const [recheckMsg, setRecheckMsg] = useState<string | null>(null);
  const [showTex, setShowTex] = useState(false);

  useEffect(() => {
    if (!canCrop || !block.r) return;
    const hit = getCachedEquationCrop(docId, block.p, block.r, tint, 1800, mask);
    if (hit) {
      setCrop(hit);
      setLoadingCrop(false);
      return;
    }
    let cancelled = false;
    setLoadingCrop(true);
    void loadEquationCrop(engine, docId, block.p, block.r, tint, 1800, mask)
      .then((res) => {
        if (!cancelled && res) setCrop(res);
      })
      .finally(() => {
        if (!cancelled) setLoadingCrop(false);
      });
    return () => {
      cancelled = true;
    };
  }, [block.p, block.r, canCrop, docId, engine, mask, tint]);

  const handleRecheck = async () => {
    if (!onRecheck || rechecking) return;
    setRechecking(true);
    setRecheckMsg(null);
    try {
      const ok = await onRecheck();
      setRecheckMsg(ok ? 'Updated with verified LaTeX.' : 'Could not verify — keeping original print.');
    } catch (e: any) {
      setRecheckMsg(String(e?.message ?? 'Recognition server unreachable.'));
    } finally {
      setRechecking(false);
    }
  };

  const stageW = Math.max(200, width - 40);
  const stageH = 220;
  let imgW = stageW - 24;
  let imgH = stageH - 24;
  if (crop && crop.w > 0 && crop.h > 0) {
    const aspect = crop.w / crop.h;
    const maxW = stageW - 24;
    const maxH = stageH - 24;
    if (maxW / aspect <= maxH) {
      imgW = maxW;
      imgH = Math.max(36, Math.round(maxW / aspect));
    } else {
      imgH = maxH;
      imgW = Math.max(36, Math.round(maxH * aspect));
    }
  }

  const badge =
    source === 'tex'
      ? 'Author LaTeX'
      : source === 'ocr'
        ? 'Verified OCR LaTeX'
        : `PDF print · p. ${block.p}`;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={[styles.backdrop, { backgroundColor: theme.scrim }]} onPress={onClose} />
      <View
        style={[
          styles.sheet,
          {
            backgroundColor: theme.paper,
            borderColor: theme.line,
            paddingBottom: insets.bottom + 18,
          },
        ]}
      >
        <View style={[styles.grabber, { backgroundColor: theme.line }]} />

        <View style={styles.header}>
          <View>
            <Text style={[styles.kicker, { color: theme.inkFaint }]}>
              EQUATION{equationNumber ? ` (${equationNumber})` : ''}
            </Text>
            <Text style={[styles.subtitle, { color: theme.inkSoft }]}>{badge}</Text>
          </View>
          <Pressable onPress={onClose} hitSlop={12}>
            <Text style={[styles.close, { color: theme.accent }]}>Done</Text>
          </Pressable>
        </View>

        {canCrop ? (
          <View
            style={[
              styles.loupe,
              { backgroundColor: theme.raised, borderColor: theme.line, height: stageH },
            ]}
          >
            {loadingCrop ? (
              <ActivityIndicator color={theme.inkFaint} />
            ) : crop ? (
              <ScrollView
                style={{ width: stageW, height: stageH }}
                contentContainerStyle={styles.loupeContent}
                maximumZoomScale={4}
                minimumZoomScale={1}
                bouncesZoom
                centerContent
                showsHorizontalScrollIndicator={false}
                showsVerticalScrollIndicator={false}
              >
                <Image
                  source={{ uri: crop.uri }}
                  style={{ width: imgW, height: imgH }}
                  resizeMode="contain"
                />
              </ScrollView>
            ) : (
              <Text style={[styles.empty, { color: theme.inkFaint }]}>
                Could not crop equation from PDF.
              </Text>
            )}
            <Text style={[styles.pinchHint, { color: theme.inkFaint }]}>Pinch to zoom</Text>
          </View>
        ) : null}

        {latex ? (
          <View style={styles.texSection}>
            <Pressable
              onPress={() => setShowTex((v) => !v)}
              style={styles.texToggle}
              hitSlop={8}
            >
              <Text style={[styles.kicker, { color: theme.inkFaint }]}>
                {showTex ? 'HIDE LATEX SOURCE' : 'SHOW LATEX SOURCE (SELECT TO COPY)'}
              </Text>
            </Pressable>
            {showTex ? (
              <ScrollView
                style={[styles.texBox, { backgroundColor: theme.raised, borderColor: theme.line }]}
                contentContainerStyle={{ padding: 12 }}
              >
                <Text
                  selectable
                  style={[styles.texCode, { color: theme.ink, fontFamily: fonts.mono }]}
                >
                  {latex}
                </Text>
              </ScrollView>
            ) : null}
          </View>
        ) : null}

        {recheckMsg ? (
          <Text style={[styles.statusMsg, { color: theme.accent }]}>{recheckMsg}</Text>
        ) : null}

        <View style={styles.actions}>
          {source === 'ocr' && canCrop && onTogglePreferCrop ? (
            <Pressable
              onPress={onTogglePreferCrop}
              style={({ pressed }) => [
                styles.actionBtn,
                { backgroundColor: theme.raised, borderColor: theme.line, opacity: pressed ? 0.8 : 1 },
              ]}
            >
              <Text style={[styles.actionText, { color: theme.ink }]}>
                {preferCrop ? 'Show typeset LaTeX' : 'Show original PDF print'}
              </Text>
            </Pressable>
          ) : null}

          {onRecheck && source !== 'tex' && mathOcrConfigured() ? (
            <Pressable
              onPress={handleRecheck}
              disabled={rechecking}
              style={({ pressed }) => [
                styles.actionBtn,
                { backgroundColor: theme.raised, borderColor: theme.line, opacity: pressed ? 0.8 : 1 },
              ]}
            >
              {rechecking ? (
                <ActivityIndicator size="small" color={theme.accent} />
              ) : (
                <Text style={[styles.actionText, { color: theme.ink }]}>
                  {source === 'ocr' ? 'Recheck with OCR' : 'Recognize to LaTeX'}
                </Text>
              )}
            </Pressable>
          ) : null}

          {hasOriginal && onOpenPage ? (
            <Pressable
              onPress={() => {
                onClose();
                onOpenPage();
              }}
              style={({ pressed }) => [
                styles.actionBtn,
                { backgroundColor: theme.ink, borderColor: theme.ink, opacity: pressed ? 0.85 : 1 },
              ]}
            >
              <Text style={[styles.actionText, { color: theme.paper }]}>
                View original page p. {block.p}
              </Text>
            </Pressable>
          ) : null}

          {onShareDebug ? (
            <Pressable
              onPress={() => {
                setRecheckMsg(null);
                void onShareDebug().catch((e) => setRecheckMsg(String(e?.message ?? e)));
              }}
              style={({ pressed }) => [
                styles.actionBtn,
                { backgroundColor: theme.raised, borderColor: theme.line, opacity: pressed ? 0.8 : 1 },
              ]}
            >
              <Text style={[styles.actionText, { color: theme.inkSoft }]}>
                Share PDF + output (.zip)
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingTop: 10,
    gap: 14,
  },
  grabber: { width: 38, height: 4, borderRadius: 2, alignSelf: 'center', marginBottom: 4 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  kicker: { fontSize: 10.5, letterSpacing: 1.4, fontWeight: '700' },
  subtitle: { fontSize: 13.5, marginTop: 2 },
  close: { fontSize: 15, fontWeight: '600' },
  loupe: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  loupeContent: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
  },
  pinchHint: {
    position: 'absolute',
    right: 10,
    bottom: 7,
    fontSize: 10.5,
    letterSpacing: 0.3,
  },
  empty: { fontSize: 13 },
  texSection: { gap: 8 },
  texToggle: { paddingVertical: 2 },
  texBox: {
    maxHeight: 120,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  texCode: { fontSize: 12, lineHeight: 18 },
  statusMsg: { fontSize: 13 },
  actions: { gap: 8, marginTop: 2 },
  actionBtn: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 13,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 46,
  },
  actionText: { fontSize: 14.5, fontWeight: '600' },
});
