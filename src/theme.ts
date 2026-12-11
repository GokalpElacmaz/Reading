import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Platform, useColorScheme } from 'react-native';

import { getMeta, setMeta } from './db';

/**
 * Warm paper palettes, one ink, one accent. Everything in the app reads from
 * here so light, sepia, and dark stay in step — including paper-matched PDF
 * equation crops.
 */
export type AppearanceMode = 'system' | 'light' | 'sepia' | 'dark';

export type Theme = {
  id: 'light' | 'sepia' | 'dark';
  dark: boolean;
  paper: string; // page background
  raised: string; // cards
  ink: string; // primary text
  inkSoft: string; // secondary text
  inkFaint: string; // labels, metadata
  line: string; // hairlines
  accent: string; // the single accent
  accentSoft: string; // highlight wash
  scrim: string;
};

const light: Theme = {
  id: 'light',
  dark: false,
  paper: '#FBF9F5',
  raised: '#FFFFFF',
  ink: '#1A1714',
  inkSoft: '#4A443C',
  inkFaint: '#928A7D',
  line: '#E7E1D6',
  accent: '#A85F32',
  accentSoft: 'rgba(168, 95, 50, 0.14)',
  scrim: 'rgba(26, 23, 20, 0.35)',
};

const sepia: Theme = {
  id: 'sepia',
  dark: false,
  paper: '#F4ECD8',
  raised: '#FBF5E6',
  ink: '#2A2319',
  inkSoft: '#5A4F3E',
  inkFaint: '#948670',
  line: '#DFD2B8',
  accent: '#A3572B',
  accentSoft: 'rgba(163, 87, 43, 0.15)',
  scrim: 'rgba(34, 26, 18, 0.40)',
};

const dark: Theme = {
  id: 'dark',
  dark: true,
  paper: '#131210',
  raised: '#1D1B18',
  ink: '#E9E4DA',
  inkSoft: '#B4ADA1',
  inkFaint: '#7C756A',
  line: '#2C2925',
  accent: '#D08A57',
  accentSoft: 'rgba(208, 138, 87, 0.18)',
  scrim: 'rgba(0, 0, 0, 0.55)',
};

export const themes = { light, sepia, dark };

type PreferencesApi = {
  appearance: AppearanceMode;
  setAppearance(mode: AppearanceMode): void;
  keepAwake: boolean;
  setKeepAwake(enabled: boolean): void;
  theme: Theme;
};

const PreferencesContext = createContext<PreferencesApi | null>(null);

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const system = useColorScheme();
  const [appearance, setAppearanceState] = useState<AppearanceMode>('system');
  const [keepAwake, setKeepAwakeState] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [savedMode, savedAwake] = await Promise.all([
        getMeta('appearance').catch(() => null),
        getMeta('keep_awake').catch(() => null),
      ]);
      if (cancelled) return;
      if (savedMode === 'system' || savedMode === 'light' || savedMode === 'sepia' || savedMode === 'dark') {
        setAppearanceState(savedMode);
      }
      if (savedAwake === '0' || savedAwake === 'false') {
        setKeepAwakeState(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const setAppearance = useCallback((mode: AppearanceMode) => {
    setAppearanceState(mode);
    setMeta('appearance', mode).catch(() => undefined);
  }, []);

  const setKeepAwake = useCallback((enabled: boolean) => {
    setKeepAwakeState(enabled);
    setMeta('keep_awake', enabled ? '1' : '0').catch(() => undefined);
  }, []);

  const theme = useMemo<Theme>(() => {
    if (appearance === 'dark') return dark;
    if (appearance === 'sepia') return sepia;
    if (appearance === 'light') return light;
    return system === 'dark' ? dark : light;
  }, [appearance, system]);

  const value = useMemo<PreferencesApi>(
    () => ({ appearance, setAppearance, keepAwake, setKeepAwake, theme }),
    [appearance, keepAwake, setAppearance, setKeepAwake, theme]
  );

  return React.createElement(PreferencesContext.Provider, { value }, children);
}

export function useTheme(): Theme {
  const ctx = useContext(PreferencesContext);
  const system = useColorScheme();
  if (ctx) return ctx.theme;
  return system === 'dark' ? dark : light;
}

export function usePreferences(): PreferencesApi {
  const ctx = useContext(PreferencesContext);
  if (!ctx) {
    throw new Error('usePreferences must be used inside ThemeProvider');
  }
  return ctx;
}

/** Serif for prose, system sans for chrome. */
export const fonts = {
  serif: Platform.select({ ios: 'Georgia', android: 'serif', default: 'Georgia' }),
  sans: Platform.select({ ios: undefined, android: 'sans-serif', default: undefined }),
  mono: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
};

export const READING_SIZES = [17, 19, 21, 23] as const;
export const DEFAULT_SIZE_INDEX = 1;
