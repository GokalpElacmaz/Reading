import React, { useEffect, useState } from 'react';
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

import { setMeta } from '../db';
import {
  checkMathOcrHealth,
  getMathOcrEndpoint,
  prepareMathOcrEndpoint,
  type MathOcrHealth,
} from '../math/ocr';
import { fonts, usePreferences, useTheme, type AppearanceMode } from '../theme';

const APPEARANCE_OPTIONS: { id: AppearanceMode; label: string; swatch: string; border: string }[] = [
  { id: 'system', label: 'Auto', swatch: '#E8E3DA', border: '#928A7D' },
  { id: 'light', label: 'Paper', swatch: '#FBF9F5', border: '#D7CFC1' },
  { id: 'sepia', label: 'Sepia', swatch: '#F4ECD8', border: '#C9B896' },
  { id: 'dark', label: 'Night', swatch: '#131210', border: '#46413B' },
];

/**
 * Quiet, minimal preferences sheet: paper appearance, screen wake lock,
 * and optional local LaTeX OCR server configuration.
 */
export function SettingsModal({ onClose }: { onClose: () => void }) {
  const theme = useTheme();
  const { appearance, setAppearance, keepAwake, setKeepAwake } = usePreferences();
  const insets = useSafeAreaInsets();

  const [urlInput, setUrlInput] = useState(() => getMathOcrEndpoint());
  const [testing, setTesting] = useState(false);
  const [health, setHealth] = useState<MathOcrHealth | null>(null);

  useEffect(() => {
    setUrlInput(getMathOcrEndpoint());
  }, []);

  const saveAndTest = async () => {
    Keyboard.dismiss();
    const { stored, active } = prepareMathOcrEndpoint(urlInput);
    await setMeta('math_ocr_url', stored);
    setUrlInput(active);
    if (!active) {
      setHealth({ ok: false, error: 'OCR server disabled · equations render directly from PDF' });
      return;
    }
    setTesting(true);
    try {
      setHealth(await checkMathOcrHealth(active));
    } finally {
      setTesting(false);
    }
  };

  const clearEndpoint = async () => {
    Keyboard.dismiss();
    const { stored } = prepareMathOcrEndpoint('');
    await setMeta('math_ocr_url', stored);
    setUrlInput('');
    setHealth({ ok: false, error: 'Cleared · equations render directly from PDF' });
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
            paddingBottom: insets.bottom + 20,
          },
        ]}
      >
        <View style={[styles.grabber, { backgroundColor: theme.line }]} />

        <View style={styles.header}>
          <Text style={[styles.title, { color: theme.ink, fontFamily: fonts.serif }]}>
            Preferences
          </Text>
          <Pressable onPress={onClose} hitSlop={12}>
            <Text style={[styles.done, { color: theme.accent }]}>Done</Text>
          </Pressable>
        </View>

        <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          <Text style={[styles.kicker, { color: theme.inkFaint }]}>PAPER</Text>
          <View style={styles.themeRow}>
            {APPEARANCE_OPTIONS.map((opt) => {
              const active = appearance === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  onPress={() => setAppearance(opt.id)}
                  style={[
                    styles.themeCard,
                    {
                      backgroundColor: theme.raised,
                      borderColor: active ? theme.accent : theme.line,
                      borderWidth: active ? 1.5 : StyleSheet.hairlineWidth,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.swatch,
                      { backgroundColor: opt.swatch, borderColor: opt.border },
                    ]}
                  />
                  <Text
                    style={[
                      styles.themeLabel,
                      {
                        color: active ? theme.accent : theme.inkSoft,
                        fontWeight: active ? '600' : '400',
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={[styles.section, { borderTopColor: theme.line }]}>
            <Pressable
              onPress={() => setKeepAwake(!keepAwake)}
              style={styles.toggleRow}
              hitSlop={6}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={[styles.rowTitle, { color: theme.ink }]}>Keep screen awake</Text>
                <Text style={[styles.rowSub, { color: theme.inkFaint }]}>
                  Prevents auto-lock while reading a paper
                </Text>
              </View>
              <View
                style={[
                  styles.pill,
                  {
                    backgroundColor: keepAwake ? theme.accent : theme.raised,
                    borderColor: keepAwake ? theme.accent : theme.line,
                  },
                ]}
              >
                <Text style={[styles.pillText, { color: keepAwake ? '#FFFFFF' : theme.inkFaint }]}>
                  {keepAwake ? 'On' : 'Off'}
                </Text>
              </View>
            </Pressable>
          </View>

          <View style={[styles.section, { borderTopColor: theme.line }]}>
            <Text style={[styles.kicker, { color: theme.inkFaint }]}>PDF EQUATIONS</Text>
            <Text style={[styles.note, { color: theme.inkSoft }]}>
              PDF equations render directly from the page on-device with no server needed. You can
              optionally point to a local UniMERNet server to convert them into selectable LaTeX.
            </Text>
            <TextInput
              value={urlInput}
              onChangeText={setUrlInput}
              placeholder="e.g. 192.168.0.217:8000"
              placeholderTextColor={theme.inkFaint}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="done"
              onSubmitEditing={saveAndTest}
              style={[
                styles.input,
                { color: theme.ink, backgroundColor: theme.raised, borderColor: theme.line },
              ]}
            />
            <View style={styles.btnRow}>
              <Pressable
                onPress={saveAndTest}
                disabled={testing}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  { backgroundColor: theme.ink, opacity: pressed ? 0.85 : 1 },
                ]}
              >
                {testing ? (
                  <ActivityIndicator size="small" color={theme.paper} />
                ) : (
                  <Text style={[styles.primaryBtnText, { color: theme.paper }]}>
                    Save & test
                  </Text>
                )}
              </Pressable>
              {urlInput.trim() ? (
                <Pressable
                  onPress={clearEndpoint}
                  style={[styles.secondaryBtn, { borderColor: theme.line }]}
                >
                  <Text style={[styles.secondaryBtnText, { color: theme.inkSoft }]}>Clear</Text>
                </Pressable>
              ) : null}
            </View>
            {health ? (
              <Text
                style={[
                  styles.healthMsg,
                  { color: health.ok ? theme.accent : theme.inkFaint },
                ]}
              >
                {health.ok
                  ? `Connected${health.model ? ` · ${health.model}` : ''}${health.ready === false ? ' (loading model…)' : ''}`
                  : health.error}
              </Text>
            ) : null}
          </View>
        </ScrollView>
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
    maxHeight: '82%',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingTop: 10,
  },
  grabber: { width: 38, height: 4, borderRadius: 2, alignSelf: 'center', marginBottom: 14 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 20,
  },
  title: { fontSize: 22, fontWeight: '600' },
  done: { fontSize: 15, fontWeight: '600' },
  kicker: { fontSize: 10.5, letterSpacing: 1.4, fontWeight: '700', marginBottom: 10 },
  themeRow: { flexDirection: 'row', gap: 8, marginBottom: 20 },
  themeCard: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 10,
    alignItems: 'center',
    gap: 6,
  },
  swatch: {
    width: 30,
    height: 20,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  themeLabel: { fontSize: 12 },
  section: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 18,
    marginBottom: 18,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  rowTitle: { fontSize: 15, fontWeight: '500' },
  rowSub: { fontSize: 12.5, lineHeight: 18 },
  pill: {
    minWidth: 50,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
  },
  pillText: { fontSize: 12.5, fontWeight: '600' },
  note: { fontSize: 13.5, lineHeight: 20, marginBottom: 12 },
  input: {
    height: 42,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 14.5,
  },
  btnRow: { flexDirection: 'row', gap: 8, marginTop: 10 },
  primaryBtn: {
    flex: 1,
    height: 40,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: { fontSize: 14, fontWeight: '600' },
  secondaryBtn: {
    height: 40,
    paddingHorizontal: 16,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtnText: { fontSize: 14 },
  healthMsg: { fontSize: 12.5, marginTop: 10, lineHeight: 18 },
});
