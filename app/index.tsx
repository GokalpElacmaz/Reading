import * as Haptics from 'expo-haptics';
import { useFocusEffect, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useLibrary } from '../src/library/LibraryProvider';
import { getShelf, KIND_LABEL, type ShelfCard } from '../src/library/shelf';
import { fonts, useTheme } from '../src/theme';

/**
 * Pick One. Six doors, chosen for you, stable while you look at them.
 * No inbox, no streak, no goal, nothing to clear.
 */
export default function Home() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const library = useLibrary();

  const [cards, setCards] = useState<ShelfCard[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (force = false) => {
    try {
      setCards(await getShelf(force ? { force: true } : undefined));
    } catch (e) {
      console.warn('[shelf]', e);
      setCards([]);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load, library.version])
  );

  // Capture is its own screen now: arXiv's new postings, a paper by number, or
  // a file from the phone.
  const onImport = useCallback(() => {
    router.push('/add');
  }, [router]);

  const grouped: { kind: ShelfCard['kind']; items: ShelfCard[] }[] = [];
  for (const card of cards ?? []) {
    const last = grouped[grouped.length - 1];
    if (last && last.kind === card.kind) last.items.push(card);
    else grouped.push({ kind: card.kind, items: [card] });
  }

  return (
    <View style={[styles.root, { backgroundColor: theme.paper }]}>
      <StatusBar style={theme.dark ? 'light' : 'dark'} />

      <ScrollView
        contentContainerStyle={{
          paddingTop: insets.top + 18,
          paddingBottom: insets.bottom + 40,
          paddingHorizontal: 20,
        }}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            tintColor={theme.inkFaint}
            onRefresh={async () => {
              setRefreshing(true);
              await load(true);
              setRefreshing(false);
            }}
          />
        }
      >
        <View style={styles.header}>
          <Text style={[styles.wordmark, { color: theme.ink, fontFamily: fonts.serif }]}>Reading</Text>
          <View style={styles.headerActions}>
            <Pressable onPress={() => router.push('/library')} hitSlop={10} style={styles.headerButton}>
              <Text style={[styles.headerButtonText, { color: theme.inkFaint }]}>all</Text>
            </Pressable>
            <Pressable onPress={onImport} hitSlop={10} style={styles.headerButton}>
              <Text style={[styles.plus, { color: theme.ink }]}>+</Text>
            </Pressable>
          </View>
        </View>

        {cards === null ? (
          <View style={styles.loading}>
            <ActivityIndicator color={theme.inkFaint} />
          </View>
        ) : cards.length === 0 ? (
          <Empty onImport={onImport} />
        ) : (
          grouped.map((group, gi) => (
            <View key={`${group.kind}-${gi}`} style={styles.group}>
              <Text style={[styles.kicker, { color: theme.inkFaint }]}>
                {KIND_LABEL[group.kind].toUpperCase()}
              </Text>
              {group.items.map((card) => (
                <Card
                  key={card.doc.id}
                  card={card}
                  onPress={() => router.push(`/read/${card.doc.id}`)}
                />
              ))}
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );
}

function Card({ card, onPress }: { card: ShelfCard; onPress: () => void }) {
  const theme = useTheme();
  const showBar = card.kind !== 'new' && card.progress > 0.005;

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: theme.raised,
          borderColor: theme.dark ? theme.line : 'transparent',
          transform: [{ scale: pressed ? 0.988 : 1 }],
        },
      ]}
    >
      <Text
        numberOfLines={3}
        style={[styles.cardTitle, { color: theme.ink, fontFamily: fonts.serif }]}
      >
        {card.doc.title}
      </Text>

      {card.doc.author ? (
        <Text numberOfLines={1} style={[styles.cardAuthor, { color: theme.inkSoft }]}>
          {card.doc.author}
        </Text>
      ) : null}

      <Text style={[styles.cardMeta, { color: theme.inkFaint }]}>{card.meta}</Text>

      {card.location ? (
        <Text numberOfLines={2} style={[styles.cardLocation, { color: theme.accent }]}>
          {card.location}
        </Text>
      ) : null}

      {showBar ? (
        <View style={[styles.track, { backgroundColor: theme.line }]}>
          <View
            style={{
              height: 2,
              borderRadius: 1,
              width: `${Math.max(1.5, card.progress * 100)}%`,
              backgroundColor: theme.accent,
              opacity: 0.6,
            }}
          />
        </View>
      ) : null}
    </Pressable>
  );
}

function Empty({ onImport }: { onImport: () => void }) {
  const theme = useTheme();
  return (
    <View style={styles.empty}>
      <Text style={[styles.emptyTitle, { color: theme.ink, fontFamily: fonts.serif }]}>
        Nothing on the shelf yet.
      </Text>
      <Text style={[styles.emptyBody, { color: theme.inkSoft }]}>
        Add a few PDFs and this screen turns into six doors: two you are already inside, two you have
        just collected, two that were slipping away.
      </Text>
      <Pressable
        onPress={onImport}
        style={({ pressed }) => [
          styles.emptyButton,
          { backgroundColor: theme.ink, opacity: pressed ? 0.85 : 1 },
        ]}
      >
        <Text style={[styles.emptyButtonText, { color: theme.paper }]}>Add a PDF</Text>
      </Pressable>
      <Text style={[styles.emptyHint, { color: theme.inkFaint }]}>
        Or share one to Reading from Safari, Mail, or Files.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 26,
  },
  wordmark: { fontSize: 22, fontWeight: '600', letterSpacing: -0.2 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  headerButton: { paddingHorizontal: 10, paddingVertical: 6, minWidth: 34, alignItems: 'center' },
  headerButtonText: { fontSize: 14 },
  plus: { fontSize: 26, lineHeight: 28, fontWeight: '300' },
  loading: { paddingTop: 80, alignItems: 'center' },
  group: { marginBottom: 28 },
  kicker: { fontSize: 10.5, letterSpacing: 1.6, fontWeight: '700', marginBottom: 10, marginLeft: 2 },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 16,
    marginBottom: 10,
    gap: 5,
  },
  cardTitle: { fontSize: 19, lineHeight: 26, fontWeight: '600' },
  cardAuthor: { fontSize: 13.5 },
  cardMeta: { fontSize: 12.5, marginTop: 2 },
  cardLocation: { fontSize: 13, lineHeight: 19, marginTop: 6 },
  track: { height: 2, borderRadius: 1, marginTop: 14, overflow: 'hidden' },
  empty: { paddingTop: 60, gap: 16 },
  emptyTitle: { fontSize: 24, fontWeight: '600' },
  emptyBody: { fontSize: 15, lineHeight: 24 },
  emptyButton: {
    marginTop: 10,
    alignSelf: 'flex-start',
    paddingHorizontal: 22,
    paddingVertical: 13,
    borderRadius: 12,
  },
  emptyButtonText: { fontSize: 15, fontWeight: '600' },
  emptyHint: { fontSize: 13, lineHeight: 20 },
});
