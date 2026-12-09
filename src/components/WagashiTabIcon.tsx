import React from 'react';
import { Platform } from 'react-native';
import Svg, { Circle, Ellipse, G, Path, Rect } from 'react-native-svg';

export type WagashiTabKind = 'home' | 'member' | 'pickup' | 'rewards' | 'shop';

type WagashiTabIconProps = {
  kind: WagashiTabKind;
  selected?: boolean;
  size?: number;
};

/** Small, decorative wagashi drawings. The parent tab supplies the spoken label. */
export function WagashiTabIcon({ kind, selected = false, size = 32 }: WagashiTabIconProps) {
  const outline = selected ? '#793E4E' : '#947A7D';
  const pink = selected ? '#EDB4C5' : '#F1D0DA';
  const cream = selected ? '#F6E5C8' : '#F6EBDD';
  const matcha = selected ? '#B8C4A8' : '#CBD1BF';
  const wafer = selected ? '#DFC09B' : '#E7D3B9';
  const decorative = Platform.OS === 'web'
    ? { 'aria-hidden': true as const, focusable: false }
    : { accessible: false, accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' as const };

  return <Svg
    width={size}
    height={size}
    viewBox="0 0 48 48"
    pointerEvents="none"
    {...decorative}
    testID={`wagashi-icon-${kind}`}
  >
    <G stroke={outline} strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
      {kind === 'home' && <>
        <Path d="M16 32.5 11.5 41" stroke={selected ? '#AD8765' : '#B69C83'} strokeWidth={2.1} />
        <Circle cx={19} cy={29.5} r={7.5} fill={matcha} />
        <Circle cx={24} cy={20.5} r={7.5} fill={cream} />
        <Circle cx={29} cy={11.5} r={7.5} fill={pink} />
        <Path d="M26.6 8.3c.8-.5 1.8-.7 2.8-.5" stroke="#FFFBF8" strokeWidth={1.5} />
      </>}
      {kind === 'member' && <>
        <Path d="M7.5 25c.5 8.2 8 13.2 16.5 13.2S40 33.2 40.5 25Z" fill={cream} />
        <Path d="M7.6 24.3c2.8 4.3 9 6.6 16.4 6.6s13.6-2.3 16.4-6.6v3.8c-3.1 4-9.2 5.8-16.4 5.8S10.7 32.1 7.6 28.1Z" fill={selected ? '#79535A' : '#A28589'} />
        <Ellipse cx={24} cy={20.7} rx={16.5} ry={11.2} fill={wafer} />
        <Path d="M12.5 17.3c2.2-2.7 6.2-4.2 10.4-4.2" stroke="#FFF4E3" strokeWidth={1.7} />
        <Circle cx={27} cy={22} r={4.1} fill="none" stroke={selected ? '#9D6768' : '#B28E8C'} strokeWidth={1.2} />
        <Path d="m25.4 22 1.6-1.8 1.6 1.8-1.6 1.8Z" fill={pink} strokeWidth={.9} />
      </>}
      {kind === 'pickup' && <>
        <Path d="M16 16v-3a8 8 0 0 1 16 0v3" fill="none" strokeWidth={2} />
        <Rect x={8} y={16} width={32} height={25} rx={5} fill={cream} />
        <Path d="M8 22h32M24 17v23" stroke={selected ? '#C29B78' : '#D4BDA4'} strokeWidth={1.2} />
        <Rect x={18} y={25} width={12} height={9} rx={2.5} fill={pink} strokeWidth={1.1} />
        <Path d="m21 29.4 2 2 4-4" fill="none" stroke={outline} strokeWidth={1.5} />
      </>}
      {kind === 'rewards' && <>
        <Path
          d="M24 7c5.5-6 12.3-.3 10 6.5 8.1-1.7 12.2 6.1 6.2 11.2 5.2 6.5-.4 13.1-7.7 10.7-2 8-10.3 8-13.7 1.1-7.6 2.9-13.7-3.7-9.1-10.3C3.1 21.3 7 13.2 15 14.3 13.2 7.1 19.1 3 24 7Z"
          fill={pink}
        />
        <Path d="m24 12 .2 8.8M34.8 17.3l-7 5.1m6.1 9.3-7.5-5M17.5 33l4.8-6.5m-10-5.4 8 2.8" fill="none" stroke={selected ? '#C58598' : '#D2A8B4'} strokeWidth={1.35} />
        <Circle cx={24} cy={24} r={3.6} fill={cream} />
        <Circle cx={24} cy={24} r={1.1} fill={selected ? '#A58353' : '#B79E7E'} stroke="none" />
      </>}
      {kind === 'shop' && <>
        <Path
          d="M14.2 8.5h19.6l2.4 2.4h2.4l1.8 3.3v19.6l-2.6 2.4v2.4l-4 1.9H14.2l-2.4-2.4H9.4l-1.8-4V14.2l2.6-2.4V9.4Z"
          fill={wafer}
        />
        <Rect x={12.2} y={13} width={23.6} height={22} rx={3.8} fill={cream} stroke={selected ? '#B89573' : '#C6AF97'} strokeWidth={1.1} />
        <Path d="M19 13.6v20.8M29 13.6v20.8M12.8 20h22.4M12.8 28h22.4" stroke={selected ? '#C4A381' : '#D3BEA7'} strokeWidth={1.05} />
        <Circle cx={24} cy={24} r={5.2} fill={pink} strokeWidth={1.3} />
        <Path d="m24 20.9.9 2.2 2.3.9-2.3.9-.9 2.2-.9-2.2-2.3-.9 2.3-.9Z" fill={cream} strokeWidth={.8} />
      </>}
    </G>
  </Svg>;
}
