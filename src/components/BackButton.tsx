import React from 'react';
import { Platform, Pressable, StyleSheet } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { theme } from '../ui';

export function BackButton({ onPress, disabled = false, accessibilityLabel = 'この欄の最初に戻る', hint, testID = 'screen-back-button' }: {
  onPress(): void; disabled?: boolean; accessibilityLabel?: string; hint?: string; testID?: string;
}) {
  const decorative = Platform.OS === 'web'
    ? { 'aria-hidden': true as const, focusable: false }
    : { accessible: false, accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' as const };
  return <Pressable onPress={onPress} disabled={disabled}
    accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityHint={hint}
    accessibilityState={{ disabled }} testID={testID} hitSlop={4}
    style={({ pressed }) => [s.button, pressed && s.pressed, disabled && s.disabled]}>
    <Svg {...decorative} pointerEvents="none" width={22} height={22} viewBox="0 0 24 24">
      <Path d="M15 5 8 12l7 7" fill="none" stroke={theme.green} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  </Pressable>;
}

const s = StyleSheet.create({
  button: { width: 48, height: 48, flexShrink: 0, borderRadius: 24, borderWidth: 1, borderColor: theme.line,
    backgroundColor: theme.sakuraSoft, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: .7 }, disabled: { opacity: .4 },
});
