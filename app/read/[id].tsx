import * as Haptics from 'expo-haptics';
import { useKeepAwake } from 'expo-keep-awake';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ViewToken,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  addHighlight,
  addReadingTime,
  getDocument,
  getMeta,
  listHighlights,
  markFinished,
  removeHighlight,
  savePosition,
  setMeta,
  type DocRow,
  type Highlight,
} from '../../src/db';
import { readLayout } from '../../src/library/documents';
import { decodeFailure } from '../../src/library/errors';
import { useLibrary, type JobState } from '../../src/library/LibraryProvider';
import type { Block, ExtractedDoc } from '../../src/pdf/types';
import { ContentsSheet } from '../../src/reading/ContentsSheet';
import { EquationInspector } from '../../src/reading/EquationInspector';
import { Figure } from '../../src/reading/Figure';
import { InlineMathText } from '../../src/reading/InlineMathText';
import { MathEquation } from '../../src/reading/MathEquation';
import { OriginalPage } from '../../src/reading/OriginalPage';
import { depthForGap, ReEntry } from '../../src/reading/ReEntry';
import { SwitchSheet } from '../../src/reading/SwitchSheet';
import { shareDebugBundle } from '../../src/storage/debugExport';
import {
  baseSize,
  buildLayout,
  buildSections,
  CODE_PADDING,
  PAGE_PADDING,
  styleFor,
} from '../../src/reading/typography';
import {
  DEFAULT_SIZE_INDEX,
  READING_SIZES,
  fonts,
  usePreferences,
  useTheme,
  type AppearanceMode,
} from '../../src/theme';
import { minutesLeft } from '../../src/util/time';

const SAVE_DEBOUNCE = 700;
const TIME_FLUSH = 30_000;

function KeepAwakeGuard() {
  useKeepAwake();
  return null;
}

function jobLabel(job: JobState | undefined): string | null {
  if (!job) return null;
  switch (job.phase) {
    case 'source':
      return 'reading the author’s LaTeX';
    case 'text':
      return job.total ? `reading the pdf · page ${job.page} of ${job.total}` : 'reading the pdf';
    case 'figures':
      return null;
    case 'equations':
      if (job.blocked === 'offline') {
        return `OCR server offline · equations shown from PDF`;
      }
      if (job.blocked === 'unconfigured') return null;
      return `upgrading equations to LaTeX · ${job.page} of ${job.total}`;
  }
}

type InspectedEquation = {
  index: number;
  block: Block;
  latex: string;
  source: 'tex' | 'ocr' | 'pdf';
  equationNumber: string | null;
};

const APPEARANCE_OPTIONS: { id: AppearanceMode; label: string; swatch: string; border: string }[] = [
  { id: 'system', label: 'Auto', swatch: '#E8E3DA', border: '#928A7D' },
  { id: 'light', label: 'Paper', swatch: '#FBF9F5', border: '#D7CFC1' },
  { id: 'sepia', label: 'Sepia', swatch: '#F4ECD8', border: '#C9B896' },
  { id: 'dark', label: 'Night', swatch: '#131210', border: '#46413B' },
];

