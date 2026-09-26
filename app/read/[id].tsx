import * as Haptics from 'expo-haptics';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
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
import { Figure } from '../../src/reading/Figure';
import { MathEquation } from '../../src/reading/MathEquation';
import { InlineMathText } from '../../src/reading/InlineMathText';
import { OriginalPage } from '../../src/reading/OriginalPage';
import { depthForGap, ReEntry } from '../../src/reading/ReEntry';
import { SwitchSheet } from '../../src/reading/SwitchSheet';
import {
  baseSize,
  buildLayout,
  buildSections,
  CODE_PADDING,
  PAGE_PADDING,
  styleFor,
} from '../../src/reading/typography';
import { DEFAULT_SIZE_INDEX, READING_SIZES, fonts, useTheme } from '../../src/theme';

const SAVE_DEBOUNCE = 700;
const TIME_FLUSH = 30_000;

/**
 * What the app is doing, in words. Recognition is the slow one — the model
 * needs seconds per formula — so it says so rather than leaving a spinner to
 * imply something is stuck.
 */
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
      // Recognition is a background enhancement and does not block reading —
      // but silence is not the same as "nothing to say". An equation the app
      // never even tried to convert looks identical to one it tried and failed
      // at, and both look like an app that cannot set mathematics.
      if (job.blocked === 'unconfigured') {
        return `${job.total} equation${job.total === 1 ? '' : 's'} shown as characters · no recognition service set`;
      }
      if (job.blocked === 'offline') {
        return `${job.total} equation${job.total === 1 ? '' : 's'} shown as characters · recognition offline`;
      }
      return `converting equations · ${job.page} of ${job.total}`;
  }
}

