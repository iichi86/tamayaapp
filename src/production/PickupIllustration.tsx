import React from 'react';
import { Platform } from 'react-native';
import Svg, { Circle, G, Path, Rect } from 'react-native-svg';

export type PickupIllustrationKind = 'today' | 'pending' | 'overdue' | 'held' | 'package';

/** Decorative cues accompany the written status, never replace it. */
export function PickupIllustration({ kind, size = 44 }: { kind: PickupIllustrationKind; size?: number }) {
  const decorative = Platform.OS === 'web'
    ? { 'aria-hidden': true as const, focusable: false }
    : { accessible: false, accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' as const };
  const ink = kind === 'overdue' ? '#A34350' : '#8C5365';
  return <Svg width={size} height={size} viewBox="0 0 56 56" pointerEvents="none" {...decorative}>
    <Circle cx={28} cy={28} r={27} fill={kind === 'overdue' ? '#FBE4E6' : '#F9E8EF'} />
    <G stroke={ink} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      {kind === 'today' || kind === 'package' ? <>
        <Path d="M17 19v-3a7 7 0 0 1 14 0v3" fill="none" />
        <Rect x={11} y={18} width={26} height={25} rx={5} fill="#F8ECD9" />
        <Path d="M11 26h26M24 19v24" fill="none" />
        <Path d="M19 22c-5-7 7-9 5-1 7-6 13 3 3 3" fill="#E8B5C8" />
        {kind === 'today' && <><Circle cx={39} cy={36} r={11} fill="#FFFDFC" /><Path d="M39 30v6l4 2" fill="none" /></>}
      </> : kind === 'held' ? <>
        <Rect x={12} y={17} width={32} height={25} rx={7} fill="#FFFDFC" />
        <Path d="M21 13v8M35 13v8M13 26h30" fill="none" />
        <Path d="M24 31v7M32 31v7" strokeWidth={3.4} />
      </> : kind === 'pending' ? <>
        <Path d="M16 34h24l-3-4v-7a9 9 0 0 0-18 0v7Z" fill="#F8ECD9" />
        <Path d="M24 39a4 4 0 0 0 8 0M28 11v3M13 20l-3-2M43 20l3-2" fill="none" />
      </> : <>
        <Circle cx={28} cy={27} r={16} fill="#FFFDFC" />
        <Path d="M28 17v11l7 4M19 9l-5 4M37 9l5 4M18 43l-2 4M38 43l2 4" fill="none" />
      </>}
    </G>
  </Svg>;
}
