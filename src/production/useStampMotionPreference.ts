import { useEffect, useState } from 'react';
import { AccessibilityInfo, Platform } from 'react-native';

/** Until the OS preference is known, choose the still presentation. */
export function useStampMotionPreference() {
  const [reduced, setReduced] = useState(true);
  useEffect(() => {
    if (Platform.OS === 'web' && typeof globalThis.matchMedia === 'function') {
      const query = globalThis.matchMedia('(prefers-reduced-motion: reduce)');
      const change = () => setReduced(query.matches);
      change(); query.addEventListener('change', change);
      return () => query.removeEventListener('change', change);
    }
    let mounted = true;
    let changed = false;
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', value => {
      changed = true;
      if (mounted) setReduced(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then(value => {
      if (mounted && !changed) setReduced(value);
    }).catch(() => { /* Keep the accessible still version on an unavailable API. */ });
    return () => { mounted = false; subscription?.remove(); };
  }, []);
  return reduced;
}
