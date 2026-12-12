import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { Highlight } from '../db';
import type { Block } from '../pdf/types';
import { fonts, useTheme } from '../theme';
import { trimTo } from './typography';

type Tab = 'contents' | 'marks' | 'find';

type HeadingItem = {
  index: number;
  level: 1 | 2 | 3;
  title: string;
  page: number;
};

type FindHit = {
  index: number;
  page: number;
  section: string | null;
  before: string;
  match: string;
  after: string;
};

/**
 * Quiet navigation drawer for a document: Contents, Marks (highlights),
 * instant Find in Document, Page Jump, and optional arXiv source linking.
 */
export function ContentsSheet({
  blocks,
  sections,
  highlights,
  currentBlock,
  pageCount,
  isTexSource,
  initialTab = 'contents',
  onJumpBlock,
  onJumpPage,
  onRemoveHighlight,
  onLinkArxiv,
  onExportDebug,
  onClose,
}: {
  blocks: Block[];
  sections: (string | null)[];
  highlights: Highlight[];
  currentBlock: number;
  pageCount: number;
  isTexSource: boolean;
  initialTab?: Tab;
  onJumpBlock: (index: number) => void;
  onJumpPage: (page: number) => void;
  onRemoveHighlight: (blockIndex: number) => void;
  onLinkArxiv?: (arxivInput: string) => Promise<{ ok: boolean; message: string }>;
  onExportDebug?: (note: string) => Promise<{ ok: boolean; message: string }>;
  onClose: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<Tab>(initialTab);
  const [query, setQuery] = useState('');
  const [pageInput, setPageInput] = useState('');
  const [arxivOpen, setArxivOpen] = useState(false);
  const [arxivId, setArxivId] = useState('');
  const [linking, setLinking] = useState(false);
  const [linkStatus, setLinkStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [debugOpen, setDebugOpen] = useState(false);
  const [debugNote, setDebugNote] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const headings = useMemo<HeadingItem[]>(() => {
    const out: HeadingItem[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.t === 'h1' || b.t === 'h2' || b.t === 'h3') {
        const title = b.s.trim();
        if (!title) continue;
        out.push({
          index: i,
          level: b.t === 'h1' ? 1 : b.t === 'h2' ? 2 : 3,
          title,
          page: b.p,
        });
      }
    }
    return out;
  }, [blocks]);

  const activeHeadingIndex = useMemo(() => {
    let active = -1;
    for (const h of headings) {
      if (h.index <= currentBlock) active = h.index;
      else break;
    }
    return active;
  }, [currentBlock, headings]);

  const hits = useMemo<FindHit[]>(() => {
    const q = query.trim();
    if (q.length < 2) return [];
    const lower = q.toLowerCase();
    const out: FindHit[] = [];
    for (let i = 0; i < blocks.length && out.length < 60; i++) {
      const b = blocks[i];
      const text = (b.s || b.raw || b.latex || '').trim();
      if (!text) continue;
      const at = text.toLowerCase().indexOf(lower);
      if (at < 0) continue;
      const start = Math.max(0, at - 48);
      const end = Math.min(text.length, at + q.length + 72);
      out.push({
        index: i,
        page: b.p,
        section: sections[i] ?? null,
        before: (start > 0 ? '…' : '') + text.slice(start, at),
        match: text.slice(at, at + q.length),
        after: text.slice(at + q.length, end) + (end < text.length ? '…' : ''),
      });
    }
    return out;
  }, [blocks, query, sections]);

  const submitPageJump = () => {
    const n = Number(pageInput.trim());
    if (!Number.isFinite(n) || n < 1) return;
    Keyboard.dismiss();
    const clamped = Math.max(1, Math.min(pageCount || n, Math.round(n)));
    onJumpPage(clamped);
    onClose();
  };

  const submitArxiv = async () => {
    if (!onLinkArxiv || !arxivId.trim() || linking) return;
    Keyboard.dismiss();
    setLinking(true);
    setLinkStatus(null);
    try {
      const res = await onLinkArxiv(arxivId.trim());
      setLinkStatus({ ok: res.ok, text: res.message });
      if (res.ok) {
        setArxivId('');
        setTimeout(onClose, 900);
      }
    } catch (e: any) {
      setLinkStatus({ ok: false, text: String(e?.message ?? 'Could not fetch arXiv source.') });
    } finally {
      setLinking(false);
    }
  };

  const submitDebugExport = async () => {
    if (!onExportDebug || exporting) return;
    Keyboard.dismiss();
    setExporting(true);
    setExportStatus(null);
    try {
      const res = await onExportDebug(debugNote);
      setExportStatus({ ok: res.ok, text: res.message });
      if (res.ok) setDebugNote('');
    } catch (e: any) {
      setExportStatus({ ok: false, text: String(e?.message ?? 'Could not create debug bundle.') });
    } finally {
      setExporting(false);
    }
  };

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={[styles.backdrop, { backgroundColor: theme.scrim }]} onPress={onClose} />
      <View
        style={[
          styles.sheet,
          {
            backgroundColor: theme.paper,
            borderColor: theme.line,
            paddingBottom: insets.bottom + 14,
          },
        ]}
      >
        <View style={[styles.grabber, { backgroundColor: theme.line }]} />

        <View style={[styles.tabs, { borderBottomColor: theme.line }]}>
          {(
            [
              ['contents', 'Contents'],
              ['marks', `Marks${highlights.length ? ` (${highlights.length})` : ''}`],
              ['find', 'Find'],
            ] as const
          ).map(([id, label]) => {
            const active = tab === id;
            return (
              <Pressable
                key={id}
                onPress={() => setTab(id)}
                style={[
                  styles.tab,
                  active && { borderBottomColor: theme.accent, borderBottomWidth: 2 },
                ]}
              >
                <Text
                  style={[
                    styles.tabText,
                    {
                      color: active ? theme.ink : theme.inkFaint,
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

        {tab === 'contents' ? (
          <ScrollView
            style={styles.body}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {pageCount > 1 ? (
              <View style={[styles.jumpRow, { borderBottomColor: theme.line }]}>
                <Text style={[styles.jumpLabel, { color: theme.inkFaint }]}>
                  GO TO PAGE (1–{pageCount})
                </Text>
                <View style={styles.jumpControls}>
                  <TextInput
                    value={pageInput}
                    onChangeText={setPageInput}
                    placeholder="Page"
                    placeholderTextColor={theme.inkFaint}
                    keyboardType="number-pad"
                    returnKeyType="go"
                    onSubmitEditing={submitPageJump}
                    style={[
                      styles.pageInput,
                      {
                        color: theme.ink,
                        backgroundColor: theme.raised,
                        borderColor: theme.line,
                      },
                    ]}
                  />
                  <Pressable
                    onPress={submitPageJump}
                    style={[styles.jumpBtn, { backgroundColor: theme.ink }]}
                  >
                    <Text style={[styles.jumpBtnText, { color: theme.paper }]}>Go</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      onJumpBlock(0);
                      onClose();
                    }}
                    style={[styles.quickBtn, { borderColor: theme.line }]}
                  >
                    <Text style={[styles.quickBtnText, { color: theme.inkSoft }]}>Start</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {headings.length ? (
              headings.map((h) => {
                const active = h.index === activeHeadingIndex;
                return (
                  <Pressable
                    key={h.index}
                    onPress={() => {
                      onJumpBlock(h.index);
                      onClose();
                    }}
                    style={({ pressed }) => [
                      styles.headingRow,
                      { paddingLeft: (h.level - 1) * 14 + 6 },
                      pressed && { backgroundColor: theme.accentSoft },
                    ]}
                  >
                    <Text
                      numberOfLines={2}
                      style={[
                        styles.headingTitle,
                        {
                          color: active ? theme.accent : h.level === 1 ? theme.ink : theme.inkSoft,
                          fontFamily: h.level <= 2 ? fonts.serif : fonts.sans,
                          fontWeight: active || h.level === 1 ? '600' : '400',
                          fontSize: h.level === 1 ? 16 : h.level === 2 ? 15 : 13.5,
                        },
                      ]}
                    >
                      {h.title}
                    </Text>
                    <Text style={[styles.pageNum, { color: active ? theme.accent : theme.inkFaint }]}>
                      p.{h.page}
                    </Text>
                  </Pressable>
                );
              })
            ) : (
              <Text style={[styles.empty, { color: theme.inkFaint }]}>
                No section headings detected in this document. Use Go to page or Find above.
              </Text>
            )}

            {!isTexSource && onLinkArxiv ? (
              <View style={[styles.arxivBox, { borderTopColor: theme.line }]}>
                <Pressable onPress={() => setArxivOpen((v) => !v)} hitSlop={8}>
                  <Text style={[styles.arxivLink, { color: theme.accent }]}>
                    {arxivOpen ? 'Hide arXiv source linker' : 'Is this an arXiv paper? Link its LaTeX source →'}
                  </Text>
                </Pressable>
                {arxivOpen ? (
                  <View style={styles.arxivForm}>
                    <Text style={[styles.arxivHint, { color: theme.inkFaint }]}>
                      Enter an arXiv ID or URL to rebuild this document from the author’s original LaTeX.
                    </Text>
                    <View style={styles.jumpControls}>
                      <TextInput
                        value={arxivId}
                        onChangeText={setArxivId}
                        placeholder="e.g. 2003.12291"
                        placeholderTextColor={theme.inkFaint}
                        autoCapitalize="none"
                        autoCorrect={false}
                        returnKeyType="go"
                        onSubmitEditing={submitArxiv}
                        style={[
                          styles.arxivInput,
                          {
                            color: theme.ink,
                            backgroundColor: theme.raised,
                            borderColor: theme.line,
                          },
                        ]}
                      />
                      <Pressable
                        onPress={submitArxiv}
                        disabled={linking || !arxivId.trim()}
                        style={[styles.jumpBtn, { backgroundColor: theme.ink }]}
                      >
                        {linking ? (
                          <ActivityIndicator size="small" color={theme.paper} />
                        ) : (
                          <Text style={[styles.jumpBtnText, { color: theme.paper }]}>Link</Text>
                        )}
                      </Pressable>
                    </View>
                    {linkStatus ? (
                      <Text
                        style={[
                          styles.linkStatus,
                          { color: linkStatus.ok ? theme.accent : theme.inkSoft },
                        ]}
                      >
                        {linkStatus.text}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}

            {onExportDebug ? (
              <View style={[styles.arxivBox, { borderTopColor: theme.line }]}>
                <Pressable onPress={() => setDebugOpen((v) => !v)} hitSlop={8}>
                  <Text style={[styles.arxivLink, { color: theme.inkSoft }]}>
                    {debugOpen
                      ? 'Hide debug bundle export'
                      : 'Spot a layout mistake? Share PDF + output (.zip) →'}
                  </Text>
                </Pressable>
                {debugOpen ? (
                  <View style={styles.arxivForm}>
                    <Text style={[styles.arxivHint, { color: theme.inkFaint }]}>
                      Packages the original PDF, generated layout, current page context, and rendered equation crops into one .zip for AirDrop or Files.
                    </Text>
                    <View style={styles.jumpControls}>
                      <TextInput
                        value={debugNote}
                        onChangeText={setDebugNote}
                        placeholder="Optional note (e.g. p.4 widetext eq)"
                        placeholderTextColor={theme.inkFaint}
                        returnKeyType="done"
                        onSubmitEditing={submitDebugExport}
                        style={[
                          styles.arxivInput,
                          {
                            color: theme.ink,
                            backgroundColor: theme.raised,
                            borderColor: theme.line,
                          },
                        ]}
                      />
                      <Pressable
                        onPress={submitDebugExport}
                        disabled={exporting}
                        style={[styles.jumpBtn, { backgroundColor: theme.accent }]}
                      >
                        {exporting ? (
                          <ActivityIndicator size="small" color={theme.paper} />
                        ) : (
                          <Text style={[styles.jumpBtnText, { color: theme.paper }]}>Share</Text>
                        )}
                      </Pressable>
                    </View>
                    {exportStatus ? (
                      <Text
                        style={[
                          styles.linkStatus,
                          { color: exportStatus.ok ? theme.accent : theme.inkSoft },
                        ]}
                      >
                        {exportStatus.text}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}
          </ScrollView>
        ) : null}

        {tab === 'marks' ? (
          <ScrollView style={styles.body} showsVerticalScrollIndicator={false}>
            {highlights.length ? (
              highlights.map((h) => (
                <View key={h.id} style={[styles.markRow, { borderBottomColor: theme.line }]}>
                  <Pressable
                    onPress={() => {
                      onJumpBlock(h.block_index);
                      onClose();
                    }}
                    style={styles.markContent}
                  >
                    <View style={[styles.markBar, { backgroundColor: theme.accent }]} />
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={[styles.markText, { color: theme.ink, fontFamily: fonts.serif }]}>
                        {trimTo(h.text, 220)}
                      </Text>
                      <Text style={[styles.markMeta, { color: theme.inkFaint }]}>
                        p. {h.page}
                        {sections[h.block_index] ? ` · ${sections[h.block_index]}` : ''}
                      </Text>
                    </View>
                  </Pressable>
                  <Pressable
                    onPress={() => onRemoveHighlight(h.block_index)}
                    hitSlop={10}
                    style={styles.removeBtn}
                  >
                    <Text style={[styles.removeText, { color: theme.inkFaint }]}>×</Text>
                  </Pressable>
                </View>
              ))
            ) : (
              <Text style={[styles.empty, { color: theme.inkFaint }]}>
                Long-press any paragraph while reading to mark it. Your marked passages appear here
                and on re-entry cards when you return later.
              </Text>
            )}
          </ScrollView>
        ) : null}

        {tab === 'find' ? (
          <View style={styles.findWrap}>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Search within this reading"
              placeholderTextColor={theme.inkFaint}
              autoFocus
              autoCorrect={false}
              clearButtonMode="while-editing"
              returnKeyType="search"
              style={[
                styles.findInput,
                {
                  color: theme.ink,
                  backgroundColor: theme.raised,
                  borderColor: theme.line,
                },
              ]}
            />
            <ScrollView
              style={styles.body}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {query.trim().length < 2 ? (
                <Text style={[styles.empty, { color: theme.inkFaint }]}>
                  Type at least two characters to search text and equations in this paper.
                </Text>
              ) : hits.length === 0 ? (
                <Text style={[styles.empty, { color: theme.inkFaint }]}>
                  No matches for “{query.trim()}”.
                </Text>
              ) : (
                <>
                  <Text style={[styles.hitCount, { color: theme.inkFaint }]}>
                    {hits.length}
                    {hits.length >= 60 ? '+' : ''} match{hits.length === 1 ? '' : 'es'}
                  </Text>
                  {hits.map((hit, idx) => (
                    <Pressable
                      key={`${hit.index}-${idx}`}
                      onPress={() => {
                        onJumpBlock(hit.index);
                        onClose();
                      }}
                      style={({ pressed }) => [
                        styles.hitRow,
                        { borderBottomColor: theme.line },
                        pressed && { backgroundColor: theme.accentSoft },
                      ]}
                    >
                      <Text style={[styles.hitMeta, { color: theme.accent }]}>
                        p. {hit.page}
                        {hit.section ? ` · ${hit.section}` : ''}
                      </Text>
                      <Text
                        numberOfLines={3}
                        style={[styles.hitSnippet, { color: theme.inkSoft, fontFamily: fonts.serif }]}
                      >
                        {hit.before}
                        <Text
                          style={{
                            color: theme.ink,
                            backgroundColor: theme.accentSoft,
                            fontWeight: '700',
                          }}
                        >
                          {hit.match}
                        </Text>
                        {hit.after}
                      </Text>
                    </Pressable>
                  ))}
                </>
              )}
            </ScrollView>
          </View>
        ) : null}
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
    height: '76%',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingTop: 10,
  },
  grabber: { width: 38, height: 4, borderRadius: 2, alignSelf: 'center', marginBottom: 12 },
  tabs: {
    flexDirection: 'row',
    borderBottomWidth: StyleSheet.hairlineWidth,
    marginBottom: 12,
  },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 10 },
  tabText: { fontSize: 14 },
  body: { flex: 1 },
  jumpRow: {
    paddingBottom: 14,
    marginBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  jumpLabel: { fontSize: 10.5, letterSpacing: 1.3, fontWeight: '700' },
  jumpControls: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  pageInput: {
    width: 84,
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  jumpBtn: {
    height: 38,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  jumpBtnText: { fontSize: 14, fontWeight: '600' },
  quickBtn: {
    height: 38,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickBtnText: { fontSize: 13 },
  headingRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
    paddingVertical: 11,
    paddingRight: 6,
    marginHorizontal: -6,
    borderRadius: 10,
  },
  headingTitle: { flex: 1, lineHeight: 22 },
  pageNum: { fontSize: 12 },
  empty: { fontSize: 14, lineHeight: 22, paddingVertical: 24 },
  arxivBox: {
    marginTop: 18,
    paddingTop: 14,
    paddingBottom: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  arxivLink: { fontSize: 13.5, fontWeight: '500' },
  arxivForm: { gap: 8 },
  arxivHint: { fontSize: 12.5, lineHeight: 18 },
  arxivInput: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  linkStatus: { fontSize: 13 },
  markRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  markContent: { flex: 1, flexDirection: 'row', gap: 12 },
  markBar: { width: 2.5, borderRadius: 2 },
  markText: { fontSize: 15, lineHeight: 22 },
  markMeta: { fontSize: 12 },
  removeBtn: { paddingHorizontal: 6, paddingVertical: 2 },
  removeText: { fontSize: 20, lineHeight: 22 },
  findWrap: { flex: 1, gap: 10 },
  findInput: {
    height: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  hitCount: { fontSize: 11.5, letterSpacing: 0.4, marginBottom: 6 },
  hitRow: {
    paddingVertical: 12,
    paddingHorizontal: 6,
    marginHorizontal: -6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 4,
    borderRadius: 8,
  },
  hitMeta: { fontSize: 11.5, fontWeight: '500' },
  hitSnippet: { fontSize: 14.5, lineHeight: 21 },
});
