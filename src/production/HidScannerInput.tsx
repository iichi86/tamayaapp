import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppState, Platform, StyleSheet, TextInput, type AppStateStatus } from 'react-native';
import { createHidScanBuffer, HID_SCAN_MAX_LENGTH, type HidScanFrame } from './hidScanInput';

export type HidScannerInputProps = {
  enabled: boolean;
  busy: boolean;
  onScan(raw: string): void;
  onFocusChange?(focused: boolean): void;
  onInvalid?(): void;
  /** Increment only for an intentional return to the scanner receiver. */
  resumeKey?: number;
};

/**
 * Bluetooth HID is provided by the OS as keyboard input. In particular, iOS
 * does not report physical keyboard characters reliably through onKeyPress.
 * Text changes plus the submit event handle that input without a Bluetooth SDK.
 */
export function HidScannerInput({ enabled, busy, onScan, onFocusChange, onInvalid, resumeKey = 0 }: HidScannerInputProps) {
  const input = useRef<React.ComponentRef<typeof TextInput> | null>(null);
  const buffer = useRef(createHidScanBuffer());
  const nativeValue = useRef('');
  const discardTailUntil = useRef(0);
  const alreadyTerminated = useRef(false);
  const composing = useRef(false);
  const focused = useRef(false);
  const wantsFocus = useRef(true);
  const focusFrame = useRef<ReturnType<typeof requestAnimationFrame> | null>(null);
  const [active, setActive] = useState(AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
  const callbacks = useRef({ onScan, onFocusChange, onInvalid });
  callbacks.current = { onScan, onFocusChange, onInvalid };
  const state = useRef({ enabled, busy, active });
  state.current = { enabled, busy, active };

  const clear = useCallback((abandon = false) => {
    const value = nativeValue.current;
    if (abandon && Platform.OS === 'web' && state.current.active && value
      && ('tamaya-member:'.startsWith(value) || value.startsWith('tamaya-member:'))) {
      // A modal can take focus halfway through a scanner packet. Its remaining
      // tail must not turn Enter into an action on that modal's focused button.
      discardTailUntil.current = Date.now() + 30_000;
    }
    buffer.current.reset(); nativeValue.current = ''; input.current?.clear();
  }, []);
  const cancelFocus = useCallback(() => {
    if (focusFrame.current !== null) cancelAnimationFrame(focusFrame.current);
    focusFrame.current = null;
  }, []);
  const focus = useCallback(() => {
    cancelFocus();
    focusFrame.current = requestAnimationFrame(() => {
      focusFrame.current = null;
      if (wantsFocus.current && state.current.enabled && state.current.active && !state.current.busy) input.current?.focus();
    });
  }, [cancelFocus]);

  useEffect(() => {
    const listener = AppState.addEventListener('change', (next: AppStateStatus) => {
      const isActive = next === 'active';
      // Invalidate any partial frame immediately, before a later render.
      if (!isActive) { state.current.active = false; clear(); cancelFocus(); }
      setActive(isActive);
    });
    return () => { listener.remove(); clear(); cancelFocus(); };
  }, [clear, cancelFocus]);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const receiver = input.current as unknown as HTMLInputElement | null;
    if (!receiver) return;
    const compositionStart = () => { composing.current = true; clear(); };
    const compositionEnd = () => { composing.current = false; clear(); };
    const keyboardShortcut = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) clear();
    };
    receiver.addEventListener('compositionstart', compositionStart);
    receiver.addEventListener('compositionend', compositionEnd);
    receiver.addEventListener('keydown', keyboardShortcut, true);
    return () => {
      receiver.removeEventListener('compositionstart', compositionStart);
      receiver.removeEventListener('compositionend', compositionEnd);
      receiver.removeEventListener('keydown', keyboardShortcut, true);
    };
  }, [clear]);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    // A scanner's Enter can otherwise activate a focused modal button. Discard
    // only membership frames outside the receiver. Editable fields and ordinary
    // keyboard navigation keep their normal behavior.
    const prefix = 'tamaya-member:';
    let matched = 0, discarding = false, startedAt = 0, terminatorUntil = 0;
    const reset = () => { matched = 0; discarding = false; startedAt = 0; };
    const resetAll = () => { reset(); terminatorUntil = 0; discardTailUntil.current = 0; };
    const blockFrame = (event: KeyboardEvent) => {
      if (!state.current.active || (state.current.enabled && focused.current)) { resetAll(); return; }
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, [contenteditable="true"], [role="textbox"]')) { resetAll(); return; }
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) { resetAll(); return; }
      const now = Date.now();
      if (startedAt && now - startedAt > 30_000) reset();
      if (event.key === 'Enter') {
        if (discarding || now < terminatorUntil || now < discardTailUntil.current) {
          event.preventDefault(); event.stopImmediatePropagation();
          terminatorUntil = now + 250;
          discardTailUntil.current = 0;
        }
        if (event.type === 'keydown') reset();
        return;
      }
      if (event.type !== 'keydown' || event.key.length !== 1) return;
      if (discarding || now < discardTailUntil.current) { event.preventDefault(); event.stopImmediatePropagation(); return; }
      if (!startedAt) startedAt = now;
      matched = event.key === prefix[matched] ? matched + 1 : event.key === prefix[0] ? 1 : 0;
      if (matched === prefix.length) { discarding = true; event.preventDefault(); event.stopImmediatePropagation(); }
    };
    document.addEventListener('keydown', blockFrame, true);
    document.addEventListener('keyup', blockFrame, true);
    document.addEventListener('visibilitychange', resetAll);
    window.addEventListener('blur', resetAll);
    const appState = AppState.addEventListener('change', resetAll);
    return () => {
      document.removeEventListener('keydown', blockFrame, true);
      document.removeEventListener('keyup', blockFrame, true);
      document.removeEventListener('visibilitychange', resetAll);
      window.removeEventListener('blur', resetAll);
      appState.remove();
    };
  }, []);

  useLayoutEffect(() => {
    clear(true); alreadyTerminated.current = false;
    if (!enabled || !active) {
      cancelFocus(); input.current?.blur();
      if (focused.current) { focused.current = false; callbacks.current.onFocusChange?.(false); }
      return;
    }
    wantsFocus.current = true;
    focus();
    return cancelFocus;
  }, [enabled, active, resumeKey, clear, cancelFocus, focus]);

  useLayoutEffect(() => {
    // Keep the hardware receiver focused while an API call runs. Characters
    // received during that call are dropped, never queued for the next member.
    clear(true); alreadyTerminated.current = false;
    if (!busy && enabled && active && wantsFocus.current) focus();
  }, [busy, enabled, active, clear, focus]);

  const receive = (text: string, submit: boolean) => {
    if (!state.current.enabled || !state.current.active || state.current.busy || !focused.current || composing.current) { clear(); return; }
    if (submit && alreadyTerminated.current) { alreadyTerminated.current = false; clear(); return; }
    // onChangeText provides the entire native field. Consume only its new tail.
    // Edits/replacement invalidate the old fragment instead of joining symbols.
    if (!text.startsWith(nativeValue.current)) buffer.current.reset();
    const fragment = text.startsWith(nativeValue.current) ? text.slice(nativeValue.current.length) : text;
    nativeValue.current = text;
    if (fragment) alreadyTerminated.current = false;
    let frames = buffer.current.append(fragment);
    if (submit && frames.length === 0) frames = buffer.current.append('\n');
    if (!frames.length) return;
    // One symbol per UI dispatch, even if a keyboard sends a batched sequence.
    // The staff screen arbitrates in-flight work and duplicate member visits.
    const result: HidScanFrame = frames[0];
    clear(); alreadyTerminated.current = !submit;
    if (result.kind === 'scan') callbacks.current.onScan(result.qr);
    else callbacks.current.onInvalid?.();
  };

  return <TextInput
    ref={input}
    testID="hid-scanner-input"
    accessibilityLabel="外付けスキャナー入力"
    accessibilityHint="接続したHIDスキャナーで会員証のQRを読み取ります"
    style={s.receiver}
    defaultValue=""
    editable={enabled && active}
    showSoftInputOnFocus={false}
    inputMode="none"
    submitBehavior="submit"
    blurOnSubmit={false}
    caretHidden
    contextMenuHidden
    selectTextOnFocus={false}
    autoCorrect={false}
    autoCapitalize="none"
    autoComplete="off"
    textContentType="none"
    importantForAutofill="no"
    keyboardType="ascii-capable"
    maxLength={HID_SCAN_MAX_LENGTH + 1}
    onFocus={() => { discardTailUntil.current = 0; focused.current = true; wantsFocus.current = true; callbacks.current.onFocusChange?.(true); }}
    onBlur={() => {
      focused.current = false; wantsFocus.current = false;
      cancelFocus(); clear(true); alreadyTerminated.current = false;
      callbacks.current.onFocusChange?.(false);
    }}
    onChangeText={text => receive(text, false)}
    onSubmitEditing={({ nativeEvent }) => receive(nativeEvent.text || nativeValue.current, true)}
  />;
}

const s = StyleSheet.create({
  // The visible waiting state and resume action belong to the staff screen.
  // Keep card data out of the UI while retaining a real native keyboard target.
  receiver: { position: 'absolute', width: 1, height: 1, top: 0, left: 0, opacity: 0, padding: 0 },
});