export default function ReadScreen() {
  const { id, block } = useLocalSearchParams<{ id: string; block?: string }>();
  const docId = String(id);
  const jumpTo = block != null && block !== '' ? Number(block) : NaN;
  const router = useRouter();
  const theme = useTheme();
  const { appearance, setAppearance, keepAwake, setKeepAwake } = usePreferences();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const library = useLibrary();

  const [doc, setDoc] = useState<DocRow | null>(null);
  const [layout, setLayout] = useState<ExtractedDoc | null>(null);
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [sizeIndex, setSizeIndex] = useState(DEFAULT_SIZE_INDEX);
  const [phase, setPhase] = useState<'loading' | 'reentry' | 'reading' | 'failed'>('loading');
  const [startIndex, setStartIndex] = useState(0);
  const [topBlock, setTopBlock] = useState(0);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [sizePicker, setSizePicker] = useState(false);
  const [showSwitch, setShowSwitch] = useState(false);
  const [contentsTab, setContentsTab] = useState<'contents' | 'marks' | 'find' | null>(null);
  const [originalPage, setOriginalPage] = useState<number | null>(null);
  const [inspectedEq, setInspectedEq] = useState<InspectedEquation | null>(null);
  const [preferCropMap, setPreferCropMap] = useState<Record<number, boolean>>({});
  const [returnAnchor, setReturnAnchor] = useState<{ index: number; page: number } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [dismissedJobBanner, setDismissedJobBanner] = useState(false);

  const listRef = useRef<FlatList<Block>>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionStart = useRef<number | null>(null);
  const chromeAnim = useRef(new Animated.Value(1)).current;

  const libraryRef = useRef(library);
  libraryRef.current = library;

  const contentWidth = width - PAGE_PADDING * 2;
  const blocks = layout?.blocks ?? [];
  const job = library.jobs[docId];
  const hasOriginal = layout?.originalAvailable !== false;

  const metrics = useMemo(
    () => buildLayout(blocks, contentWidth, sizeIndex),
    [blocks, contentWidth, sizeIndex]
  );
  const sections = useMemo(() => buildSections(blocks), [blocks]);
  const highlighted = useMemo(
    () => new Set(highlights.map((h) => h.block_index)),
    [highlights]
  );

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);

  // ---- load -----------------------------------------------------------------

  useEffect(() => {
    let cancelled = false;
    setDismissedJobBanner(false);
    setReturnAnchor(null);
    (async () => {
      const stored = await getMeta('reading_size');
      if (!cancelled && stored != null) {
        const n = Number(stored);
        if (Number.isFinite(n)) setSizeIndex(Math.max(0, Math.min(READING_SIZES.length - 1, n)));
      }

      const row = await getDocument(docId);
      if (cancelled) return;
      setDoc(row);
      if (!row) {
        setPhase('failed');
        return;
      }

      let extracted = libraryRef.current.layouts[docId] ?? readLayout(docId);
      if (!extracted) {
        await libraryRef.current.ensureProcessed(docId);
        if (cancelled) return;
        extracted = libraryRef.current.layouts[docId] ?? readLayout(docId);
      } else {
        void libraryRef.current.ensureProcessed(docId);
      }
      if (cancelled) return;

      if (!extracted) {
        setPhase('failed');
        return;
      }

      setLayout(extracted);
      const wanted = Number.isFinite(jumpTo) ? jumpTo : row.pos_block;
      const start = Math.max(0, Math.min(wanted, extracted.blocks.length - 1));
      setStartIndex(start);
      setTopBlock(start);
      const depth = Number.isFinite(jumpTo) ? 'none' : depthForGap(row.last_read_at);
      setPhase(depth === 'none' ? 'reading' : 'reentry');

      const [fresh, marks] = await Promise.all([getDocument(docId), listHighlights(docId)]);
      if (cancelled) return;
      if (fresh) setDoc(fresh);
      setHighlights(marks);
    })();
    return () => {
      cancelled = true;
    };
  }, [docId, jumpTo]);

  // Keep layout synced when background processing or arXiv source linking produces a new layout.
  useEffect(() => {
    const published = library.layouts[docId];
    if (!published) return;
    if (phase === 'loading') {
      let cancelled = false;
      setLayout(published);
      const wanted = Number.isFinite(jumpTo) ? jumpTo : doc?.pos_block ?? 0;
      const start = Math.max(0, Math.min(wanted, published.blocks.length - 1));
      setStartIndex(start);
      setTopBlock(start);
      const depth = Number.isFinite(jumpTo) ? 'none' : depthForGap(doc?.last_read_at ?? null);
      setPhase(doc && depth !== 'none' ? 'reentry' : 'reading');
      (async () => {
        const row = await getDocument(docId);
        if (!row || cancelled) return;
        const marks = await listHighlights(docId);
        if (cancelled) return;
        setDoc(row);
        setHighlights(marks);
      })();
      return () => {
        cancelled = true;
      };
    }
    if (published !== layout) {
      setLayout(published);
    }
  }, [doc, docId, jumpTo, layout, library.layouts, phase]);

  // A scanned PDF has no text worth reflowing — go straight to the real pages.
  useEffect(() => {
    if (phase === 'reading' && hasOriginal && layout?.scanned && originalPage == null) {
      setOriginalPage(Math.max(1, doc?.pos_page ?? 1));
    }
  }, [doc?.pos_page, hasOriginal, layout?.scanned, originalPage, phase]);

  // ---- position + time ------------------------------------------------------

  const flushPosition = useCallback(
    (index: number) => {
      if (!layout || !doc) return;
      const b = layout.blocks[index];
      savePosition(docId, {
        block: index,
        page: b?.p ?? 1,
        section: sections[index] ?? null,
        charsRead: layout.offsets[index] ?? 0,
      }).catch(() => undefined);
    },
    [doc, docId, layout, sections]
  );

  const schedulePositionSave = useCallback(
    (index: number) => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => flushPosition(index), SAVE_DEBOUNCE);
    },
    [flushPosition]
  );

  const flushTime = useCallback(() => {
    if (sessionStart.current == null) return;
    const elapsed = Date.now() - sessionStart.current;
    sessionStart.current = Date.now();
    if (elapsed > 1000) addReadingTime(docId, elapsed).catch(() => undefined);
  }, [docId]);

  useFocusEffect(
    useCallback(() => {
      sessionStart.current = Date.now();
      const timer = setInterval(flushTime, TIME_FLUSH);
      return () => {
        clearInterval(timer);
        flushTime();
        sessionStart.current = null;
        if (saveTimer.current) clearTimeout(saveTimer.current);
        libraryRef.current.refresh();
      };
    }, [flushTime])
  );

  const onViewable = useRef(({ viewableItems }: { viewableItems: ViewToken[] }) => {
    const first = viewableItems.find((v) => v.index != null);
    if (first?.index == null) return;
    setTopBlock(first.index);
  }).current;

  useEffect(() => {
    if (phase === 'reading') schedulePositionSave(topBlock);
  }, [phase, schedulePositionSave, topBlock]);

  // ---- navigation helpers ---------------------------------------------------

  const jumpToBlock = useCallback(
    (targetIndex: number, recordReturn = true) => {
      if (!blocks.length) return;
      const clamped = Math.max(0, Math.min(targetIndex, blocks.length - 1));
      if (recordReturn && Math.abs(clamped - topBlock) >= 5) {
        setReturnAnchor({ index: topBlock, page: blocks[topBlock]?.p ?? 1 });
      }
      setTopBlock(clamped);
      listRef.current?.scrollToIndex({ index: clamped, animated: false, viewPosition: 0 });
    },
    [blocks, topBlock]
  );

  const jumpToPage = useCallback(
    (page: number) => {
      if (!blocks.length) return;
      let target = blocks.findIndex((b) => b.p >= page);
      if (target < 0) target = blocks.length - 1;
      jumpToBlock(target, true);
    },
    [blocks, jumpToBlock]
  );

  // ---- chrome ---------------------------------------------------------------

  const setChrome = useCallback(
    (visible: boolean) => {
      setChromeVisible(visible);
      if (!visible) setSizePicker(false);
      Animated.timing(chromeAnim, {
        toValue: visible ? 1 : 0,
        duration: 160,
        useNativeDriver: true,
      }).start();
    },
    [chromeAnim]
  );

  const toggleChrome = useCallback(() => setChrome(!chromeVisible), [chromeVisible, setChrome]);

  const changeSize = useCallback((index: number) => {
    setSizeIndex(index);
    setMeta('reading_size', String(index)).catch(() => undefined);
  }, []);

  const toggleHighlight = useCallback(
    async (index: number, b: Block) => {
      if (b.t === 'figure' || b.t === 'math') return;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      if (highlighted.has(index)) {
        await removeHighlight(docId, index);
        showToast('Mark removed');
      } else {
        await addHighlight(docId, index, b.p, b.s);
        showToast('Passage marked');
      }
      setHighlights(await listHighlights(docId));
    },
    [docId, highlighted, showToast]
  );

  // ---- rendering ------------------------------------------------------------

  const renderItem = useCallback(
    ({ item, index }: { item: Block; index: number }) => {
      if (item.t === 'math') {
        return (
          <MathEquation
            docId={docId}
            index={index}
            block={item}
            width={contentWidth}
            pageWidth={layout?.pageWidth ?? 612}
            bodySize={layout?.bodySize ?? 10}
            fontSize={baseSize(sizeIndex)}
            macros={layout?.macros}
            preferCrop={!!preferCropMap[index]}
            onInspect={(info) => {
              Haptics.selectionAsync().catch(() => undefined);
              setInspectedEq({ index, block: item, ...info });
            }}
            onLongPress={hasOriginal ? () => setOriginalPage(item.p) : undefined}
          />
        );
      }
      if (item.t === 'figure') {
        return (
          <Figure
            docId={docId}
            index={index}
            block={item}
            width={contentWidth}
            pageWidth={layout?.pageWidth ?? 612}
            bodySize={layout?.bodySize ?? 10}
            fontSize={baseSize(sizeIndex)}
            onPress={hasOriginal ? () => setOriginalPage(item.p) : undefined}
          />
        );
      }
      const s = styleFor(item, sizeIndex);
      const isMarked = highlighted.has(index);

      if (item.t === 'code') {
        return (
          <View style={{ marginTop: s.marginTop, marginBottom: s.marginBottom }}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={[styles.code, { backgroundColor: theme.raised, borderColor: theme.line }]}
              contentContainerStyle={{ padding: CODE_PADDING }}
            >
              <Text
                selectable
                style={{
                  fontFamily: s.fontFamily,
                  fontSize: s.fontSize,
                  lineHeight: s.lineHeight,
                  color: theme.inkSoft,
                }}
              >
                {item.s}
              </Text>
            </ScrollView>
          </View>
        );
      }

      const markedStyle = isMarked
        ? {
            backgroundColor: theme.accentSoft,
            borderLeftWidth: 2.5,
            borderLeftColor: theme.accent,
            borderRadius: 6,
            paddingLeft: s.paddingLeft + 10,
            paddingRight: 8,
            paddingVertical: 5,
            marginHorizontal: -10,
          }
        : { paddingLeft: s.paddingLeft };

      return (
        <Pressable
          onPress={toggleChrome}
          onLongPress={() => toggleHighlight(index, item)}
          delayLongPress={300}
          style={[
            {
              marginTop: s.marginTop,
              marginBottom: s.marginBottom,
            },
            markedStyle,
          ]}
        >
          {item.runs?.some((run) => run.t === 'math') ? (
            <InlineMathText
              docId={docId}
              index={index}
              block={item}
              width={contentWidth - s.paddingLeft - (isMarked ? 8 : 0)}
              fontSize={s.fontSize}
              lineHeight={s.lineHeight}
              fontFamily={s.fontFamily}
              macros={layout?.macros}
              color={s.faint ? theme.inkFaint : theme.ink}
            />
          ) : (
            <Text
              style={{
                fontSize: s.fontSize,
                lineHeight: s.lineHeight,
                fontFamily: s.fontFamily,
                fontWeight: s.fontWeight,
                fontStyle: s.fontStyle,
                color: s.faint ? theme.inkFaint : theme.ink,
              }}
            >
              {item.s}
            </Text>
          )}
        </Pressable>
      );
    },
    [
      contentWidth,
      docId,
      hasOriginal,
      highlighted,
      layout?.bodySize,
      layout?.macros,
      layout?.pageWidth,
      preferCropMap,
      sizeIndex,
      theme,
      toggleChrome,
      toggleHighlight,
    ]
  );

  const getItemLayout = useCallback(
    (_: unknown, index: number) => ({
      length: metrics.heights[index] ?? 60,
      offset: metrics.offsets[index] ?? 0,
      index,
    }),
    [metrics]
  );

  const progress = layout?.contentCharCount
    ? Math.min(1, (layout.offsets[topBlock] ?? 0) / layout.contentCharCount)
    : 0;
  const pct = Math.round(progress * 100);
  const remainingMin = layout?.contentCharCount
    ? minutesLeft(Math.max(0, layout.contentCharCount - (layout.offsets[topBlock] ?? 0)))
    : null;
  const currentPage = blocks[topBlock]?.p ?? doc?.pos_page ?? 1;
  const currentSection = sections[topBlock] ?? null;
  const statusBanner = !dismissedJobBanner ? jobLabel(job) : null;

  // ---- states ---------------------------------------------------------------

  if (phase === 'loading') {
    return (
      <View style={[styles.center, { backgroundColor: theme.paper }]}>
        <StatusBar style={theme.dark ? 'light' : 'dark'} />
        <ActivityIndicator color={theme.inkFaint} />
        <Text style={[styles.centerText, { color: theme.inkFaint }]}>
          {job?.phase === 'source' || job?.phase === 'text'
            ? jobLabel(job)
            : 'preparing readable text'}
        </Text>
      </View>
    );
  }

  if (phase === 'failed') {
    const failure = decodeFailure(doc?.error);
    return (
      <View style={[styles.center, { backgroundColor: theme.paper, paddingHorizontal: 28 }]}>
        <StatusBar style={theme.dark ? 'light' : 'dark'} />
        <Text style={[styles.centerText, { color: theme.inkSoft }]}>This one would not open.</Text>
        {failure ? (
          <Text style={[styles.centerText, { color: theme.inkFaint, textAlign: 'center' }]}>
            {failure.stage}: {failure.message}
          </Text>
        ) : null}
        {doc && failure?.retryable ? (
          <Pressable
            onPress={() => {
              setPhase('loading');
              void library.ensureProcessed(docId);
            }}
            hitSlop={10}
          >
            <Text style={[styles.centerLink, { color: theme.accent }]}>Retry</Text>
          </Pressable>
        ) : null}
        <Pressable onPress={() => router.back()} hitSlop={10}>
          <Text style={[styles.centerLink, { color: theme.accent }]}>Go back</Text>
        </Pressable>
      </View>
    );
  }

  if (phase === 'reentry' && doc && layout) {
    return (
      <>
        <StatusBar style={theme.dark ? 'light' : 'dark'} />
        <ReEntry
          doc={doc}
          blocks={layout.blocks}
          section={doc.pos_section}
          depth={depthForGap(doc.last_read_at) === 'rich' ? 'rich' : 'light'}
          highlights={highlights}
          onContinue={(index) => {
            setStartIndex(index);
            setTopBlock(index);
            setPhase('reading');
          }}
        />
      </>
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: theme.paper }]}>
      <StatusBar style={theme.dark ? 'light' : 'dark'} />
      {keepAwake && phase === 'reading' ? <KeepAwakeGuard /> : null}

      <FlatList
        ref={listRef}
        data={blocks}
        keyExtractor={(_, i) => String(i)}
        renderItem={renderItem}
        getItemLayout={getItemLayout}
        initialScrollIndex={blocks.length ? Math.min(startIndex, blocks.length - 1) : undefined}
        initialNumToRender={14}
        maxToRenderPerBatch={10}
        windowSize={9}
        removeClippedSubviews={Platform.OS === 'android'}
        onViewableItemsChanged={onViewable}
        viewabilityConfig={{ itemVisiblePercentThreshold: 10 }}
        onScrollBeginDrag={() => chromeVisible && setChrome(false)}
        onScrollToIndexFailed={({ index, averageItemLength }) => {
          listRef.current?.scrollToOffset({
            offset: index * (averageItemLength || 120),
            animated: false,
          });
        }}
        contentContainerStyle={{
          paddingHorizontal: PAGE_PADDING,
          paddingTop: insets.top + 56,
          paddingBottom: insets.bottom + 128,
        }}
        showsVerticalScrollIndicator={false}
        ListFooterComponent={
          blocks.length ? (
            <EndOfDocument
              finished={!!doc?.finished_at}
              onFinish={async () => {
                await markFinished(docId, !doc?.finished_at);
                setDoc(await getDocument(docId));
                library.refresh();
              }}
            />
          ) : null
        }
      />

      {/* Return-to-previous-spot pill after jumping via Contents, Marks, or Find */}
      {returnAnchor ? (
        <View
          style={[
            styles.returnWrap,
            {
              bottom: insets.bottom + (chromeVisible ? 48 : 18),
            },
          ]}
        >
          <View
            style={[
              styles.returnPill,
              { backgroundColor: theme.raised, borderColor: theme.line },
            ]}
          >
            <Pressable
              onPress={() => {
                const back = returnAnchor.index;
                setReturnAnchor(null);
                jumpToBlock(back, false);
              }}
              hitSlop={8}
            >
              <Text style={[styles.returnText, { color: theme.accent }]}>
                ← Back to p. {returnAnchor.page}
              </Text>
            </Pressable>
            <Pressable onPress={() => setReturnAnchor(null)} hitSlop={8}>
              <Text style={[styles.returnDismiss, { color: theme.inkFaint }]}>×</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Quiet highlight feedback toast */}
      {toast ? (
        <View
          pointerEvents="none"
          style={[
            styles.toast,
            {
              top: insets.top + (chromeVisible ? 58 : 16),
              backgroundColor: theme.ink,
            },
          ]}
        >
          <Text style={[styles.toastText, { color: theme.paper }]}>{toast}</Text>
        </View>
      ) : null}

      {/* Background OCR status banner (only shown when actively running or configured & offline) */}
      {statusBanner && job ? (
        <View
          style={[
            styles.working,
            {
              bottom: insets.bottom + (chromeVisible ? 46 : 16),
              backgroundColor: theme.raised,
              borderColor: theme.line,
            },
          ]}
        >
          <Pressable
            style={styles.workingBody}
            disabled={!job.blocked}
            onPress={job.blocked ? () => library.retryEquations(docId) : undefined}
          >
            {job.blocked ? null : <ActivityIndicator size="small" color={theme.inkFaint} />}
            <Text style={[styles.workingText, { color: theme.inkFaint }]} numberOfLines={2}>
              {statusBanner}
              {job.blocked ? ' · tap to retry' : ''}
            </Text>
          </Pressable>
          {job.blocked ? (
            <Pressable onPress={() => setDismissedJobBanner(true)} hitSlop={10}>
              <Text style={[styles.workingDismiss, { color: theme.inkFaint }]}>×</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Opaque status-bar shield so scrolling text never collides with clock/icons */}
      <View
        pointerEvents="none"
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          height: insets.top,
          backgroundColor: theme.paper,
          zIndex: 5,
        }}
      />

      {/* Progress hairline — continuation, not a scoreboard */}
      <View style={[styles.progressTrack, { top: insets.top, backgroundColor: 'transparent', zIndex: 6 }]}>
        <View
          style={{
            height: 2,
            width: `${Math.max(0.4, progress * 100)}%`,
            backgroundColor: theme.accent,
            opacity: 0.6,
          }}
        />
      </View>

      {/* Top chrome bar */}
      <Animated.View
        pointerEvents={chromeVisible ? 'auto' : 'none'}
        style={[
          styles.topBar,
          {
            opacity: chromeAnim,
            paddingTop: insets.top + 6,
            backgroundColor: theme.paper,
            borderBottomColor: theme.line,
          },
        ]}
      >
        <Pressable onPress={() => router.back()} hitSlop={12} style={styles.iconButton}>
          <Text style={[styles.icon, { color: theme.inkSoft }]}>‹</Text>
        </Pressable>

        <Pressable onPress={() => setShowSwitch(true)} style={styles.barTitleWrap} hitSlop={8}>
          <Text numberOfLines={1} style={[styles.barTitle, { color: theme.ink }]}>
            {doc?.title}
          </Text>
          <Text style={[styles.barSwitch, { color: theme.inkFaint }]}>switch ⌄</Text>
        </Pressable>

        <Pressable
          onPress={() => {
            setSizePicker(false);
            setContentsTab('contents');
          }}
          hitSlop={10}
          style={styles.iconButton}
          accessibilityLabel="Contents, marks, and search"
        >
          <Text style={[styles.navIcon, { color: theme.inkSoft }]}>≡</Text>
        </Pressable>

        <Pressable
          onPress={() => setSizePicker((v) => !v)}
          hitSlop={10}
          style={styles.iconButton}
          accessibilityLabel="Text size and paper theme"
        >
          <Text style={[styles.aaIcon, { color: sizePicker ? theme.accent : theme.inkSoft }]}>
            Aa
          </Text>
        </Pressable>

        {hasOriginal ? (
          <Pressable onPress={() => setOriginalPage(currentPage)} hitSlop={10} style={styles.iconButton}>
            <Text style={[styles.pageIcon, { color: theme.inkSoft }]}>p.{currentPage}</Text>
          </Pressable>
        ) : null}
      </Animated.View>

      {/* Appearance & typography popover */}
      {chromeVisible && sizePicker ? (
        <View
          style={[
            styles.popover,
            { top: insets.top + 54, backgroundColor: theme.raised, borderColor: theme.line },
          ]}
        >
          <View style={styles.sizeRow}>
            {READING_SIZES.map((size, i) => (
              <Pressable
                key={size}
                onPress={() => changeSize(i)}
                style={[
                  styles.sizeButton,
                  i === sizeIndex && { backgroundColor: theme.accentSoft },
                ]}
                hitSlop={4}
              >
                <Text
                  style={{
                    fontFamily: fonts.serif,
                    fontSize: 13 + i * 3,
                    color: i === sizeIndex ? theme.accent : theme.inkFaint,
                    fontWeight: i === sizeIndex ? '700' : '400',
                  }}
                >
                  A
                </Text>
              </Pressable>
            ))}
          </View>

          <View style={[styles.popoverRule, { backgroundColor: theme.line }]} />

          <View style={styles.themeRow}>
            {APPEARANCE_OPTIONS.map((opt) => {
              const active = appearance === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  onPress={() => setAppearance(opt.id)}
                  style={styles.themeOption}
                >
                  <View
                    style={[
                      styles.swatch,
                      {
                        backgroundColor: opt.swatch,
                        borderColor: active ? theme.accent : opt.border,
                        borderWidth: active ? 2 : StyleSheet.hairlineWidth,
                      },
                    ]}
                  />
                  <Text
                    style={[
                      styles.themeLabel,
                      {
                        color: active ? theme.accent : theme.inkFaint,
                        fontWeight: active ? '600' : '400',
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={[styles.popoverRule, { backgroundColor: theme.line }]} />

          <Pressable
            onPress={() => setKeepAwake(!keepAwake)}
            style={styles.awakeRow}
            hitSlop={4}
          >
            <Text style={[styles.awakeLabel, { color: theme.inkSoft }]}>Keep screen awake</Text>
            <Text style={[styles.awakeVal, { color: keepAwake ? theme.accent : theme.inkFaint }]}>
              {keepAwake ? 'On' : 'Off'}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Interactive bottom location bar — tap to open Contents / Marks / Find */}
      <Animated.View
        pointerEvents={chromeVisible ? 'auto' : 'none'}
        style={[
          styles.bottomBar,
          {
            opacity: chromeAnim,
            paddingBottom: insets.bottom + 10,
            backgroundColor: theme.paper,
            borderTopColor: theme.line,
          },
        ]}
      >
        <Pressable
          onPress={() => setContentsTab('contents')}
          style={styles.bottomTap}
          hitSlop={8}
        >
          <Text numberOfLines={1} style={[styles.location, { color: theme.inkFaint }]}>
            {currentSection ?? doc?.title ?? ''}
          </Text>
          <Text style={[styles.pageLabel, { color: theme.inkFaint }]}>
            {[
              pct > 0 ? `${pct}%` : null,
              remainingMin && pct < 98 ? `${remainingMin}m` : null,
              hasOriginal ? `p. ${currentPage}/${layout?.pageCount ?? '—'}` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </Pressable>
      </Animated.View>

      {showSwitch ? (
        <SwitchSheet
          currentId={docId}
          onClose={() => setShowSwitch(false)}
          onOpenLibrary={() => {
            setShowSwitch(false);
            router.push('/library');
          }}
          onPick={(nextId) => {
            setShowSwitch(false);
            flushTime();
            flushPosition(topBlock);
            router.replace(`/read/${nextId}`);
          }}
        />
      ) : null}

      {contentsTab ? (
        <ContentsSheet
          blocks={blocks}
          sections={sections}
          highlights={highlights}
          currentBlock={topBlock}
          pageCount={layout?.pageCount ?? doc?.page_count ?? 1}
          isTexSource={layout?.source === 'tex'}
          initialTab={contentsTab}
          onJumpBlock={(idx) => jumpToBlock(idx, true)}
          onJumpPage={jumpToPage}
          onRemoveHighlight={async (blockIdx) => {
            await removeHighlight(docId, blockIdx);
            setHighlights(await listHighlights(docId));
          }}
          onLinkArxiv={
            layout?.source === 'tex'
              ? undefined
              : async (arxivInput) => libraryRef.current.linkArxivSource(docId, arxivInput)
          }
          onExportDebug={(note) =>
            shareDebugBundle({
              docId,
              title: doc?.title ?? layout?.title,
              currentPage,
              currentBlock: topBlock,
              note,
              appearance,
              fontSize: baseSize(sizeIndex),
            })
          }
          onClose={() => setContentsTab(null)}
        />
      ) : null}

      {inspectedEq ? (
        <EquationInspector
          docId={docId}
          block={inspectedEq.block}
          latex={inspectedEq.latex}
          source={inspectedEq.source}
          equationNumber={inspectedEq.equationNumber}
          hasOriginal={hasOriginal}
          preferCrop={!!preferCropMap[inspectedEq.index]}
          onTogglePreferCrop={() => {
            const idx = inspectedEq.index;
            setPreferCropMap((prev) => ({ ...prev, [idx]: !prev[idx] }));
          }}
          onRecheck={
            inspectedEq.source === 'tex'
              ? undefined
              : async () => {
                  const ok = await libraryRef.current.reevaluateEquation(docId, inspectedEq.index);
                  if (ok) {
                    setPreferCropMap((prev) => ({ ...prev, [inspectedEq.index]: false }));
                  }
                  return ok;
                }
          }
          onOpenPage={hasOriginal ? () => setOriginalPage(inspectedEq.block.p) : undefined}
          onShareDebug={async () => {
            await shareDebugBundle({
              docId,
              title: doc?.title ?? layout?.title,
              currentPage: inspectedEq.block.p,
              currentBlock: inspectedEq.index,
              note: `Equation #${inspectedEq.index} on p.${inspectedEq.block.p}${inspectedEq.equationNumber ? ` (${inspectedEq.equationNumber})` : ''}`,
              appearance,
              fontSize: baseSize(sizeIndex),
            });
          }}
          onClose={() => setInspectedEq(null)}
        />
      ) : null}

      {hasOriginal && originalPage != null && doc ? (
        <OriginalPage
          docId={docId}
          page={originalPage}
          pageCount={layout?.pageCount ?? doc.page_count ?? 1}
          onSyncReader={layout?.scanned ? undefined : (p) => jumpToPage(p)}
          onClose={() => {
            if (layout?.scanned) router.back();
            else setOriginalPage(null);
          }}
        />
      ) : null}
    </View>
  );
}

function EndOfDocument({ finished, onFinish }: { finished: boolean; onFinish: () => void }) {
  const theme = useTheme();
  return (
    <View style={styles.end}>
      <View style={[styles.endRule, { backgroundColor: theme.line }]} />
      <Pressable onPress={onFinish} hitSlop={10}>
        <Text style={[styles.endText, { color: finished ? theme.accent : theme.inkFaint }]}>
          {finished ? 'Finished — tap to reopen' : 'Mark as finished'}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14 },
  working: {
    position: 'absolute',
    left: 20,
    right: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingVertical: 9,
    paddingHorizontal: 13,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  workingBody: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 },
  workingText: { fontSize: 12.5, letterSpacing: 0.2, flexShrink: 1 },
  workingDismiss: { fontSize: 18, lineHeight: 20, paddingHorizontal: 4 },
  returnWrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  returnPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  returnText: { fontSize: 13, fontWeight: '600' },
  returnDismiss: { fontSize: 16, lineHeight: 18 },
  toast: {
    position: 'absolute',
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
  },
  toastText: { fontSize: 12.5, fontWeight: '500' },
  centerText: { fontSize: 14 },
  centerLink: { fontSize: 15 },
  progressTrack: { position: 'absolute', left: 0, right: 0, height: 2 },
  topBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingBottom: 10,
    gap: 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconButton: { paddingHorizontal: 7, paddingVertical: 4, minWidth: 30, alignItems: 'center' },
  icon: { fontSize: 28, lineHeight: 30 },
  navIcon: { fontSize: 20, lineHeight: 24 },
  aaIcon: { fontSize: 16, fontWeight: '500' },
  pageIcon: { fontSize: 12.5 },
  barTitleWrap: { flex: 1, alignItems: 'center', paddingHorizontal: 4 },
  barTitle: { fontSize: 14, fontWeight: '600', maxWidth: '100%' },
  barSwitch: { fontSize: 10.5, marginTop: 1, letterSpacing: 0.3 },
  popover: {
    position: 'absolute',
    right: 12,
    width: 240,
    padding: 14,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  sizeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  sizeButton: {
    flex: 1,
    height: 36,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  popoverRule: { height: StyleSheet.hairlineWidth },
  themeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 6,
  },
  themeOption: { flex: 1, alignItems: 'center', gap: 5 },
  swatch: { width: 32, height: 22, borderRadius: 6 },
  themeLabel: { fontSize: 11 },
  awakeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 2,
  },
  awakeLabel: { fontSize: 13 },
  awakeVal: { fontSize: 13, fontWeight: '600' },
  bottomBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  bottomTap: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 14,
    paddingHorizontal: 20,
    paddingTop: 10,
  },
  location: { flex: 1, fontSize: 11.5 },
  pageLabel: { fontSize: 11.5 },
  code: { borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
  end: { alignItems: 'center', paddingTop: 40, gap: 20 },
  endRule: { width: 40, height: StyleSheet.hairlineWidth },
  endText: { fontSize: 13.5 },
});
