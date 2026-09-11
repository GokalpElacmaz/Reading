import React, { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { listActive, type DocRow } from '../db';
import { progressOf } from '../library/shelf';
import { fonts, useTheme } from '../theme';
import { agoShort } from '../util/time';

/**
 * Switching is not failure. Getting tired of one argument and moving to another
 * is the behaviour this app is built around, so it lives one tap from the text.
 */
export function SwitchSheet({
  currentId,
  onPick,
  onOpenLibrary,
  onClose,
}: {
  currentId: string;
  onPick: (id: string) => void;
  onOpenLibrary: () => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [docs, setDocs] = useState<DocRow[]>([]);

  useEffect(() => {
    listActive(10).then(setDocs).catch(() => setDocs([]));
  }, []);

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={[styles.backdrop, { backgroundColor: theme.scrim }]} onPress={onClose} />
      <View
        style={[
          styles.sheet,
          { backgroundColor: theme.paper, paddingBottom: insets.bottom + 14, borderColor: theme.line },
        ]}
      >
        <View style={[styles.grabber, { backgroundColor: theme.line }]} />
        <Text style={[styles.heading, { color: theme.inkFaint }]}>READING NOW</Text>

        <ScrollView style={styles.list} bounces={false}>
          {docs.map((d) => {
            const pct = Math.round(progressOf(d) * 100);
            const active = d.id === currentId;
            return (
              <Pressable
                key={d.id}
                onPress={() => (active ? onClose() : onPick(d.id))}
                style={({ pressed }) => [styles.row, pressed && { backgroundColor: theme.accentSoft }]}
              >
                <View style={styles.rowText}>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.rowTitle,
                      { color: active ? theme.accent : theme.ink, fontFamily: fonts.serif },
                    ]}
                  >
                    {d.title}
                  </Text>
                  <Text style={[styles.rowMeta, { color: theme.inkFaint }]}>
                    {pct}% · {agoShort(d.last_read_at)}
                  </Text>
                </View>
                {active ? <Text style={[styles.here, { color: theme.accent }]}>here</Text> : null}
              </Pressable>
            );
          })}

          {!docs.length ? (
            <Text style={[styles.empty, { color: theme.inkFaint }]}>
              Nothing else open yet.
            </Text>
          ) : null}
        </ScrollView>

        <Pressable onPress={onOpenLibrary} style={styles.allRow} hitSlop={8}>
          <Text style={[styles.allText, { color: theme.inkSoft }]}>All reading →</Text>
        </Pressable>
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
    maxHeight: '72%',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingTop: 10,
  },
  grabber: { width: 38, height: 4, borderRadius: 2, alignSelf: 'center', marginBottom: 18 },
  heading: { fontSize: 11, letterSpacing: 1.4, fontWeight: '600', marginBottom: 6 },
  list: { flexGrow: 0 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 6,
    marginHorizontal: -6,
    borderRadius: 10,
    gap: 12,
  },
  rowText: { flex: 1, gap: 4 },
  rowTitle: { fontSize: 17, fontWeight: '500' },
  rowMeta: { fontSize: 12.5 },
  here: { fontSize: 12, letterSpacing: 0.4 },
  empty: { fontSize: 14, paddingVertical: 22 },
  allRow: { paddingTop: 16, paddingBottom: 4 },
  allText: { fontSize: 14 },
});
