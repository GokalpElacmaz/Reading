import React from 'react';
import { Image, type ImageStyle, type StyleProp } from 'react-native';

import { useTheme } from '../theme';

const MARK_LIGHT = require('../../assets/mark-light.png');
const MARK_DARK = require('../../assets/mark-dark.png');

/**
 * The Reading open-folio + terracotta ribbon brand mark.
 * Automatically switches ink weight for light/sepia vs dark paper.
 */
export function BrandMark({
  size = 24,
  style,
}: {
  size?: number;
  style?: StyleProp<ImageStyle>;
}) {
  const theme = useTheme();
  return (
    <Image
      source={theme.dark ? MARK_DARK : MARK_LIGHT}
      style={[{ width: size, height: size }, style]}
      resizeMode="contain"
      accessibilityIgnoresInvertColors
    />
  );
}
