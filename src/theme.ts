import { Platform, useColorScheme } from 'react-native';

/**
 * One warm paper palette, one ink, one accent. Nothing else.
 * Everything in the app reads from here so light and dark stay in step.
 */
export type Theme = {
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

const dark: Theme = {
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

export function useTheme(): Theme {
  return useColorScheme() === 'dark' ? dark : light;
}

export const themes = { light, dark };

/** Serif for prose, system sans for chrome. */
export const fonts = {
  serif: Platform.select({ ios: 'Georgia', android: 'serif', default: 'Georgia' }),
  sans: Platform.select({ ios: undefined, android: 'sans-serif', default: undefined }),
  mono: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
};

export const READING_SIZES = [17, 19, 21, 23] as const;
export const DEFAULT_SIZE_INDEX = 1;
