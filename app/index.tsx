import * as Haptics from 'expo-haptics';
import { useFocusEffect, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BrandMark } from '../src/components/BrandMark';
import { SettingsModal } from '../src/components/SettingsModal';
import { deleteDocument, markFinished } from '../src/db';
import { useLibrary, type JobState } from '../src/library/LibraryProvider';
import { getShelf, KIND_LABEL, type ShelfCard } from '../src/library/shelf';
import { removeDoc } from '../src/storage/paths';
import { fonts, useTheme } from '../src/theme';

function livePrepMeta(job: JobState | undefined): string | null {
  if (!job) return null;
  if (job.phase === 'source') return 'reading author LaTeX…';
  if (job.phase === 'text') {
    return job.total ? `preparing · page ${job.page} of ${job.total}` : 'preparing…';
  }
  return null;
}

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
  const [showSettings, setShowSettings] = useState(false);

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

  // Auto-dismiss the quiet import toast after a few seconds.
  useEffect(() => {
    if (!library.lastImport) return;
    const timer = setTimeout(() => library.clearLastImport(), 6500);
    return () => clearTimeout(timer);
  }, [library]);

  const onImport = useCallback(() => {
    router.push('/add');
  }, [router]);

  const onCardLongPress = useCallback(
    (card: ShelfCard) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      Alert.alert(card.doc.title, undefined, [
        {
          text: 'Open',
          onPress: () => router.push(`/read/${card.doc.id}`),
        },
        {
          text: 'Mark as finished',
          onPress: async () => {
            await markFinished(card.doc.id, true);
            library.refresh();
            await load(true);
          },
        },
        {
          text: 'Remove from library',
          style: 'destructive',
          onPress: () => {
            Alert.alert(card.doc.title, 'Remove this permanently from Reading?', [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Remove',
                style: 'destructive',
                onPress: async () => {
                  await deleteDocument(card.doc.id);
                  removeDoc(card.doc.id);
                  library.refresh();
                  await load(true);
                },
              },
            ]);
          },
        },
        { text: 'Cancel', style: 'cancel' },
      ]);
    },
    [library, load, router]
  );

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
          paddingBottom: insets.bottom + 56,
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
          <View style={styles.brandRow}>
            <BrandMark size={24} />
            <Text style={[styles.wordmark, { color: theme.ink, fontFamily: fonts.serif }]}>
              Reading
            </Text>
          </View>
          <View style={styles.headerActions}>
            <Pressable
              onPress={() => setShowSettings(true)}
              hitSlop={10}
              style={styles.headerButton}
              accessibilityLabel="Preferences"
            >
              <Text style={[styles.headerButtonText, { color: theme.inkFaint }]}>Aa</Text>
            </Pressable>
            <Pressable onPress={() => router.push('/library')} hitSlop={10} style={styles.headerButton}>
              <Text style={[styles.headerButtonText, { color: theme.inkFaint }]}>all</Text>
            </Pressable>
            <Pressable
              onPress={onImport}
              hitSlop={10}
              style={styles.headerButton}
              accessibilityLabel="Add reading"
            >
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
                  job={library.jobs[card.doc.id]}
                  onPress={() => router.push(`/read/${card.doc.id}`)}
                  onLongPress={() => onCardLongPress(card)}
                />
              ))}
            </View>
          ))
        )}
      </ScrollView>

      {/* Quiet feedback when a document arrives via share sheet or Add */}
      {library.lastImport ? (
        <View
          style={[
            styles.importToast,
            {
              bottom: insets.bottom + 16,
              backgroundColor: theme.raised,
              borderColor: theme.line,
            },
          ]}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[styles.importKicker, { color: theme.inkFaint }]}>
              {library.lastImport.alreadyHad ? 'ALREADY ON YOUR SHELF' : 'ADDED TO READING'}
            </Text>
            <Text numberOfLines={1} style={[styles.importTitle, { color: theme.ink, fontFamily: fonts.serif }]}>
              {library.lastImport.title}
            </Text>
          </View>
          <Pressable
            onPress={() => {
              const targetId = library.lastImport?.id;
              library.clearLastImport();
              if (targetId) router.push(`/read/${targetId}`);
            }}
            hitSlop={8}
            style={[styles.importOpen, { backgroundColor: theme.ink }]}
          >
            <Text style={[styles.importOpenText, { color: theme.paper }]}>Read</Text>
          </Pressable>
          <Pressable onPress={library.clearLastImport} hitSlop={8}>
            <Text style={[styles.importClose, { color: theme.inkFaint }]}>×</Text>
          </Pressable>
        </View>
      ) : null}

      {showSettings ? <SettingsModal onClose={() => setShowSettings(false)} /> : null}
    </View>
  );
}

function Card({
  card,
  job,
  onPress,
  onLongPress,
}: {
  card: ShelfCard;
  job?: JobState;
  onPress: () => void;
  onLongPress: () => void;
}) {
  const theme = useTheme();
  const showBar = card.kind !== 'new' && card.progress > 0.005;
  const prepText = card.preparing ? livePrepMeta(job) ?? card.meta : card.meta;

  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={420}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: theme.raised,
          borderColor: theme.dark ? theme.line : 'rgba(26, 23, 20, 0.06)',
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

      <View style={styles.metaRow}>
        {card.preparing ? (
          <ActivityIndicator size="small" color={theme.inkFaint} style={{ transform: [{ scale: 0.7 }] }} />
        ) : null}
        <Text style={[styles.cardMeta, { color: theme.inkFaint }]}>{prepText}</Text>
      </View>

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
              opacity: 0.65,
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
      <BrandMark size={52} style={{ marginBottom: 4 }} />
      <Text style={[styles.emptyTitle, { color: theme.ink, fontFamily: fonts.serif }]}>
        Nothing on the shelf yet.
      </Text>
      <Text style={[styles.emptyBody, { color: theme.inkSoft }]}>
        Add a few PDFs or arXiv papers and this screen turns into six doors: two you are already
        inside, two you have just collected, two that were slipping away.
      </Text>
      <Pressable
        onPress={onImport}
        style={({ pressed }) => [
          styles.emptyButton,
          { backgroundColor: theme.ink, opacity: pressed ? 0.85 : 1 },
        ]}
      >
        <Text style={[styles.emptyButtonText, { color: theme.paper }]}>Add a reading</Text>
      </Pressable>
      <Text style={[styles.emptyHint, { color: theme.inkFaint }]}>
        Or share any PDF to Reading from Safari, Mail, or Files.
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
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  wordmark: { fontSize: 22, fontWeight: '600', letterSpacing: -0.2 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  headerButton: { paddingHorizontal: 9, paddingVertical: 6, minWidth: 32, alignItems: 'center' },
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
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 },
  cardMeta: { fontSize: 12.5 },
  cardLocation: { fontSize: 13, lineHeight: 19, marginTop: 6 },
  track: { height: 2, borderRadius: 1, marginTop: 14, overflow: 'hidden' },
  empty: { paddingTop: 48, gap: 14 },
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
  importToast: {
    position: 'absolute',
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  importKicker: { fontSize: 9.5, letterSpacing: 1.2, fontWeight: '700' },
  importTitle: { fontSize: 15, fontWeight: '600' },
  importOpen: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 9 },
  importOpenText: { fontSize: 13, fontWeight: '600' },
  importClose: { fontSize: 18, lineHeight: 20, paddingHorizontal: 4 },
});
