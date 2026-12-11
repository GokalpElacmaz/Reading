import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import * as SystemUI from 'expo-system-ui';
import React, { useEffect } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { getDb } from '../src/db';
import { LibraryProvider } from '../src/library/LibraryProvider';
import { PdfEngineProvider } from '../src/pdf/PdfEngine';
import { themes, ThemeProvider, useTheme } from '../src/theme';

SplashScreen.preventAutoHideAsync().catch(() => undefined);

export default function RootLayout() {
  useEffect(() => {
    getDb()
      .catch((e) => console.warn('[db]', e))
      .finally(() => SplashScreen.hideAsync().catch(() => undefined));
  }, []);

  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <PdfEngineProvider>
          <LibraryProvider>
            <Navigator />
          </LibraryProvider>
        </PdfEngineProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

function Navigator() {
  const theme = useTheme();

  useEffect(() => {
    SystemUI.setBackgroundColorAsync(theme.paper).catch(() => undefined);
  }, [theme.paper]);

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: theme.paper },
        animation: 'slide_from_right',
      }}
    >
      <Stack.Screen name="index" />
      <Stack.Screen name="read/[id]" options={{ animation: 'fade' }} />
      <Stack.Screen name="library" />
      <Stack.Screen name="add" options={{ presentation: 'modal' }} />
    </Stack>
  );
}

export const unstable_settings = { initialRouteName: 'index' };

export { themes };
