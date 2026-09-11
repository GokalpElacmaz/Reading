import React, { useMemo } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { DocRow, Highlight } from '../db';
import type { Block } from '../pdf/types';
import { fonts, useTheme } from '../theme';
import { agoShort } from '../util/time';
import { trimTo } from './typography';

/**
 * Re-entry, sized to the gap. Two days and you just carry on. Two weeks and you
 * get the last thing you actually read — the real sentences, not a summary of
 * them. Two months and you also get what you thought was worth marking.
 */

export type ReEntryDepth = 'none' | 'light' | 'rich';

export function depthForGap(lastReadAt: number | null, now = Date.now()): ReEntryDepth {
  if (!lastReadAt) return 'none';
  const days = (now - lastReadAt) / 86_400_000;
  if (days < 2) return 'none';
  if (days < 14) return 'light';
  return 'rich';
}

function precedingProse(blocks: Block[], from: number, count: number): { i: number; s: string }[] {
  const out: { i: number; s: string }[] = [];
  for (let i = Math.min(from, blocks.length - 1); i >= 0 && out.length < count; i--) {
    const b = blocks[i];
    if (b.t === 'figure' || b.t === 'caption') continue;
    if (b.s.length < 60) continue;
    out.unshift({ i, s: b.s });
  }
  return out;
}

export function ReEntry({
  doc,
  blocks,
  section,
  depth,
  highlights,
  onContinue,
}: {
  doc: DocRow;
  blocks: Block[];
  section: string | null;
  depth: Exclude<ReEntryDepth, 'none'>;
  highlights: Highlight[];
  onContinue: (blockIndex: number) => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();

  const passages = useMemo(
    () => precedingProse(blocks, doc.pos_block, depth === 'rich' ? 2 : 1),
    [blocks, depth, doc.pos_block]
  );

  const marks = depth === 'rich' ? highlights.slice(-3) : [];
  const backUpTo = passages.length ? passages[0].i : doc.pos_block;

  return (
    <View style={[styles.root, { backgroundColor: theme.paper }]}>
      <ScrollView
        contentContainerStyle={[
          styles.scroll,
          { paddingTop: insets.top + 56, paddingBottom: insets.bottom + 140 },
        ]}
      >
        <Text style={[styles.kicker, { color: theme.inkFaint }]}>
          LAST TIME · {agoShort(doc.last_read_at)}
        </Text>

        <Text style={[styles.title, { color: theme.ink, fontFamily: fonts.serif }]}>{doc.title}</Text>

        {section ? (
          <Text style={[styles.section, { color: theme.accent }]}>{section}</Text>
        ) : null}

        <View style={[styles.rule, { backgroundColor: theme.line }]} />

        <Text style={[styles.lead, { color: theme.inkSoft }]}>
          {depth === 'rich'
            ? 'You were here when you stopped:'
            : 'You had just reached this:'}
        </Text>

        {passages.map((p) => (
          <Text
            key={p.i}
            style={[styles.passage, { color: theme.ink, fontFamily: fonts.serif }]}
          >
            {trimTo(p.s, depth === 'rich' ? 420 : 300)}
          </Text>
        ))}

        {marks.length ? (
          <View style={styles.marks}>
            <Text style={[styles.kicker, { color: theme.inkFaint }]}>YOU MARKED</Text>
            {marks.map((h) => (
              <View key={h.id} style={styles.markRow}>
                <View style={[styles.markBar, { backgroundColor: theme.accent }]} />
                <Text style={[styles.mark, { color: theme.inkSoft, fontFamily: fonts.serif }]}>
                  {trimTo(h.text, 190)}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </ScrollView>

      <View
        style={[
          styles.actions,
          { paddingBottom: insets.bottom + 20, backgroundColor: theme.paper, borderTopColor: theme.line },
        ]}
      >
        <Pressable
          onPress={() => onContinue(doc.pos_block)}
          style={({ pressed }) => [
            styles.primary,
            { backgroundColor: theme.ink, opacity: pressed ? 0.82 : 1 },
          ]}
        >
          <Text style={[styles.primaryText, { color: theme.paper }]}>Continue reading</Text>
        </Pressable>

        {passages.length ? (
          <Pressable onPress={() => onContinue(backUpTo)} hitSlop={8} style={styles.secondary}>
            <Text style={[styles.secondaryText, { color: theme.inkFaint }]}>
              Start from these paragraphs instead
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  scroll: { paddingHorizontal: 24 },
  kicker: { fontSize: 11, letterSpacing: 1.4, fontWeight: '600' },
  title: { fontSize: 27, lineHeight: 34, marginTop: 14, fontWeight: '600' },
  section: { fontSize: 15, marginTop: 10, lineHeight: 21 },
  rule: { height: StyleSheet.hairlineWidth, marginVertical: 26 },
  lead: { fontSize: 14, marginBottom: 16 },
  passage: { fontSize: 18, lineHeight: 30, marginBottom: 18 },
  marks: { marginTop: 22, gap: 12 },
  markRow: { flexDirection: 'row', gap: 12, marginTop: 4 },
  markBar: { width: 2, borderRadius: 1 },
  mark: { flex: 1, fontSize: 15, lineHeight: 24 },
  actions: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 24,
    paddingTop: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 14,
  },
  primary: { borderRadius: 14, paddingVertical: 16, alignItems: 'center' },
  primaryText: { fontSize: 16, fontWeight: '600' },
  secondary: { alignItems: 'center' },
  secondaryText: { fontSize: 13 },
});
