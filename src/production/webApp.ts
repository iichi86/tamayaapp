/** Browser-only distribution uses the same app, API and account as the native app. */
export const WEB_APP_PATH = '/app/';
export const WEB_APP_WORKER = '/app/service-worker.js';
export const WEB_APP_ORIGIN = 'https://tamayaapp.onrender.com';

export function isWebAppLocation(location: Pick<Location, 'origin' | 'pathname' | 'hostname'> | undefined,
  secure: boolean, allowLocalTest = false): boolean {
  return Boolean(location && secure && location.pathname.startsWith(WEB_APP_PATH)
    && (location.origin === WEB_APP_ORIGIN || allowLocalTest && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)));
}
export function isInstalledWebApp(): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  return window.matchMedia?.('(display-mode: standalone)').matches === true
    || (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
}
export function isAppleMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}
export function webPushSupportMessage(): string {
  if (isAppleMobileBrowser() && !isInstalledWebApp()) {
    return 'iPhoneでは、Safariの共有メニューから「ホーム画面に追加」し、追加したアイコンから開くと通知を設定できます。対応するiOSが必要です。';
  }
  return 'このブラウザではプッシュ通知を利用できません。通知に対応するブラウザで開いてください。受付状況やチャットはアプリ内で確認できます。';
}

let registration: Promise<ServiceWorkerRegistration> | null = null;
export function registerPwaWorker(options: { allowLocalTest?: boolean } = {}): Promise<ServiceWorkerRegistration> {
  if (typeof window === 'undefined' || !isWebAppLocation(window.location, window.isSecureContext, options.allowLocalTest)
    || !('serviceWorker' in navigator)) return Promise.reject(new Error('WEB_APP_NOT_SUPPORTED'));
  if (registration) return registration;
  const pending = navigator.serviceWorker.register(WEB_APP_WORKER, { scope: WEB_APP_PATH, updateViaCache: 'none' })
    .then(async registered => {
      if (registered.active) return registered;
      await new Promise<void>((resolve, reject) => {
        const worker = registered.installing ?? registered.waiting;
        if (!worker) { reject(new Error('WEB_WORKER_NOT_READY')); return; }
        const timer = setTimeout(() => { worker.removeEventListener('statechange', changed); reject(new Error('WEB_WORKER_NOT_READY')); }, 12_000);
        const changed = () => {
          if (worker.state === 'activated') { clearTimeout(timer); worker.removeEventListener('statechange', changed); resolve(); }
          else if (worker.state === 'redundant') { clearTimeout(timer); worker.removeEventListener('statechange', changed); reject(new Error('WEB_WORKER_NOT_READY')); }
        };
        worker.addEventListener('statechange', changed); changed();
      });
      return registered;
    });
  registration = pending;
  void pending.catch(() => { if (registration === pending) registration = null; });
  return pending;
}

export function pwaWorkerRequest(registration: ServiceWorkerRegistration, data: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const worker = registration.active;
    if (!worker) { reject(new Error('WEB_WORKER_NOT_READY')); return; }
    const channel = new MessageChannel();
    const timer = setTimeout(() => { channel.port1.close(); reject(new Error('WEB_WORKER_NOT_READY')); }, 5000);
    channel.port1.onmessage = event => {
      clearTimeout(timer); channel.port1.close();
      const response = event.data;
      if (!response || response.ok !== true) reject(new Error('WEB_WORKER_NOT_READY'));
      else resolve(response.value);
    };
    worker.postMessage(data, [channel.port2]);
  });
}

let bootstrapped = false;
export function startWebApp(): void {
  if (bootstrapped || typeof window === 'undefined' || !isWebAppLocation(window.location, window.isSecureContext)) return;
  bootstrapped = true;
  void registerPwaWorker().catch(() => { /* Membership still works if installation support is unavailable. */ });
}
