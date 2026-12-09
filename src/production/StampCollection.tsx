import React, { useState } from 'react';
import { Image, StyleSheet, Text, View, type ImageSourcePropType } from 'react-native';
import { theme } from '../ui';

/** Illustration order is visual only; the server remains the stamp balance source. */
export const STAMP_ARTWORK: ReadonlyArray<{
  id: string;
  label: string;
  source: ImageSourcePropType;
}> = [
  { id: 'dango', label: 'だんご', source: require('../../assets/stamps/dango.png') },
  { id: 'dorayaki', label: 'どら焼き', source: require('../../assets/stamps/dorayaki.png') },
  { id: 'nerikiri', label: '練り切り', source: require('../../assets/stamps/nerikiri.png') },
  { id: 'kashiwa-mochi', label: '柏もち', source: require('../../assets/stamps/kashiwa-mochi.png') },
  { id: 'strawberry-daifuku', label: 'いちご大福', source: require('../../assets/stamps/strawberry-daifuku.png') },
];

/** Decorative collection. This never awards stamps or changes the reward rules. */
export function StampCollection({ required, collected }: { required: number; collected: number }) {
  const [rowWidth, setRowWidth] = useState(0);
  const total = Number.isFinite(required) ? Math.max(0, Math.trunc(required)) : 0;
  const count = Number.isFinite(collected) ? Math.max(0, Math.min(total, Math.trunc(collected))) : 0;
  const visibleTotal = Math.min(total, 30);
  const columns = Math.max(1, Math.min(visibleTotal, 5));
  const gap = 6;
  const size = rowWidth > 0 ? Math.min(56, Math.max(24, Math.floor((rowWidth - (columns - 1) * gap) / columns))) : 40;
  const collectedNames = Array.from({ length: Math.min(count, STAMP_ARTWORK.length) }, (_, index) => STAMP_ARTWORK[index].label);

  return <View
    accessible accessibilityRole="image"
    accessibilityLabel={'スタンプ' + total + '個中' + count + '個'}
    accessibilityHint={collectedNames.length
      ? '集めた和菓子：' + collectedNames.join('、') + '。スタンプを集めると、順に違うイラストが増えます。'
      : 'スタンプを集めると、順に違う和菓子のイラストが増えます。'}
    onLayout={(event) => setRowWidth(event.nativeEvent.layout.width)}
    style={s.collection}
  >
    {Array.from({ length: visibleTotal }, (_, index) => {
      const artwork = STAMP_ARTWORK[index % STAMP_ARTWORK.length];
      const earned = index < count;
      return <View key={index} accessible={false}
        style={[s.slot, { width: size, height: size }, earned ? s.earned : s.empty]}>
        <Image source={artwork.source} accessible={false}
          style={{ width: size - 6, height: size - 6, opacity: earned ? 1 : 0.2 }}
          resizeMode="contain" />
        <View accessible={false} style={[s.number, earned && s.earnedNumber]}>
          <Text accessible={false} style={[s.numberText, earned && s.earnedNumberText]}>{index + 1}</Text>
        </View>
      </View>;
    })}
  </View>;
}

const s = StyleSheet.create({
  collection: { width: '100%', flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingBottom: 2 },
  slot: { borderWidth: 1, borderRadius: 16, alignItems: 'center', justifyContent: 'center', position: 'relative' },
  earned: { backgroundColor: '#FCE6ED', borderColor: '#C47790' },
  empty: { backgroundColor: '#FFFAFC', borderColor: '#E3BBC9', borderStyle: 'dashed' },
  number: { position: 'absolute', right: -2, bottom: -2, width: 17, height: 17, borderRadius: 9, borderWidth: 1, borderColor: '#E3BBC9', backgroundColor: '#FFFAFC', alignItems: 'center', justifyContent: 'center' },
  earnedNumber: { backgroundColor: theme.green, borderColor: theme.green },
  numberText: { fontFamily: theme.bodyFont, fontSize: 10, lineHeight: 14, fontWeight: '600', color: '#7B5B68' },
  earnedNumberText: { color: theme.white },
});
