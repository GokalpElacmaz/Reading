import { useFocusEffect, useRouter } from 'expo-router';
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

import { deleteDocument, listDocuments, searchText, type DocRow } from '../src/db';
import { useLibrary } from '../src/library/LibraryProvider';
import { progressOf } from '../src/library/shelf';
import { removeDoc } from '../src/storage/paths';
import { fonts, useTheme } from '../src/theme';
import { agoShort } from '../src/util/time';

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

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return docs ?? [];
    return (docs ?? []).filter(
      (d) => d.title.toLowerCase().includes(q) || (d.author ?? '').toLowerCase().includes(q)
    );
  }, [docs, query]);

  const confirmRemove = useCallback(
    (doc: DocRow) => {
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
    [library, load]
  );

  return (
    <View style={[styles.root, { backgroundColor: theme.paper }]}>
      <View style={[styles.header, { paddingTop: insets.top + 8, borderBottomColor: theme.line }]}>
        <Pressable onPress={() => router.back()} hitSlop={12} style={styles.back}>
          <Text style={[styles.backIcon, { color: theme.inkSoft }]}>‹</Text>
        </Pressable>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Search titles and text"
          placeholderTextColor={theme.inkFaint}
          style={[styles.input, { color: theme.ink, backgroundColor: theme.raised, borderColor: theme.line }]}
          autoCorrect={false}
          clearButtonMode="while-editing"
          returnKeyType="search"
        />
      </View>

      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 40, paddingTop: 18 }}
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
      >
        {docs === null ? (
          <ActivityIndicator color={theme.inkFaint} style={{ marginTop: 40 }} />
        ) : null}

        {filtered.map((d) => {
          const pct = Math.round(progressOf(d) * 100);
          const job = library.jobs[d.id];
          return (
            <Pressable
              key={d.id}
              onPress={() => router.push(`/read/${d.id}`)}
              onLongPress={() => confirmRemove(d)}
              delayLongPress={420}
              style={({ pressed }) => [styles.row, pressed && { backgroundColor: theme.accentSoft }]}
            >
              <Text numberOfLines={2} style={[styles.rowTitle, { color: theme.ink, fontFamily: fonts.serif }]}>
                {d.title}
              </Text>
              <Text style={[styles.rowMeta, { color: theme.inkFaint }]}>
                {job?.phase === 'text' || job?.phase === 'source'
                  ? job.phase === 'text'
                    ? `preparing · page ${job.page}${job.total ? ` of ${job.total}` : ''}`
                    : 'preparing source'
                  : d.status === 'failed'
                    ? 'could not be prepared'
                    : [
                        d.author,
                        d.page_count ? `${d.page_count} pages` : null,
                        pct > 0 ? `${pct}%` : null,
                        d.last_read_at ? agoShort(d.last_read_at) : `saved ${agoShort(d.added_at)}`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
              </Text>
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
                    {p.snippet}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {docs !== null && !filtered.length && !passages.length ? (
          <Text style={[styles.empty, { color: theme.inkFaint }]}>
            {query ? 'Nothing matches that.' : 'Nothing saved yet.'}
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
  input: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  row: { paddingVertical: 14, paddingHorizontal: 8, marginHorizontal: -8, borderRadius: 10, gap: 5 },
  rowTitle: { fontSize: 17, lineHeight: 23, fontWeight: '500' },
  rowMeta: { fontSize: 12.5 },
  passages: { marginTop: 26, gap: 4 },
  kicker: { fontSize: 10.5, letterSpacing: 1.5, fontWeight: '700', marginBottom: 8 },
  hit: { paddingVertical: 12, paddingHorizontal: 8, marginHorizontal: -8, borderRadius: 10, gap: 5 },
  hitDoc: { fontSize: 12 },
  hitText: { fontSize: 15, lineHeight: 22 },
  empty: { fontSize: 14, marginTop: 40 },
});
