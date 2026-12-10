import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Heading, Muted, theme } from '../ui';
import { PickupIllustration, type PickupIllustrationKind } from './PickupIllustration';

export interface StaffManagementEntry<T extends string = string> {
  key: T;
  title: string;
  description: string;
  badge?: string;
  illustration?: PickupIllustrationKind;
  disabled?: boolean;
}

/** Every destination opens a separate task, rather than exposing unrelated forms together. */
export function StaffManagementContents<T extends string>({ entries, onSelect, disabled = false, title = '目次' }: {
  entries: readonly StaffManagementEntry<T>[];
  onSelect(key: T): void;
  disabled?: boolean;
  title?: string;
}) {
  return <View style={s.root}>
    <Heading>{title}</Heading>
    <Muted>行いたい操作を選んでください。</Muted>
    {entries.map(entry => <Pressable key={entry.key} accessibilityRole="button" accessibilityLabel={entry.title}
      accessibilityHint={entry.description} accessibilityState={{ disabled: disabled || entry.disabled }} disabled={disabled || entry.disabled}
      onPress={() => onSelect(entry.key)} style={({ pressed }) => [s.entry, pressed && s.pressed, (disabled || entry.disabled) && s.disabled]}>
      {entry.illustration && <PickupIllustration kind={entry.illustration} size={42} />}
      <View style={s.copy}>
        <Text style={s.title}>{entry.title}</Text>
        <Text style={s.description}>{entry.description}</Text>
        {entry.badge ? <Text style={s.badge}>{entry.badge}</Text> : null}
      </View>
      <Text accessible={false} style={s.arrow}>›</Text>
    </Pressable>)}
  </View>;
}

const s = StyleSheet.create({
  root: { width: '100%', gap: 12 },
  entry: { width: '100%', minHeight: 96, flexDirection: 'row', alignItems: 'center', gap: 12, padding: 18,
    borderRadius: 14, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.white },
  copy: { flex: 1, minWidth: 0, gap: 6 },
  title: { fontFamily: theme.bodyFont, fontSize: 18, lineHeight: 28, color: theme.green, fontWeight: '700' },
  description: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 24, color: theme.ink },
  badge: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 22, color: theme.green, fontWeight: '700' },
  arrow: { fontFamily: theme.bodyFont, fontSize: 28, lineHeight: 34, color: theme.green },
  pressed: { backgroundColor: theme.pale },
  disabled: { opacity: 0.5 },
});
