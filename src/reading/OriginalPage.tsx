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

import { usePdfEngine } from '../pdf/PdfEngine';
import { pageCacheFile, writeBase64 } from '../storage/paths';
import { useTheme } from '../theme';

/**
 * The exact PDF page, one tap away. Sometimes the formatting *is* the
 * information: a table, a plate, the shape of an equation.
 */
export function OriginalPage({
  docId,
  page,
  pageCount,
  onClose,
}: {
  docId: string;
  page: number;
  pageCount: number;
  onClose: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const engine = usePdfEngine();
  const { width, height } = useWindowDimensions();

  const [current, setCurrent] = useState(page);
  const [uri, setUri] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => setCurrent(page), [page]);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    const cache = pageCacheFile(docId, current);
    if (cache.exists && cache.size > 0) {
      setUri(cache.uri);
      setLoading(false);
      return;
    }
    setUri(null);
    setLoading(true);
    (async () => {
      try {
        const base64 = await engine.renderPage(docId, current, Math.min(1600, width * 3));
        if (cancelled) return;
        writeBase64(cache, base64);
        setUri(cache.uri);
      } catch (e: any) {
        if (!cancelled) setError(String(e?.message ?? e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [current, docId, engine, width]);

  const viewport = useMemo(
    () => ({ width, height: height - insets.top - insets.bottom - 96 }),
    [height, insets.bottom, insets.top, width]
  );

  return (
    <Modal visible animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={[styles.root, { backgroundColor: theme.dark ? '#0B0A09' : '#2A2724' }]}>
        <View style={[styles.bar, { paddingTop: insets.top + 8 }]}>
          <Pressable onPress={onClose} hitSlop={12} style={styles.barButton}>
            <Text style={styles.barText}>Done</Text>
          </Pressable>
          <Text style={styles.barTitle}>
            Original · p. {current} of {pageCount}
          </Text>
          <View style={styles.barButton} />
        </View>

        <ScrollView
          key={current}
          style={{ flex: 1 }}
          contentContainerStyle={styles.pageWrap}
          maximumZoomScale={5}
          minimumZoomScale={1}
          bouncesZoom
          centerContent
          showsVerticalScrollIndicator={false}
          showsHorizontalScrollIndicator={false}
        >
          {uri ? (
            <Image
              source={{ uri }}
              style={{ width: viewport.width, height: viewport.height }}
              resizeMode="contain"
            />
          ) : (
            <View style={[styles.placeholder, viewport]}>
              {loading ? (
                <>
                  <ActivityIndicator color="#EEE8DD" />
                  <Text style={styles.hint}>rendering page {current}</Text>
                </>
              ) : (
                <Text style={styles.hint}>{error ?? 'could not render this page'}</Text>
              )}
            </View>
          )}
        </ScrollView>

        <View style={[styles.footer, { paddingBottom: insets.bottom + 12 }]}>
          <Pressable
            onPress={() => setCurrent((p) => Math.max(1, p - 1))}
            disabled={current <= 1}
            hitSlop={10}
            style={styles.step}
          >
            <Text style={[styles.stepText, current <= 1 && styles.stepDisabled]}>‹ Previous</Text>
          </Pressable>
          <Pressable
            onPress={() => setCurrent((p) => Math.min(pageCount, p + 1))}
            disabled={current >= pageCount}
            hitSlop={10}
            style={styles.step}
          >
            <Text style={[styles.stepText, current >= pageCount && styles.stepDisabled]}>Next ›</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingBottom: 12,
  },
  barButton: { minWidth: 56 },
  barText: { color: '#EEE8DD', fontSize: 16 },
  barTitle: { color: '#B9B1A5', fontSize: 13, letterSpacing: 0.3 },
  pageWrap: { flexGrow: 1, alignItems: 'center', justifyContent: 'center' },
  placeholder: { alignItems: 'center', justifyContent: 'center', gap: 12 },
  hint: { color: '#8E877C', fontSize: 13 },
  footer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 24,
    paddingTop: 12,
  },
  step: { paddingVertical: 6, paddingHorizontal: 8 },
  stepText: { color: '#EEE8DD', fontSize: 15 },
  stepDisabled: { color: '#5A544C' },
});