export default function ReadScreen() {
  const { id, block } = useLocalSearchParams<{ id: string; block?: string }>();
  const docId = String(id);
  // Arriving from a search hit: go straight to that passage, no re-entry card.
  const jumpTo = block != null && block !== '' ? Number(block) : NaN;
  const router = useRouter();
  const theme = useTheme();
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
  const [originalPage, setOriginalPage] = useState<number | null>(null);

  const listRef = useRef<FlatList<Block>>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionStart = useRef<number | null>(null);
  const chromeAnim = useRef(new Animated.Value(1)).current;

  // The library context object is rebuilt whenever anything in the library
  // changes. Effects must reach it through a ref, or refreshing it from inside
  // an effect re-triggers that effect forever.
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

  // ---- load -----------------------------------------------------------------

  useEffect(() => {
    let cancelled = false;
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
        // Opening readable text must also resume any equations left blank by
        // an offline/stale recognizer. This returns immediately for layouts
        // and never blocks the reader.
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

      // Metadata and highlights are enhancements to an already readable
      // layout. Fetch them after opening so SQLite indexing cannot block text.
      const [fresh, marks] = await Promise.all([getDocument(docId), listHighlights(docId)]);
      if (cancelled) return;
      if (fresh) setDoc(fresh);
      setHighlights(marks);
    })();
    return () => {
      cancelled = true;
    };
  }, [docId, jumpTo]);

  // Figures and equations only start after the readable layout has been
  // committed. Do not let an older `ensureProcessed` wait keep the opening
  // screen mounted once that background phase is visibly under way.
  useEffect(() => {
    if (phase !== 'loading') return;
    const extracted = library.layouts[docId] ?? readLayout(docId);
    if (!extracted) return;

    let cancelled = false;
    setLayout(extracted);
    const wanted = Number.isFinite(jumpTo) ? jumpTo : doc?.pos_block ?? 0;
    const start = Math.max(0, Math.min(wanted, extracted.blocks.length - 1));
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
  }, [doc, docId, jumpTo, library.layouts, phase]);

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
      const block = layout.blocks[index];
      savePosition(docId, {
        block: index,
        page: block?.p ?? 1,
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
    async (index: number, block: Block) => {
      if (block.t === 'figure' || block.t === 'math') return;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      if (highlighted.has(index)) await removeHighlight(docId, index);
      else await addHighlight(docId, index, block.p, block.s);
      setHighlights(await listHighlights(docId));
    },
    [docId, highlighted]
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
            onPress={
              item.latexFromSource
                ? undefined
                : async () => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
                    return libraryRef.current.reevaluateEquation(docId, index);
                  }
            }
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

      return (
        <Pressable
          onPress={toggleChrome}
          onLongPress={() => toggleHighlight(index, item)}
          delayLongPress={300}
          style={{
            marginTop: s.marginTop,
            marginBottom: s.marginBottom,
            paddingLeft: s.paddingLeft,
          }}
        >
          {item.runs?.some((run) => run.t === 'math') ? (
            <InlineMathText
              docId={docId}
              index={index}
              block={item}
              width={contentWidth - s.paddingLeft}
              fontSize={s.fontSize}
              lineHeight={s.lineHeight}
              fontFamily={s.fontFamily}
              macros={layout?.macros}
              color={s.faint ? theme.inkFaint : theme.ink}
            />
          ) : (
            <Text
              style={[
                {
                  fontSize: s.fontSize,
                  lineHeight: s.lineHeight,
                  fontFamily: s.fontFamily,
                  fontWeight: s.fontWeight,
                  fontStyle: s.fontStyle,
                  color: s.faint ? theme.inkFaint : theme.ink,
                },
                isMarked && {
                  backgroundColor: theme.accentSoft,
                  borderRadius: 3,
                },
              ]}
            >
              {item.s}
            </Text>
          )}
        </Pressable>
      );
    },
    [contentWidth, docId, hasOriginal, highlighted, sizeIndex, theme, toggleChrome, toggleHighlight]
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
  const currentPage = blocks[topBlock]?.p ?? doc?.pos_page ?? 1;
  const currentSection = sections[topBlock] ?? null;
  // ---- states ---------------------------------------------------------------

  if (phase === 'loading') {
    return (
      <View style={[styles.center, { backgroundColor: theme.paper }]}>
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
      <View style={[styles.center, { backgroundColor: theme.paper }]}>
        <Text style={[styles.centerText, { color: theme.inkSoft }]}>This one would not open.</Text>
        {failure ? (
          <Text style={[styles.centerText, { color: theme.inkFaint }]}>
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
    );
  }

  const atEnd = topBlock >= blocks.length - 4;

  return (
    <View style={[styles.root, { backgroundColor: theme.paper }]}>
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
          paddingTop: insets.top + 54,
          paddingBottom: insets.bottom + 120,
        }}
        showsVerticalScrollIndicator={false}
        ListFooterComponent={
          blocks.length && atEnd ? (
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

      {/* Conversion carries on underneath the reading, and says so. Reading a
          formula off the page takes seconds each, and a paper with hundreds of
          them takes a long time — but the prose is already here, and every
          equation drops into place as its own result arrives. */}
      {job && (job.phase === 'source' || job.phase === 'text' || job.phase === 'equations') ? (
        <Pressable
          style={[
            styles.working,
            {
              bottom: insets.bottom + 16,
              backgroundColor: theme.raised,
              borderColor: theme.line,
            },
          ]}
          pointerEvents={job.blocked ? 'auto' : 'none'}
          onPress={job.blocked ? () => library.retryEquations(docId) : undefined}
        >
          {/* Nothing is turning when nothing is being converted. A spinner over
              a stopped pass is the thing that made this look like a hang. */}
          {job.blocked ? null : <ActivityIndicator size="small" color={theme.inkFaint} />}
          <Text style={[styles.workingText, { color: theme.inkFaint }]} numberOfLines={2}>
            {jobLabel(job)}{job.blocked ? ' · tap to retry' : ''}
          </Text>
        </Pressable>
      ) : null}

      {/* progress hairline — continuation, not a scoreboard */}
      <View style={[styles.progressTrack, { top: 0, backgroundColor: 'transparent' }]}>
        <View
          style={{
            height: 2,
            width: `${Math.max(0.4, progress * 100)}%`,
            backgroundColor: theme.accent,
            opacity: 0.55,
          }}
        />
      </View>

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

        <Pressable onPress={() => setSizePicker((v) => !v)} hitSlop={12} style={styles.iconButton}>
          <Text style={[styles.icon, { color: sizePicker ? theme.accent : theme.inkSoft, fontSize: 17 }]}>
            Aa
          </Text>
        </Pressable>
        {hasOriginal ? (
          <Pressable onPress={() => setOriginalPage(currentPage)} hitSlop={12} style={styles.iconButton}>
            <Text style={[styles.pageIcon, { color: theme.inkSoft }]}>p.{currentPage}</Text>
          </Pressable>
        ) : null}
      </Animated.View>

      {chromeVisible && sizePicker ? (
        <View
          style={[
            styles.sizeRow,
            { top: insets.top + 52, backgroundColor: theme.raised, borderColor: theme.line },
          ]}
        >
          {READING_SIZES.map((size, i) => (
            <Pressable key={size} onPress={() => changeSize(i)} style={styles.sizeButton} hitSlop={6}>
              <Text
                style={{
                  fontFamily: fonts.serif,
                  fontSize: 12 + i * 3,
                  color: i === sizeIndex ? theme.accent : theme.inkFaint,
                  fontWeight: i === sizeIndex ? '700' : '400',
                }}
              >
                A
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      <Animated.View
        pointerEvents="none"
        style={[
          styles.bottomBar,
          { opacity: chromeAnim, paddingBottom: insets.bottom + 10, backgroundColor: theme.paper },
        ]}
      >
        <Text numberOfLines={1} style={[styles.location, { color: theme.inkFaint }]}>
          {currentSection ?? doc?.title ?? ''}
        </Text>
        {hasOriginal ? (
          <Text style={[styles.pageLabel, { color: theme.inkFaint }]}>
            p. {currentPage} / {layout?.pageCount ?? '—'}
          </Text>
        ) : null}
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

      {hasOriginal && originalPage != null && doc ? (
        <OriginalPage
          docId={docId}
          page={originalPage}
          pageCount={layout?.pageCount ?? doc.page_count ?? 1}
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
    left: 22,
    right: 22,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 9,
    paddingHorizontal: 13,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  workingText: { fontSize: 12.5, letterSpacing: 0.2, flexShrink: 1 },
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
    paddingHorizontal: 12,
    paddingBottom: 10,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconButton: { paddingHorizontal: 8, paddingVertical: 4, minWidth: 32, alignItems: 'center' },
  icon: { fontSize: 28, lineHeight: 30 },
  pageIcon: { fontSize: 13 },
  barTitleWrap: { flex: 1, alignItems: 'center' },
  barTitle: { fontSize: 14, fontWeight: '600', maxWidth: '100%' },
  barSwitch: { fontSize: 10.5, marginTop: 1, letterSpacing: 0.3 },
  sizeRow: {
    position: 'absolute',
    right: 12,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  sizeButton: { paddingHorizontal: 6, paddingVertical: 2 },
  bottomBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 16,
    paddingHorizontal: 20,
    paddingTop: 10,
  },
  location: { flex: 1, fontSize: 11.5 },
  pageLabel: { fontSize: 11.5 },
  figureToast: {
    position: 'absolute',
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  figureToastText: { fontSize: 11.5 },
  code: { borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
  end: { alignItems: 'center', paddingTop: 40, gap: 20 },
  endRule: { width: 40, height: StyleSheet.hairlineWidth },
  endText: { fontSize: 13.5 },
});
