import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, View, type AppStateStatus } from 'react-native';
import { Camera, CameraView, type PermissionResponse } from 'expo-camera';
import { Button, Muted, theme } from '../ui';
import { ScannerPreview } from './ScannerPreview';

export function Scanner({
  onScan, onClose, autoStart = false,
}: {
  onScan: (raw: string) => void;
  onClose: () => void;
  autoStart?: boolean;
}) {
  const [camera, setCamera] = useState<{ id: number; permission: PermissionResponse } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const finished = useRef(false);
  const preview = useRef({ width: 0, height: 0 });
  const asked = useRef(false);
  const pending = useRef<Promise<PermissionResponse> | null>(null);

  const checkCamera = useCallback(async (request = false) => {
    if (finished.current) return;
    const id = ++generation.current;
    setCamera(null);
    setError(null);
    if (AppState.currentState !== 'active') return;
    try {
      // An iOS permission sheet may deactivate and reactivate the app before
      // requestCameraPermissionsAsync resolves. Share that single request.
      let permission = await (pending.current ?? Camera.getCameraPermissionsAsync());
      if (generation.current !== id || AppState.currentState !== 'active') return;
      const firstUse = autoStart && !asked.current && permission.status === 'undetermined';
      if (!permission.granted && permission.canAskAgain && (firstUse || request)) {
        asked.current = true;
        pending.current = Camera.requestCameraPermissionsAsync().finally(() => { pending.current = null; });
        permission = await pending.current;
      }
      if (generation.current === id && AppState.currentState === 'active') setCamera({ id, permission });
    } catch {
      if (generation.current === id) setError('カメラの許可を確認できません。会員番号の検索でも確認できます。');
    }
  }, [autoStart]);

  useLayoutEffect(() => {
    const listener = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state === 'active') void checkCamera();
      else { generation.current++; setCamera(null); }
    });
    void checkCamera();
    return () => { generation.current++; listener.remove(); };
  }, [checkCamera]);

  const current = () => !finished.current && camera?.id === generation.current && AppState.currentState === 'active';
  return (
    <View style={{ gap: 10 }}>
      <View style={s.header}>
        <Text accessibilityRole="header" style={s.title}>会員証のQRを枠内へ</Text>
        <Button label="閉じる" accessibilityLabel="読み取りを閉じる" style={s.close} variant="secondary"
          onPress={() => { finished.current = true; generation.current++; onClose(); }} />
      </View>
      {error ? <>
        <Text accessibilityRole="alert" style={s.error}>{error}</Text>
        <Button label="カメラを再開" onPress={() => { void checkCamera(); }} />
      </> : !camera ? <Muted>カメラを準備しています。</Muted>
        : !camera.permission.granted ? <>
          <Muted>会員QRの読み取りにはカメラの許可が必要です。会員番号の検索でも確認できます。</Muted>
          {camera.permission.canAskAgain
            ? <Button label="カメラの使用を許可" onPress={() => { void checkCamera(true); }} />
            : <Muted>端末の「設定」からこのアプリのカメラを許可してください。</Muted>}
        </> : <>
          <ScannerPreview>
            <CameraView
              key={camera.id}
              style={StyleSheet.absoluteFill}
              facing="back"
              mode="picture"
              mute
              onLayout={({ nativeEvent }) => { preview.current = nativeEvent.layout; }}
              onMountError={() => {
                if (!current()) return;
                generation.current++;
                setError('カメラを使用できません。ほかのアプリを閉じてお試しください。会員番号の検索でも確認できます。');
              }}
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              onBarcodeScanned={({ data, bounds }) => {
                if (!current()) return;
                // Expo may report a QR in the cropped-off part of the sensor.
                // When provided, bounds are in camera preview coordinates.
                if (bounds?.size.width > 0 && bounds.size.height > 0) {
                  const x = bounds.origin.x + bounds.size.width / 2;
                  const y = bounds.origin.y + bounds.size.height / 2;
                  if (x < 0 || y < 0 || x >= preview.current.width || y >= preview.current.height) return;
                }
                finished.current = true;
                onScan(data);
              }}
            />
          </ScannerPreview>
          <Muted>映像や音声は保存・送信しません。</Muted>
        </>}
    </View>
  );
}

const s = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  title: { flex: 1, fontFamily: theme.bodyFont, fontSize: 17, lineHeight: 24, fontWeight: '600', color: theme.ink },
  close: { minHeight: 44, paddingHorizontal: 12, paddingVertical: 8 },
  error: { fontFamily: theme.bodyFont, fontSize: 15, lineHeight: 25, color: theme.danger },
});
