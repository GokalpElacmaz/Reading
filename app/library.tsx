import { useFocusEffect, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  deleteDocument,
  listDocuments,
  markFinished,
  searchText,
  type DocRow,
} from '../src/db';
import { useLibrary } from '../src/library/LibraryProvider';
import { progressOf } from '../src/library/shelf';
import { removeDoc } from '../src/storage/paths';
import { shareDebugBundle } from '../src/storage/debugExport';
import { fonts, useTheme } from '../src/theme';
import { agoShort } from '../src/util/time';

type Filter = 'all' | 'reading' | 'unread' | 'finished';

/**
 * The escape hatch. The six on the home screen are not a prison — but you
 * should never have to come here just to start reading.
 */
export default function Library() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const library = useLibrary();

  const [docs, setDocs] = useState<DocRow[] | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [passages, setPassages] = useState<{ docId: string; block: number; snippet: string }[]>([]);
  const [searching, setSearching] = useState(false);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    setDocs(await listDocuments());
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load, library.version])
  );

  useEffect(() => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    const q = query.trim();
    if (q.length < 2) {
      setPassages([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    searchTimer.current = setTimeout(async () => {
      const hits = await searchText(q, 30);
      setPassages(hits.map((h) => ({ docId: h.doc_id, block: h.block, snippet: h.snippet })));
      setSearching(false);
    }, 220);
    return () => {
      if (searchTimer.current) clearTimeout(searchTimer.current);
    };
  }, [query]);

  const byId = useMemo(() => new Map((docs ?? []).map((d) => [d.id, d])), [docs]);

  const counts = useMemo(() => {
    const all = docs ?? [];
    let reading = 0;
    let unread = 0;
    let finished = 0;
    for (const d of all) {
      if (d.finished_at != null || progressOf(d) >= 0.95) finished++;
      else if (d.last_read_at != null || d.chars_read > 0) reading++;
      else unread++;
    }
    return { all: all.length, reading, unread, finished };
  }, [docs]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = docs ?? [];
    if (!q) {
      if (filter === 'finished') {
        list = list.filter((d) => d.finished_at != null || progressOf(d) >= 0.95);
      } else if (filter === 'reading') {
        list = list.filter(
          (d) => d.finished_at == null && progressOf(d) < 0.95 && (d.last_read_at != null || d.chars_read > 0)
        );
      } else if (filter === 'unread') {
        list = list.filter((d) => d.finished_at == null && d.last_read_at == null && d.chars_read === 0);
      }
      return list;
    }
    return list.filter(
      (d) => d.title.toLowerCase().includes(q) || (d.author ?? '').toLowerCase().includes(q)
    );
  }, [docs, filter, query]);

  const openActions = useCallback(
    (doc: DocRow) => {
      const isFinished = doc.finished_at != null;
      const buttons: {
        text: string;
        style?: 'cancel' | 'destructive' | 'default';
        onPress?: () => void;
      }[] = [];

      if (doc.status === 'failed') {
        buttons.push({
          text: 'Retry preparation',
          onPress: () => library.retryDocument(doc.id),
        });
      }
      buttons.push({
        text: 'Share PDF + output (.zip)',
        onPress: () => {
          void shareDebugBundle({
            docId: doc.id,
            title: doc.title,
            currentPage: doc.pos_page ?? 1,
            currentBlock: doc.pos_block ?? 0,
          }).catch((e) => {
            Alert.alert('Export failed', String(e?.message ?? e));
          });
        },
      });
      buttons.push({
        text: isFinished ? 'Reopen reading' : 'Mark as finished',
        onPress: async () => {
          await markFinished(doc.id, !isFinished);
          library.refresh();
          await load();
        },
      });
      buttons.push({
        text: 'Remove',
        style: 'destructive',
        onPress: () => {
          Alert.alert(doc.title, 'Remove this from your reading?', [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Remove',
              style: 'destructive',
              onPress: async () => {
                await deleteDocument(doc.id);
                removeDoc(doc.id);
                library.refresh();
                await load();
              },
            },
          ]);
        },
      });
      buttons.push({ text: 'Cancel', style: 'cancel' });

      Alert.alert(doc.title, undefined, buttons);
    },
    [library, load]
  );

  const highlightSnippet = (snippet: string, q: string) => {
    const clean = q.trim();
    if (clean.length < 2) return snippet;
    const at = snippet.toLowerCase().indexOf(clean.toLowerCase());
    if (at < 0) return snippet;
    return (
      <>
        {snippet.slice(0, at)}
        <Text style={{ color: theme.ink, backgroundColor: theme.accentSoft, fontWeight: '700' }}>
          {snippet.slice(at, at + clean.length)}
        </Text>
        {snippet.slice(at + clean.length)}
      </>
    );
  };

  return (
    <View style={[styles.root, { backgroundColor: theme.paper }]}>
      <StatusBar style={theme.dark ? 'light' : 'dark'} />

      <View style={[styles.header, { paddingTop: insets.top + 8, borderBottomColor: theme.line }]}>
        <Pressable onPress={() => router.back()} hitSlop={12} style={styles.back}>
          <Text style={[styles.backIcon, { color: theme.inkSoft }]}>‹</Text>
        </Pressable>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Search titles, authors, and text"
          placeholderTextColor={theme.inkFaint}
          style={[styles.input, { color: theme.ink, backgroundColor: theme.raised, borderColor: theme.line }]}
          autoCorrect={false}
          clearButtonMode="while-editing"
          returnKeyType="search"
        />
        <Pressable
          onPress={() => router.push('/add')}
          hitSlop={10}
          style={styles.addBtn}
          accessibilityLabel="Add reading"
        >
          <Text style={[styles.addIcon, { color: theme.ink }]}>+</Text>
        </Pressable>
      </View>

      {!query.trim() && (docs?.length ?? 0) > 0 ? (
        <View style={[styles.filterBar, { borderBottomColor: theme.line }]}>
          {(
            [
              ['all', `All (${counts.all})`],
              ['reading', `Reading (${counts.reading})`],
              ['unread', `Unread (${counts.unread})`],
              ['finished', `Finished (${counts.finished})`],
            ] as const
          ).map(([id, label]) => {
            const active = filter === id;
            return (
              <Pressable
                key={id}
                onPress={() => setFilter(id)}
                style={[
                  styles.filterPill,
                  {
                    backgroundColor: active ? theme.accentSoft : 'transparent',
                    borderColor: active ? theme.accent : 'transparent',
                  },
                ]}
              >
                <Text
                  style={[
                    styles.filterText,
                    {
                      color: active ? theme.accent : theme.inkFaint,
                      fontWeight: active ? '600' : '400',
                    },
                  ]}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 40, paddingTop: 14 }}
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
      >
        {docs === null ? (
          <ActivityIndicator color={theme.inkFaint} style={{ marginTop: 40 }} />
        ) : null}

        {filtered.map((d) => {
          const pct = Math.round(progressOf(d) * 100);
          const job = library.jobs[d.id];
          const isFinished = d.finished_at != null;
          const badge =
            d.source_kind === 'tex' ? 'TeX' : d.status === 'original' ? 'Scan' : 'PDF';

          return (
            <Pressable
              key={d.id}
              onPress={() => router.push(`/read/${d.id}`)}
              onLongPress={() => openActions(d)}
              delayLongPress={400}
              style={({ pressed }) => [
                styles.row,
                { borderBottomColor: theme.line },
                pressed && { backgroundColor: theme.accentSoft },
              ]}
            >
              <View style={styles.rowMain}>
                <Text
                  numberOfLines={2}
                  style={[
                    styles.rowTitle,
                    { color: isFinished ? theme.inkSoft : theme.ink, fontFamily: fonts.serif },
                  ]}
                >
                  {isFinished ? '✓ ' : ''}
                  {d.title}
                </Text>
                <View style={styles.rowMetaLine}>
                  <View style={[styles.badge, { borderColor: theme.line }]}>
                    <Text style={[styles.badgeText, { color: theme.inkFaint }]}>{badge}</Text>
                  </View>
                  <Text numberOfLines={1} style={[styles.rowMeta, { color: theme.inkFaint }]}>
                    {job?.phase === 'text' || job?.phase === 'source'
                      ? job.phase === 'text'
                        ? `preparing · page ${job.page}${job.total ? ` of ${job.total}` : ''}`
                        : 'preparing source'
                      : d.status === 'failed'
                        ? 'could not be prepared'
                        : [
                            d.author,
                            d.page_count ? `${d.page_count}p` : null,
                            pct > 0 ? `${pct}%` : null,
                            d.last_read_at ? agoShort(d.last_read_at) : `saved ${agoShort(d.added_at)}`,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                  </Text>
                </View>
              </View>

              <Pressable
                onPress={() => openActions(d)}
                hitSlop={10}
                style={styles.moreBtn}
                accessibilityLabel="Document actions"
              >
                <Text style={[styles.moreIcon, { color: theme.inkFaint }]}>⋯</Text>
              </Pressable>
            </Pressable>
          );
        })}

        {query.trim().length >= 2 ? (
          <View style={styles.passages}>
            <Text style={[styles.kicker, { color: theme.inkFaint }]}>
              {searching ? 'SEARCHING…' : `IN THE TEXT${passages.length ? '' : ' · nothing found'}`}
            </Text>
            {passages.map((p, i) => {
              const doc = byId.get(p.docId);
              if (!doc) return null;
              return (
                <Pressable
                  key={`${p.docId}-${p.block}-${i}`}
                  onPress={() => router.push(`/read/${p.docId}?block=${p.block}`)}
                  style={({ pressed }) => [styles.hit, pressed && { backgroundColor: theme.accentSoft }]}
                >
                  <Text numberOfLines={1} style={[styles.hitDoc, { color: theme.accent }]}>
                    {doc.title}
                  </Text>
                  <Text numberOfLines={3} style={[styles.hitText, { color: theme.inkSoft, fontFamily: fonts.serif }]}>
                    {highlightSnippet(p.snippet, query)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {docs !== null && !filtered.length && !passages.length ? (
          <Text style={[styles.empty, { color: theme.inkFaint }]}>
            {query
              ? 'Nothing matches that.'
              : filter === 'all'
                ? 'Nothing saved yet.'
                : `No ${filter} items right now.`}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  back: { paddingHorizontal: 6, paddingVertical: 2 },
  backIcon: { fontSize: 28, lineHeight: 30 },
  addBtn: { paddingHorizontal: 8, paddingVertical: 2 },
  addIcon: { fontSize: 26, lineHeight: 28, fontWeight: '300' },
  input: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  filterBar: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    paddingVertical: 9,
    gap: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  filterPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  filterText: { fontSize: 12 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 8,
    marginHorizontal: -8,
    borderRadius: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  rowMain: { flex: 1, gap: 6 },
  rowTitle: { fontSize: 17, lineHeight: 23, fontWeight: '500' },
  rowMetaLine: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  badge: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  badgeText: { fontSize: 10, fontWeight: '600', letterSpacing: 0.4 },
  rowMeta: { fontSize: 12.5, flex: 1 },
  moreBtn: { paddingHorizontal: 6, paddingVertical: 8 },
  moreIcon: { fontSize: 18 },
  passages: { marginTop: 26, gap: 4 },
  kicker: { fontSize: 10.5, letterSpacing: 1.5, fontWeight: '700', marginBottom: 8 },
  hit: { paddingVertical: 12, paddingHorizontal: 8, marginHorizontal: -8, borderRadius: 10, gap: 5 },
  hitDoc: { fontSize: 12 },
  hitText: { fontSize: 15, lineHeight: 22 },
  empty: { fontSize: 14, marginTop: 40 },
});
