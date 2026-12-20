import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { StoreInfo } from '../../shared/contracts.js';
import { createProductionApp } from '../src/production/app.js';
import type { ProductionDatabasePort, ProductionVerifier } from '../src/production/types.js';

const publishedStore = JSON.parse(readFileSync(new URL('../config/tamaya.json', import.meta.url), 'utf8')) as StoreInfo;

async function setup(store: StoreInfo = structuredClone(publishedStore)) {
  const methods: Pick<ProductionDatabasePort, 'getStore' | 'requestDeletion' | 'completeDeletion'> = {
    getStore: vi.fn(async () => store), requestDeletion: vi.fn(async () => ({ status: 'pending' })), completeDeletion: vi.fn(async () => {}),
  };
  const verifier: ProductionVerifier = {
    verify: vi.fn(async () => { throw new Error('A public information page must not authenticate a user'); }),
    deleteUser: vi.fn(async () => {}), verifyStaffUid: vi.fn(async () => {}),
  };
  const app = await createProductionApp({ db: methods as ProductionDatabasePort, verifier,
    projectId: 'page-test-project', storeId: 'tamaya', qrSecret: 'public-page-test-secret-at-least-32-characters' });
  return { app, methods, verifier };
}

describe('public account-deletion information', () => {
  it('offers outside-app deletion requests without login, with the published operator and contact', async () => {
    const { app, methods, verifier } = await setup();
    try {
      const response = await app.inject('/account-deletion');
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/html; charset=utf-8');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['content-security-policy']).toContain("form-action 'none'");
      expect(response.body).toContain('むさしの玉屋 会員サービスの退会・アカウント削除');
      expect(response.body).toContain('オンエイト');
      expect(response.body).toContain('href="tel:08049097012"');
      expect(response.body).toContain('アプリへのログインや再インストールをせずに');
      expect(response.body).toContain('「設定」→「退会・アカウント削除」');
      expect(response.body).toContain('現在のパスワードは、アプリ内の本人確認画面に入力');
      expect(response.body).toContain('電話やメッセージで、パスワードや確認コードを伝えない');
      expect(response.body).toContain('href="/privacy"');
      expect(response.body).toContain('href="/support"');
      expect(methods.getStore).toHaveBeenCalledWith('tamaya');
      expect(verifier.verify).not.toHaveBeenCalled();
      expect(verifier.deleteUser).not.toHaveBeenCalled();
      expect(methods.requestDeletion).not.toHaveBeenCalled();
      expect(methods.completeDeletion).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('includes the existing deletion and distinct retention conditions without changing the policy', async () => {
    const source = structuredClone(publishedStore), original = JSON.stringify(source);
    const { app } = await setup(source);
    try {
      const response = await app.inject('/account-deletion');
      for (const condition of [
        '記録の発生から90日経過後', '退会処理の完了記録は、処理完了から90日経過後',
        '受取希望日時から90日経過後', '別に保管されるログやバックアップ',
        '会員情報を削除する際には、誕生月', 'その後180日以内',
        '会員削除時に予約の会員参照を切り離します。',
      ]) {
        expect(publishedStore.legal.privacyText).toContain(condition);
        expect(response.body).toContain(condition);
      }
      expect(response.body).toContain('スタンプと未使用の特典は失効し、元に戻せません');
      expect(response.body).toContain('スタッフのアカウント識別子を匿名化');
      expect(JSON.stringify(source)).toBe(original);
    } finally { await app.close(); }
  });

  it('escapes configured text and does not turn an untrusted contact value into a link', async () => {
    const store = structuredClone(publishedStore);
    store.name = '<script>store-name</script>';
    store.operator.name = '<img src=x onerror=alert(1)>';
    store.operator.phone = '\"><a href="javascript:alert(1)">unsafe</a>';
    store.legal.privacyText = '<script>private-policy-markup</script>';
    const { app } = await setup(store);
    try {
      const response = await app.inject('/account-deletion');
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('&lt;script&gt;store-name&lt;/script&gt;');
      expect(response.body).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(response.body).toContain('&lt;script&gt;private-policy-markup&lt;/script&gt;');
      expect(response.body).not.toContain('<script>');
      expect(response.body).not.toContain('<img ');
      expect(response.body).not.toContain('href="javascript:');
      expect(response.body).not.toContain('href="tel:');
    } finally { await app.close(); }
  });

  it('keeps the page fixed to the configured store and never accepts a public deletion mutation', async () => {
    const { app, methods, verifier } = await setup();
    try {
      const response = await app.inject('/account-deletion?storeId=other&uid=private-user&email=private%40example.test');
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain('private-user');
      expect(response.body).not.toContain('private@example.test');
      expect(methods.getStore).toHaveBeenLastCalledWith('tamaya');
      expect((await app.inject({ method: 'POST', url: '/account-deletion', payload: { uid: 'private-user' } })).statusCode).toBe(404);
      const support = await app.inject('/support');
      expect(support.body).toContain('href="/account-deletion"');
      expect(methods.requestDeletion).not.toHaveBeenCalled();
      expect(methods.completeDeletion).not.toHaveBeenCalled();
      expect(verifier.verify).not.toHaveBeenCalled();
      expect(verifier.deleteUser).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});
