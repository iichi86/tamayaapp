import React, { type ReactNode } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { theme } from '../ui';

/** Keep the guide outside the camera surface and the frames sent to the decoder. */
export function ScannerPreview({ children, hidden = false }: { children: ReactNode; hidden?: boolean }) {
  const { width, height } = useWindowDimensions();
  // The web decoder crops to this same centered square.
  const size = Math.min(312, width - 48, Math.max(180, height - 395));
  const side = Math.round(size * .8);
  return <View style={[s.preview, { width: size, height: size }, hidden && { display: 'none' }]}>
    {children}
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.center]}>
      <View style={{ width: side, height: side }}>
        <View style={[s.corner, s.topLeft]} />
        <View style={[s.corner, s.topRight]} />
        <View style={[s.corner, s.bottomLeft]} />
        <View style={[s.corner, s.bottomRight]} />
      </View>
    </View>
  </View>;
}

const s = StyleSheet.create({
  preview: { alignSelf: 'center', borderRadius: 18, overflow: 'hidden', backgroundColor: '#172A20' },
  center: { alignItems: 'center', justifyContent: 'center' },
  corner: { position: 'absolute', width: 30, height: 30, borderColor: theme.white },
  topLeft: { top: 0, left: 0, borderTopLeftRadius: 12, borderTopWidth: 4, borderLeftWidth: 4 },
  topRight: { top: 0, right: 0, borderTopRightRadius: 12, borderTopWidth: 4, borderRightWidth: 4 },
  bottomLeft: { bottom: 0, left: 0, borderBottomLeftRadius: 12, borderBottomWidth: 4, borderLeftWidth: 4 },
  bottomRight: { bottom: 0, right: 0, borderBottomRightRadius: 12, borderBottomWidth: 4, borderRightWidth: 4 },
});
