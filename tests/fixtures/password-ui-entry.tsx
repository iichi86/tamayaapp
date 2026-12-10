/** Offline password lifecycle fixture. Values are invented; no authentication or storage. */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { View } from 'react-native';
import { PasswordField } from '../../src/production/PasswordField';

const query = new URLSearchParams(location.search);
const label = query.get('label') ?? 'パスワード';
const inventedPassword = '試験用だけ Ab1&!? かな';
let updateValue: (value: string) => void = () => {};
let updateEditable: (editable: boolean) => void = () => {};
let remount: () => void = () => {};
let switchAccount: () => void = () => {};
let setMounted: (mounted: boolean) => void = () => {};
let snapshot = { value: '', editable: true, account: 'account-a', mount: 0, mounted: true };

function Fixture() {
  const [value, changeValue] = useState(query.has('prefilled') ? inventedPassword : '');
  const [editable, changeEditable] = useState(!query.has('disabled'));
  const [account, changeAccount] = useState('account-a');
  const [mount, changeMount] = useState(0);
  const [mounted, changeMounted] = useState(true);
  updateValue = changeValue;
  updateEditable = changeEditable;
  remount = () => changeMount(current => current + 1);
  switchAccount = () => {
    changeAccount(current => current === 'account-a' ? 'account-b' : 'account-a');
    changeValue('別の架空アカウント 6b!?');
  };
  setMounted = changeMounted;
  snapshot = { value, editable, account, mount, mounted };
  return <View testID="password-ui-fixture" style={{ maxWidth: 480, padding: 16, gap: 16, alignSelf: 'center', width: '100%' }}>
    {mounted && <PasswordField key={`${account}:${mount}`} label={label} value={value} onChange={changeValue} editable={editable} maxLength={128} />}
  </View>;
}

const fixture = {
  state: () => ({ ...snapshot }),
  setValue: (value: string) => updateValue(value),
  setEditable: (editable: boolean) => updateEditable(editable),
  remount: () => remount(),
  switchAccount: () => switchAccount(),
  setMounted: (mounted: boolean) => setMounted(mounted),
};
declare global { interface Window { passwordFixture: typeof fixture } }
window.passwordFixture = fixture;
createRoot(document.getElementById('root')!).render(<Fixture />);
