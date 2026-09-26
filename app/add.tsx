import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { fetchPaper, fetchRecent, normalizeArxivId, type ArxivPaper } from '../src/arxiv/api';
import { useLibrary } from '../src/library/LibraryProvider';
import { fonts, useTheme } from '../src/theme';

/**
 * Capture, in three shapes: what was posted to arXiv today, one paper you
 * already know the number of, and a file from the phone.
 */
export default function AddScreen() {
  const theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const library = useLibrary();

  const [papers, setPapers] = useState<ArxivPaper[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [idText, setIdText] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [added, setAdded] = useState<Record<string, true>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setPapers(await fetchRecent(10));
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const add = useCallback(
    async (paper: ArxivPaper) => {
      setBusy(paper.id);
      try {
        await library.ingestArxiv(paper);
        setAdded((prev) => ({ ...prev, [paper.id]: true }));
      } catch (e: any) {
        setError(String(e?.message ?? e));
      } finally {
        setBusy(null);
      }
    },
    [library]
  );

  const addById = useCallback(async () => {
    const id = normalizeArxivId(idText);
    if (!id) {
      setError('That does not look like an arXiv number.');
      return;
    }
    Keyboard.dismiss();
    setBusy(id);
    setError(null);
    try {
      const paper = await fetchPaper(id);
      if (!paper) {
        setError(`arXiv has nothing at ${id}.`);
        return;
      }
      await library.ingestArxiv(paper);
      setAdded((prev) => ({ ...prev, [paper.id]: true }));
      setIdText('');
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setBusy(null);
    }
  }, [idText, library]);

  const pickFile = useCallback(async () => {
    try {
      const results = await library.importViaPicker();
      if (results.length) router.back();
    } catch (e: any) {
      setError(String(e?.message ?? e));
    }
  }, [library, router]);

  const pickTexFile = useCallback(async () => {
    try {
      const result = await library.importTexViaPicker();
      if (result) router.back();
    } catch (e: any) {
      setError(String(e?.message ?? e));
    }
  }, [library, router]);

  const header = (
    <View>
      <View style={styles.topRow}>
        <Text style={[styles.heading, { color: theme.ink, fontFamily: fonts.serif }]}>Add</Text>
        <Pressable onPress={() => router.back()} hitSlop={12}>
          <Text style={[styles.done, { color: theme.inkFaint }]}>done</Text>
        </Pressable>
      </View>

      <Text style={[styles.label, { color: theme.inkFaint }]}>BY ARXIV NUMBER</Text>
      <View style={styles.idRow}>
        <TextInput
          value={idText}
          onChangeText={setIdText}
          placeholder="1609.08810"
          placeholderTextColor={theme.inkFaint}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="go"
          onSubmitEditing={addById}
          style={[
            styles.input,
            { color: theme.ink, borderColor: theme.line, backgroundColor: theme.raised },
          ]}
        />
        <Pressable
          onPress={addById}
          style={[styles.getButton, { backgroundColor: theme.ink }]}
          disabled={!idText.trim()}
        >
          <Text style={[styles.getButtonText, { color: theme.paper }]}>get</Text>
        </Pressable>
      </View>

      <Pressable onPress={pickFile} style={[styles.fileRow, { borderColor: theme.line }]}>
        <Text style={[styles.fileText, { color: theme.inkSoft }]}>Or choose a PDF from this phone</Text>
      </Pressable>

      <Pressable onPress={pickTexFile} style={[styles.sourceRow, { borderColor: theme.line }]}>
        <Text style={[styles.fileText, { color: theme.inkSoft }]}>Or open TeX files or a ZIP project</Text>
      </Pressable>

      {error ? <Text style={[styles.error, { color: theme.accent }]}>{error}</Text> : null}

      <Text style={[styles.label, { color: theme.inkFaint, marginTop: 26 }]}>
        NEW ON ARXIV · PHYSICS AND MATHEMATICS
      </Text>
    </View>
  );

  return (
    <View style={[styles.screen, { backgroundColor: theme.paper, paddingTop: insets.top + 8 }]}>
      <FlatList
        data={papers}
        keyExtractor={(p) => p.id}
        ListHeaderComponent={header}
        contentContainerStyle={{ paddingHorizontal: 22, paddingBottom: insets.bottom + 40 }}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl refreshing={loading} onRefresh={load} tintColor={theme.inkFaint} />
        }
        ListEmptyComponent={
          loading ? (
            <ActivityIndicator style={{ marginTop: 40 }} color={theme.inkFaint} />
          ) : (
            <Text style={[styles.fileText, { color: theme.inkFaint, marginTop: 30 }]}>
              Nothing came back from arXiv. Pull to try again.
            </Text>
          )
        }
        renderItem={({ item }) => {
          const isAdded = added[item.id];
          return (
            <Pressable
              onPress={() => !isAdded && add(item)}
              style={[styles.card, { backgroundColor: theme.raised }]}
            >
              <Text style={[styles.cardTitle, { color: theme.ink, fontFamily: fonts.serif }]}>
                {item.title}
              </Text>
              <Text style={[styles.meta, { color: theme.inkFaint }]} numberOfLines={1}>
                {item.authors.slice(0, 3).join(', ')}
                {item.authors.length > 3 ? ' et al.' : ''} · {item.categories[0] ?? 'arXiv'}
              </Text>
              <Text style={[styles.abstract, { color: theme.inkSoft }]} numberOfLines={5}>
                {item.summary}
              </Text>
              <View style={styles.cardFoot}>
                <Text style={[styles.meta, { color: theme.inkFaint }]}>{item.id}</Text>
                {busy === item.id ? (
                  <ActivityIndicator size="small" color={theme.inkFaint} />
                ) : (
                  <Text style={[styles.addMark, { color: isAdded ? theme.inkFaint : theme.accent }]}>
                    {isAdded ? 'on the shelf' : 'add'}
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
  heading: { fontSize: 34, fontWeight: '700', letterSpacing: -0.4 },
  done: { fontSize: 16 },
  label: { fontSize: 11, letterSpacing: 1.4, marginTop: 24, marginBottom: 10 },
  idRow: { flexDirection: 'row', gap: 10 },
  input: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 17,
  },
  getButton: { borderRadius: 10, paddingHorizontal: 20, justifyContent: 'center' },
  getButtonText: { fontSize: 16, fontWeight: '600' },
  fileRow: {
    marginTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 14,
  },
  fileText: { fontSize: 15 },
  sourceRow: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 14,
  },
  error: { fontSize: 14, marginTop: 12 },
  card: { borderRadius: 14, padding: 16, marginBottom: 12 },
  cardTitle: { fontSize: 19, fontWeight: '700', lineHeight: 25 },
  meta: { fontSize: 12, marginTop: 6 },
  abstract: { fontSize: 14, lineHeight: 20, marginTop: 10 },
  cardFoot: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 12,
  },
  addMark: { fontSize: 15, fontWeight: '600' },
});
