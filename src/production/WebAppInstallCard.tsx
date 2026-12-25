import React, { useEffect, useState } from 'react';
import { Button, Card, Heading, Muted } from '../ui';
import { isAppleMobileBrowser, isInstalledWebApp, isWebAppLocation } from './webApp';

interface InstallPrompt extends Event { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> }
let pendingPrompt: InstallPrompt | null = null;
if (typeof window !== 'undefined' && window.location) {
  window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); pendingPrompt = event as InstallPrompt; });
  window.addEventListener('appinstalled', () => { pendingPrompt = null; });
}

/** Installation guidance lives in settings so the member QR stays unobstructed. */
export function WebAppInstallCard({ allowLocalTest = false }: { allowLocalTest?: boolean } = {}) {
  const [prompt, setPrompt] = useState<InstallPrompt | null>(pendingPrompt);
  const [installed, setInstalled] = useState(isInstalledWebApp);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.location) return;
    const available = (event: Event) => { event.preventDefault(); setPrompt(event as InstallPrompt); };
    const complete = () => { setInstalled(true); setPrompt(null); };
    window.addEventListener('beforeinstallprompt', available); window.addEventListener('appinstalled', complete);
    return () => { window.removeEventListener('beforeinstallprompt', available); window.removeEventListener('appinstalled', complete); };
  }, []);
  if (typeof window === 'undefined' || !isWebAppLocation(window.location, window.isSecureContext, allowLocalTest) || installed) return null;
  return <Card><Heading>ホーム画面に追加</Heading>
    <Muted>アイコンから、会員証やメニューリストをすぐに開けます。同じメールアドレスで、iPhoneアプリの会員情報も引き継げます。</Muted>
    {prompt ? <Button label="ホーム画面に追加する" loading={busy} disabled={busy} onPress={() => {
      if (busy) return;
      setBusy(true);
      void prompt.prompt().then(() => prompt.userChoice).then(result => {
        if (result.outcome === 'accepted') setInstalled(true);
        pendingPrompt = null; setPrompt(null);
      }).catch(() => { setPrompt(null); }).finally(() => setBusy(false));
    }} /> : <Muted>{isAppleMobileBrowser()
      ? 'Safariの共有ボタンから「ホーム画面に追加」を選んでください。通知の設定は、追加したアイコンから開いて行います。'
      : 'ブラウザのメニューから「アプリをインストール」または「ホーム画面に追加」を選んでください。'}</Muted>}
  </Card>;
}
