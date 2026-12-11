import { useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  ARXIV_CATEGORIES,
  fetchPaper,
  fetchRecent,
  normalizeArxivId,
  searchPapers,
  type ArxivPaper,
} from '../src/arxiv/api';
import { useLibrary } from '../src/library/LibraryProvider';
import { fonts, useTheme } from '../src/theme';

/**
 * Capture, in three shapes: search or browse arXiv (exact author LaTeX),
 * paste an arXiv ID/URL, or pick a PDF / TeX bundle from the phone.
 */
export default function AddScreen() {
  const theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const library = useLibrary();

  const [category, setCategory] = useState<string>('all');
  const [papers, setPapers] = useState<ArxivPaper[]>([]);
  const [searchLabel, setSearchLabel] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [queryText, setQueryText] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [picking, setPicking] = useState<'pdf' | 'tex' | null>(null);
  // Maps arXiv paper id -> local docId so tapping an added paper opens it directly.
  const [addedIds, setAddedIds] = useState<Record<string, string>>({});

  const loadFeed = useCallback(async (cat: string) => {
    setLoading(true);
    setError(null);
    setSearchLabel(null);
    try {
      setPapers(await fetchRecent(12, cat));
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFeed(category);
  }, [category, loadFeed]);

  const addPaper = useCallback(
    async (paper: ArxivPaper) => {
      const existingDocId = addedIds[paper.id];
      if (existingDocId) {
        router.replace(`/read/${existingDocId}`);
        return;
      }
      setBusy(paper.id);
      setError(null);
      try {
        const outcome = await library.ingestArxiv(paper);
        setAddedIds((prev) => ({ ...prev, [paper.id]: outcome.id }));
      } catch (e: any) {
        setError(String(e?.message ?? e));
      } finally {
        setBusy(null);
      }
    },
    [addedIds, library, router]
  );

  const submitArxivQuery = useCallback(async () => {
    const raw = queryText.trim();
    if (!raw) return;
    Keyboard.dismiss();
    setError(null);

    const id = normalizeArxivId(raw);
    if (id) {
      setBusy(id);
      try {
        const paper = await fetchPaper(id);
        if (!paper) {
          setError(`arXiv has nothing at ${id}.`);
          return;
        }
        const outcome = await library.ingestArxiv(paper);
        setAddedIds((prev) => ({ ...prev, [paper.id]: outcome.id }));
        setPapers((prev) => [paper, ...prev.filter((p) => p.id !== paper.id)]);
        setQueryText('');
      } catch (e: any) {
        setError(String(e?.message ?? e));
      } finally {
        setBusy(null);
      }
      return;
    }

    // Not an ID: search arXiv by title, author, or topic.
    setLoading(true);
    setSearchLabel(`RESULTS FOR “${raw}”`);
    try {
      const found = await searchPapers(raw, 14);
      setPapers(found);
      if (!found.length) setError(`No arXiv papers matched “${raw}”.`);
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setLoading(false);
    }
  }, [library, queryText]);

  const pickFile = useCallback(async () => {
    setPicking('pdf');
    setError(null);
    try {
      const results = await library.importViaPicker();
      if (results.length === 1) {
        router.replace(`/read/${results[0].id}`);
      } else if (results.length > 1) {
        router.back();
      }
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setPicking(null);
    }
  }, [library, router]);

  const pickTexFile = useCallback(async () => {
    setPicking('tex');
    setError(null);
    try {
      const result = await library.importTexViaPicker();
      if (result) router.replace(`/read/${result.id}`);
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setPicking(null);
    }
  }, [library, router]);

  const looksLikeId = !!normalizeArxivId(queryText);

  const header = (
    <View>
      <View style={styles.topRow}>
        <Text style={[styles.heading, { color: theme.ink, fontFamily: fonts.serif }]}>Add</Text>
        <Pressable onPress={() => router.back()} hitSlop={12}>
          <Text style={[styles.done, { color: theme.accent }]}>Done</Text>
        </Pressable>
      </View>

      <Text style={[styles.label, { color: theme.inkFaint }]}>FROM THIS PHONE</Text>
      <View style={styles.importGrid}>
        <Pressable
          onPress={pickFile}
          disabled={picking !== null}
          style={({ pressed }) => [
            styles.importCard,
            {
              backgroundColor: theme.raised,
              borderColor: theme.line,
              opacity: pressed ? 0.85 : 1,
            },
          ]}
        >
          {picking === 'pdf' ? (
            <ActivityIndicator size="small" color={theme.accent} />
          ) : (
            <>
              <Text style={[styles.importTitle, { color: theme.ink }]}>Choose PDF</Text>
              <Text style={[styles.importSub, { color: theme.inkFaint }]}>
                Books, notes, papers
              </Text>
            </>
          )}
        </Pressable>

        <Pressable
          onPress={pickTexFile}
          disabled={picking !== null}
          style={({ pressed }) => [
            styles.importCard,
            {
              backgroundColor: theme.raised,
              borderColor: theme.line,
              opacity: pressed ? 0.85 : 1,
            },
          ]}
        >
          {picking === 'tex' ? (
            <ActivityIndicator size="small" color={theme.accent} />
          ) : (
            <>
              <Text style={[styles.importTitle, { color: theme.ink }]}>Open TeX / ZIP</Text>
              <Text style={[styles.importSub, { color: theme.inkFaint }]}>
                Exact native equations
              </Text>
            </>
          )}
        </Pressable>
      </View>

      <Text style={[styles.label, { color: theme.inkFaint }]}>ARXIV · ID, URL, OR SEARCH</Text>
      <View style={styles.idRow}>
        <TextInput
          value={queryText}
          onChangeText={setQueryText}
          placeholder="2003.12291 or Hawking radiation"
          placeholderTextColor={theme.inkFaint}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          returnKeyType="search"
          onSubmitEditing={submitArxivQuery}
          style={[
            styles.input,
            { color: theme.ink, borderColor: theme.line, backgroundColor: theme.raised },
          ]}
        />
        <Pressable
          onPress={submitArxivQuery}
          style={[styles.getButton, { backgroundColor: theme.ink }]}
          disabled={!queryText.trim() || busy !== null}
        >
          {busy && looksLikeId ? (
            <ActivityIndicator size="small" color={theme.paper} />
          ) : (
            <Text style={[styles.getButtonText, { color: theme.paper }]}>
              {looksLikeId ? 'Get' : 'Find'}
            </Text>
          )}
        </Pressable>
      </View>

      {error ? <Text style={[styles.error, { color: theme.accent }]}>{error}</Text> : null}

      <View style={styles.feedHeadRow}>
        <Text style={[styles.label, { color: theme.inkFaint, marginTop: 22, marginBottom: 8 }]}>
          {searchLabel ?? 'NEW ON ARXIV'}
        </Text>
        {searchLabel ? (
          <Pressable
            onPress={() => {
              setQueryText('');
              void loadFeed(category);
            }}
            hitSlop={8}
            style={{ marginTop: 14 }}
          >
            <Text style={[styles.clearSearch, { color: theme.accent }]}>Reset</Text>
          </Pressable>
        ) : null}
      </View>

      {!searchLabel ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chips}
        >
          {ARXIV_CATEGORIES.map((cat) => {
            const active = category === cat.id;
            return (
              <Pressable
                key={cat.id}
                onPress={() => setCategory(cat.id)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: active ? theme.accentSoft : theme.raised,
                    borderColor: active ? theme.accent : theme.line,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    {
                      color: active ? theme.accent : theme.inkSoft,
                      fontWeight: active ? '600' : '400',
                    },
                  ]}
                >
                  {cat.label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );

  return (
    <View style={[styles.screen, { backgroundColor: theme.paper, paddingTop: insets.top + 8 }]}>
      <StatusBar style={theme.dark ? 'light' : 'dark'} />
      <FlatList
        data={papers}
        keyExtractor={(p) => p.id}
        ListHeaderComponent={header}
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 40 }}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={loading}
            onRefresh={() => loadFeed(category)}
            tintColor={theme.inkFaint}
          />
        }
        ListEmptyComponent={
          loading ? (
            <ActivityIndicator style={{ marginTop: 40 }} color={theme.inkFaint} />
          ) : (
            <Text style={[styles.emptyText, { color: theme.inkFaint, marginTop: 30 }]}>
              Nothing came back from arXiv. Pull to try again.
            </Text>
          )
        }
        renderItem={({ item }) => {
          const addedDocId = addedIds[item.id];
          return (
            <Pressable
              onPress={() => addPaper(item)}
              style={({ pressed }) => [
                styles.card,
                {
                  backgroundColor: theme.raised,
                  borderColor: theme.dark ? theme.line : 'rgba(26, 23, 20, 0.06)',
                  opacity: pressed ? 0.92 : 1,
                },
              ]}
            >
              <Text style={[styles.cardTitle, { color: theme.ink, fontFamily: fonts.serif }]}>
                {item.title}
              </Text>
              <Text style={[styles.meta, { color: theme.inkFaint }]} numberOfLines={1}>
                {item.authors.slice(0, 3).join(', ')}
                {item.authors.length > 3 ? ' et al.' : ''} · {item.categories[0] ?? 'arXiv'}
              </Text>
              <Text style={[styles.abstract, { color: theme.inkSoft }]} numberOfLines={4}>
                {item.summary}
              </Text>
              <View style={styles.cardFoot}>
                <Text style={[styles.meta, { color: theme.inkFaint }]}>{item.id}</Text>
                {busy === item.id ? (
                  <ActivityIndicator size="small" color={theme.accent} />
                ) : (
                  <Text style={[styles.addMark, { color: theme.accent }]}>
                    {addedDocId ? 'Open →' : 'Add'}
                  </Text>
                )}
              </View>
            </Pressable>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  topRow: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between' },
  heading: { fontSize: 32, fontWeight: '700', letterSpacing: -0.4 },
  done: { fontSize: 16, fontWeight: '600' },
  label: { fontSize: 10.5, letterSpacing: 1.4, fontWeight: '700', marginTop: 22, marginBottom: 10 },
  importGrid: { flexDirection: 'row', gap: 10 },
  importCard: {
    flex: 1,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 14,
    minHeight: 68,
    justifyContent: 'center',
    gap: 3,
  },
  importTitle: { fontSize: 15, fontWeight: '600' },
  importSub: { fontSize: 12 },
  idRow: { flexDirection: 'row', gap: 8 },
  input: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 11,
    paddingHorizontal: 13,
    paddingVertical: 11,
    fontSize: 15.5,
  },
  getButton: {
    borderRadius: 11,
    paddingHorizontal: 18,
    minWidth: 66,
    alignItems: 'center',
    justifyContent: 'center',
  },
  getButtonText: { fontSize: 15, fontWeight: '600' },
  error: { fontSize: 13.5, marginTop: 10 },
  feedHeadRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  clearSearch: { fontSize: 13, fontWeight: '600' },
  chips: { gap: 7, paddingBottom: 14 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: { fontSize: 12.5 },
  emptyText: { fontSize: 14 },
  card: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    marginBottom: 12,
  },
  cardTitle: { fontSize: 18, fontWeight: '600', lineHeight: 24 },
  meta: { fontSize: 12, marginTop: 5 },
  abstract: { fontSize: 14, lineHeight: 20, marginTop: 9 },
  cardFoot: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 12,
  },
  addMark: { fontSize: 14.5, fontWeight: '600' },
});
