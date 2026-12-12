import React, { useEffect, useRef, useState } from 'react';
import { Animated, AppState, Image, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Button, theme } from '../ui';
import { STAMP_ARTWORK } from './StampCollection';
import type { StampCelebrationEvent } from './stampCelebration';
import { useStampMotionPreference } from './useStampMotionPreference';

/** A short, inline acknowledgement. The real QR and coupon list remain usable. */
export function StampCelebration({ event, active, onDismiss, onViewRewards }: {
  event: StampCelebrationEvent | null; active: boolean; onDismiss: () => void; onViewRewards: () => void;
}) {
  const reducedMotion = useStampMotionPreference();
  const [ticketPhase, setTicketPhase] = useState(false);
  const scale = useRef(new Animated.Value(1)).current;
  const opacity = useRef(new Animated.Value(1)).current;
  const ticketOpacity = useRef(new Animated.Value(1)).current;
  const ticketLift = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    scale.stopAnimation(); opacity.stopAnimation(); ticketOpacity.stopAnimation(); ticketLift.stopAnimation();
    scale.setValue(1); opacity.setValue(1);
    ticketOpacity.setValue(1); ticketLift.setValue(0);
    setTicketPhase(Boolean(event?.kind === 'reward' && reducedMotion));
    if (!active || !event) return;
    let phaseTimer: ReturnType<typeof setTimeout> | undefined;
    const driver = Platform.OS !== 'web';
    const pop = () => {
      scale.setValue(.78); opacity.setValue(.6);
      Animated.parallel([
        Animated.sequence([
          Animated.spring(scale, { toValue: 1.06, speed: 17, bounciness: 6, useNativeDriver: driver }),
          Animated.timing(scale, { toValue: 1, duration: 130, useNativeDriver: driver }),
        ]),
        Animated.timing(opacity, { toValue: 1, duration: 220, useNativeDriver: driver }),
      ]).start();
    };
    if (!reducedMotion) {
      pop();
      if (event.kind === 'reward') phaseTimer = setTimeout(() => {
        ticketOpacity.setValue(0); ticketLift.setValue(12); setTicketPhase(true);
        Animated.parallel([
          Animated.timing(ticketOpacity, { toValue: 1, duration: 360, useNativeDriver: driver }),
          Animated.timing(ticketLift, { toValue: 0, duration: 440, useNativeDriver: driver }),
        ]).start();
      }, 1100);
    }
    const hideTimer = setTimeout(onDismiss, event.kind === 'reward' ? 10_000 : 6_000);
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') return;
      scale.stopAnimation(); opacity.stopAnimation(); ticketOpacity.stopAnimation(); ticketLift.stopAnimation();
      clearTimeout(phaseTimer); clearTimeout(hideTimer); onDismiss();
    });
    return () => {
      clearTimeout(phaseTimer); clearTimeout(hideTimer); subscription?.remove();
      scale.stopAnimation(); opacity.stopAnimation(); ticketOpacity.stopAnimation(); ticketLift.stopAnimation();
    };
  }, [event?.key, active, reducedMotion, onDismiss, scale, opacity, ticketOpacity, ticketLift]);
  if (!event || !active) return null;
  const artwork = STAMP_ARTWORK[(event.position - 1) % STAMP_ARTWORK.length];
  const reward = event.kind === 'reward';
  return <View testID="stamp-celebration" style={s.banner} accessibilityLiveRegion="polite">
    <View style={s.closeRow}><Text style={s.eyebrow}>ご来店ありがとうございます</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="スタンプ獲得のお知らせを閉じる" onPress={onDismiss} style={s.close}>
        <Text style={s.closeText}>×</Text>
      </Pressable>
    </View>
    <Animated.View testID={reward && ticketPhase ? 'stamp-celebration-ticket' : 'stamp-celebration-stamp'}
      style={[s.main, { opacity, transform: [{ scale }] }]}>
      <View style={s.artwork} accessible accessibilityRole="image" accessibilityLabel={`${event.position}個目のスタンプ：${artwork.label}`}>
        <Image accessible={false} source={artwork.source} style={s.image} resizeMode="contain" />
        <Text accessible={false} style={s.artworkNumber}>{event.position}</Text>
      </View>
      <View style={s.copy}>
        <Text style={s.title}>{reward && ticketPhase ? '特典チケットが届きました' : '来店スタンプが増えました'}</Text>
        <Text style={s.body}>{reward ? `${event.required}個のスタンプがそろいました` : 'ひとつずつ、かわいいお菓子を集めましょう。'}</Text>
      </View>
    </Animated.View>
    {reward && ticketPhase && <Animated.View testID="stamp-earned-ticket" style={[s.ticket, { opacity: ticketOpacity, transform: [{ translateY: ticketLift }] }]}>
      <Text style={s.ticketTitle}>生菓子の特典チケット</Text>
      <Text style={s.body}>特典欄で内容と有効期限を確認できます。</Text>
      <Button label="特典チケットを見る" onPress={onViewRewards} style={s.ticketButton} />
    </Animated.View>}
  </View>;
}

const s = StyleSheet.create({
  banner: { backgroundColor: '#FFF7FA', borderColor: '#E8BACB', borderWidth: 1, borderRadius: 18, paddingHorizontal: 16, paddingBottom: 16, gap: 6 },
  closeRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 },
  eyebrow: { flexShrink: 1, fontFamily: theme.bodyFont, fontSize: 12, lineHeight: 19, color: theme.green, fontWeight: '600' },
  close: { alignSelf: 'flex-start', minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center', marginRight: -10 },
  closeText: { fontFamily: theme.bodyFont, fontSize: 25, lineHeight: 30, color: theme.green },
  main: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingBottom: 6 },
  artwork: { width: 60, height: 60, borderRadius: 18, borderColor: '#DDA5B9', borderWidth: 1, backgroundColor: '#FBE2EB', alignItems: 'center', justifyContent: 'center' },
  image: { width: 52, height: 52 },
  artworkNumber: { position: 'absolute', bottom: -3, right: -3, fontFamily: theme.bodyFont, fontSize: 10, lineHeight: 17, width: 18, height: 18, textAlign: 'center', borderRadius: 9, color: '#FFFFFF', backgroundColor: theme.green, overflow: 'hidden' },
  copy: { flex: 1, gap: 5 },
  title: { fontFamily: theme.bodyFont, fontSize: 18, lineHeight: 27, fontWeight: '700', color: theme.ink },
  body: { fontFamily: theme.bodyFont, fontSize: 13, lineHeight: 21, color: theme.muted },
  ticket: { gap: 9, borderTopColor: '#DCAABD', borderTopWidth: 1, borderStyle: 'dashed', paddingTop: 14 },
  ticketTitle: { fontFamily: theme.bodyFont, fontSize: 18, lineHeight: 27, color: theme.green, fontWeight: '700' },
  ticketButton: { minHeight: 48, marginTop: 3 },
});
