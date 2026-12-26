import { useCallback, useEffect, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';

export type StaffReaderMode = 'camera' | 'hid';

/** A device preference only. Staff authorization always comes from the API. */
export function useStaffReaderPreference(storeId: string, staffId: string) {
  const key = `tamaya.staff-reader.v1:${encodeURIComponent(storeId)}:${encodeURIComponent(staffId)}`;
  const [record, setRecord] = useState<{ key: string; mode: StaffReaderMode } | null>(null);
  const revision = useRef(0);
  const writes = useRef(Promise.resolve());
  useEffect(() => {
    let active = true;
    const current = ++revision.current;
    void AsyncStorage.getItem(key).then(value => {
      if (active && revision.current === current) setRecord({ key, mode: value === 'hid' ? 'hid' : 'camera' });
    }).catch(() => {
      if (active && revision.current === current) setRecord({ key, mode: 'camera' });
    });
    return () => { active = false; };
  }, [key]);
  const select = useCallback((mode: StaffReaderMode) => {
    revision.current++;
    setRecord({ key, mode });
    // Keep rapid choices in order. A storage failure must not prevent reading.
    writes.current = writes.current.then(() => AsyncStorage.setItem(key, mode)).catch(() => {});
  }, [key]);
  return { mode: record?.key === key ? record.mode : null, select };
}
