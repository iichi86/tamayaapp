import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppState, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { styles, theme } from '../ui';

/** Reveals only the value being entered; it never reads a saved password. */
export function PasswordField({ label, value, onChange, editable = true, maxLength }: {
  label: string; value: string; onChange(value: string): void; editable?: boolean; maxLength?: number;
}) {
  const [visible, setVisible] = useState(false);
  const input = useRef<React.ComponentRef<typeof TextInput> | null>(null);
  const restoreClearedFocus = useRef(false);
  useEffect(() => {
    if (!editable) { restoreClearedFocus.current = false; setVisible(false); }
    else if (!value) setVisible(false);
  }, [value, editable]);
  // Replacing the web input avoids Chromium crashes when an edited empty text
  // field changes to password. Restore focus only for that user's clear action.
  useLayoutEffect(() => {
    const restore = restoreClearedFocus.current;
    restoreClearedFocus.current = false;
    if (restore && Platform.OS === 'web' && editable && !visible && !value
      && AppState.currentState === 'active' && document.hasFocus()) input.current?.focus();
  }, [visible, editable]);
  useEffect(() => {
    const hide = () => { restoreClearedFocus.current = false; setVisible(false); };
    const subscription = AppState.addEventListener('change', state => { if (state !== 'active') hide(); });
    if (Platform.OS === 'web') window.addEventListener('blur', hide);
    return () => { restoreClearedFocus.current = false; subscription.remove(); if (Platform.OS === 'web') window.removeEventListener('blur', hide); };
  }, []);
  return <View style={s.field}>
    <Text style={styles.label}>{label}</Text>
    <View style={s.row}>
      <TextInput key={Platform.OS === 'web' ? String(visible) : undefined} ref={input}
        accessibilityLabel={label} value={value} onChangeText={next => {
          restoreClearedFocus.current = Platform.OS === 'web' && visible && !next && Boolean(input.current?.isFocused());
          if (!next) setVisible(false);
          onChange(next);
        }} editable={editable}
        style={[styles.input, s.input]} secureTextEntry={!visible} autoCapitalize="none" autoCorrect={false}
        textContentType="password" maxLength={maxLength} />
      <Pressable accessibilityRole="button" accessibilityLabel={`${label}を${visible ? '隠す' : '表示する'}`}
        aria-pressed={visible} accessibilityState={{ selected: visible, disabled: !editable }} disabled={!editable}
        onPress={() => setVisible(current => !current)} style={[s.toggle, !editable && { opacity: 0.5 }]}>
        <Text style={s.toggleText}>{visible ? '非表示' : '表示'}</Text>
      </Pressable>
    </View>
  </View>;
}

const s = StyleSheet.create({
  field: { gap: 8, width: '100%' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: { flex: 1, minWidth: 0 },
  toggle: { minWidth: 64, minHeight: 54, paddingHorizontal: 10, paddingVertical: 12, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.pale },
  toggleText: { fontFamily: theme.bodyFont, fontSize: 14, lineHeight: 22, fontWeight: '600', color: theme.green },
});
