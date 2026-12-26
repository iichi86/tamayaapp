import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import jsQR from 'jsqr';
import { Button, Muted, theme } from '../ui';
import { ScannerPreview } from './ScannerPreview';

type CameraState = 'idle' | 'opening' | 'scanning' | 'error';

function cameraSupportError(): string | null {
  if (typeof window === 'undefined' || !window.isSecureContext) {
    return 'カメラは安全なHTTPSの画面で利用できます。会員番号・ニックネーム検索でも確認できます。';
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return 'このブラウザではカメラを利用できません。会員番号・ニックネーム検索をお使いください。';
  }
  return null;
}

function cameraError(cause: unknown): string {
  const name = cause instanceof Error ? cause.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'カメラの使用が許可されていません。ブラウザのサイト設定でカメラを許可するか、会員番号・ニックネーム検索をお使いください。';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '利用できるカメラが見つかりません。会員番号・ニックネーム検索でも確認できます。';
  }
  return 'カメラを使用できません。ほかのアプリを閉じてお試しください。会員番号・ニックネーム検索でも確認できます。';
}

function cameraHidden(player: HTMLVideoElement | null) {
  return document.visibilityState === 'hidden' || !player?.getClientRects().length || !!player.closest('[aria-hidden="true"]');
}

/** Browser camera frames stay on this device; only the decoded QR reaches onScan. */
export function Scanner({ onScan, onClose, autoStart = false }: { onScan(raw: string): void; onClose(): void; autoStart?: boolean }) {
  const [state, setState] = useState<CameraState>(autoStart ? 'opening' : 'idle');
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const video = useRef<HTMLVideoElement | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const frame = useRef<number | null>(null);
  const generation = useRef(0);
  const mounted = useRef(true);
  const captured = useRef(false);
  const requesting = useRef(false);
  const callbacks = useRef({ onScan, onClose });
  callbacks.current = { onScan, onClose };

  const stop = useCallback(() => {
    generation.current++;
    requesting.current = false;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    const current = stream.current;
    stream.current = null;
    current?.getTracks().forEach(track => track.stop());
    if (video.current) video.current.srcObject = null;
  }, []);

  useEffect(() => {
    mounted.current = true;
    const pause = () => {
      stop();
      if (mounted.current) { setState('idle'); setPaused(true); }
    };
    const visibility = () => { if (document.visibilityState === 'hidden') pause(); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', pause);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', pause);
      stop();
    };
  }, [stop]);

  const start = useCallback(async () => {
    if (!mounted.current || requesting.current || stream.current) return;
    const unavailable = cameraSupportError();
    if (unavailable) { setError(unavailable); setState('error'); return; }
    stop();
    requesting.current = true;
    const current = generation.current;
    captured.current = false;
    setError(null); setPaused(false); setState('opening');
    const active = () => mounted.current && generation.current === current && !captured.current;
    const failed = (cause: unknown) => {
      if (!active()) return;
      stop(); setError(cameraError(cause)); setState('error');
    };
    try {
      const camera = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      // The permission prompt may resolve after close, navigation or account change.
      if (!active() || document.visibilityState === 'hidden' || video.current?.closest('[aria-hidden="true"]')) {
        camera.getTracks().forEach(track => track.stop());
        if (active()) { stop(); setState('idle'); setPaused(true); }
        return;
      }
      stream.current = camera;
      const player = video.current;
      if (!player) { stop(); return; }
      player.srcObject = camera;
      await player.play();
      if (!active()) return;
      setState('scanning');
      camera.getVideoTracks().forEach(track => track.addEventListener('ended', () => failed(new Error('CAMERA_STOPPED')), { once: true }));
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('CAMERA_FRAME_UNAVAILABLE');
      let previous = -Infinity;
      const scan = (time: number) => {
        if (!active()) return;
        if (cameraHidden(player)) {
          stop(); setState('idle'); setPaused(true); return;
        }
        try {
          if (time - previous >= 200 && player.readyState >= 2 && player.videoWidth && player.videoHeight) {
            previous = time;
            // objectFit: cover hides the outer part of a portrait/landscape
            // camera frame. Never decode a card outside the visible square.
            const side = Math.min(player.videoWidth, player.videoHeight);
            const size = Math.min(720, side);
            if (canvas.width !== size || canvas.height !== size) canvas.width = canvas.height = size;
            context.drawImage(player, (player.videoWidth - side) / 2, (player.videoHeight - side) / 2,
              side, side, 0, 0, size, size);
            const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
            const result = jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'attemptBoth' });
            if (result?.data && active()) {
              captured.current = true;
              stop(); setState('idle');
              callbacks.current.onScan(result.data);
              return;
            }
          }
          frame.current = requestAnimationFrame(scan);
        } catch (cause) { failed(cause); }
      };
      frame.current = requestAnimationFrame(scan);
    } catch (cause) { failed(cause); }
    finally { if (generation.current === current) requesting.current = false; }
  }, [stop]);

  useEffect(() => {
    if (!autoStart) return;
    // Only the staff scanner explicitly opts into opening on entry. Cancel an
    // obsolete mount (including Strict Mode's first pass) before asking the OS.
    const expected = generation.current;
    queueMicrotask(() => {
      if (!mounted.current || generation.current !== expected) return;
      if (cameraHidden(video.current)) { setState('idle'); setPaused(true); return; }
      void start();
    });
  }, [autoStart, start]);

  const unavailable = cameraSupportError();
  const running = state === 'opening' || state === 'scanning';
  return <View style={{ gap: 10 }}>
    <View style={s.header}>
      <Text accessibilityRole="header" style={s.title}>会員証のQRを枠内へ</Text>
      <Button label="閉じる" accessibilityLabel="読み取りを閉じる" style={s.close} variant="secondary"
        onPress={() => { stop(); callbacks.current.onClose(); }} />
    </View>
    <ScannerPreview hidden={!running}>
      <video ref={video} aria-label="会員QRコード読み取りカメラ" autoPlay playsInline muted
        style={{ width: '100%', height: '100%', objectFit: 'cover', background: '#172A20' }} />
    </ScannerPreview>
    {unavailable ? <Text accessibilityRole="alert" style={s.error}>{unavailable}</Text>
      : error ? <Text accessibilityRole="alert" style={s.error}>{error}</Text>
      : paused ? <Muted>カメラを停止しました。読み取るにはカメラを再開してください。</Muted>
      : <Muted>{state === 'scanning' ? '映像や音声は保存・送信しません。'
        : state === 'opening' ? 'カメラを準備しています。ブラウザの許可をご確認ください。' : 'ブラウザでカメラを許可すると読み取りを開始します。'}</Muted>}
    {!running && !unavailable && <Button label={paused ? 'カメラを再開' : 'カメラの使用を許可'} onPress={() => { void start(); }} />}
  </View>;
}

const s = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  title: { flex: 1, fontFamily: theme.bodyFont, fontSize: 17, lineHeight: 24, fontWeight: '600', color: theme.ink },
  close: { minHeight: 44, paddingHorizontal: 12, paddingVertical: 8 },
  error: { fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 25, color: theme.danger },
});
