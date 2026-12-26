/** Synthetic Expo permission sheet and late callback source for the native Scanner only. */
import React, { useLayoutEffect } from 'react';

const initial = new URLSearchParams(location.search).get('native');
let status = initial === 'granted' || initial === 'denied' ? initial : 'undetermined';
const result = () => ({ status, granted: status === 'granted', canAskAgain: status !== 'denied' });
let release: (() => void) | null = null;
let prompts = 0;
type Preview = {
  onLayout(event: { nativeEvent: { layout: { width: number; height: number } } }): void;
  onBarcodeScanned(event: { data: string; bounds?: { origin: { x: number; y: number }; size: { width: number; height: number } } }): void;
  onMountError(): void;
  barcodeScannerSettings: { barcodeTypes: string[] };
  facing: string; mode: string; mute: boolean;
};
const previews: Preview[] = [];

export const Camera = {
  getCameraPermissionsAsync: async () => result(),
  requestCameraPermissionsAsync: async () => {
    prompts++;
    await new Promise<void>(resolve => { release = resolve; });
    release = null;
    status = 'granted';
    return result();
  },
};
export function CameraView(props: Preview) {
  useLayoutEffect(() => {
    props.onLayout({ nativeEvent: { layout: { width: 272, height: 272 } } });
    previews.push(props);
  }, []);
  return <div data-testid="native-camera" style={{ height: '100%' }} />;
}
const controls = {
  info: () => ({
    prompts, pending: Boolean(release),
    previews: previews.map(({ facing, mode, mute, barcodeScannerSettings }) =>
      ({ facing, mode, mute, types: barcodeScannerSettings.barcodeTypes })),
  }),
  release: () => release?.(),
  scan: (index: number, data: string, y = 84) => previews[index].onBarcodeScanned({
    data, bounds: { origin: { x: 84, y }, size: { width: 104, height: 104 } },
  }),
  fail: (index: number) => previews[index].onMountError(),
};
declare global { interface Window { nativeCamera: typeof controls } }
window.nativeCamera = controls;
