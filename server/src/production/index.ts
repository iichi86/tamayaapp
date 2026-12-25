import { Pool } from 'pg';
import { resolve } from 'node:path';
import { createProductionApp, processDeletionJobs } from './app.js';
import { createFirebaseIdentityProvider } from './auth.js';
import { loadProductionEnvironment, loadStoreConfiguration, productionConfig, ProductionConfigurationError } from './config.js';
import { PostgresDatabase } from './database.js';
import { startListeningWithMaintenance, type MaintenanceWorker } from './maintenanceWorker.js';
import { PostgresCommerceDatabase } from './commerceDatabase.js';
import { commerceConfiguration } from './commerceConfiguration.js';
import { createExpoPushDispatcher, startPushWorker } from './pushDispatcher.js';
import { createWebPushProvider } from './webPushProvider.js';

async function main(): Promise<void> {
  loadProductionEnvironment();
  const config = productionConfig();
  const store = loadStoreConfiguration(config);
  const pool = new Pool({
    connectionString: config.databaseUrl, ssl: config.databaseSsl, max: 10,
    connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000,
    statement_timeout: 15_000, query_timeout: 20_000, application_name: 'tamaya-management-api',
  });
  const db = new PostgresDatabase(pool);
  const commerceDb = new PostgresCommerceDatabase(pool, { storeId: store.id });
  const commerceConfig = commerceConfiguration(process.env, config);
  let app: Awaited<ReturnType<typeof createProductionApp>> | undefined;
  let worker: MaintenanceWorker | undefined;
  let pushWorker: ReturnType<typeof startPushWorker> | undefined;
  try {
    await db.upsertStore(store, config.projectId);
    const verifier = createFirebaseIdentityProvider({ projectId: config.projectId, mode: config.authMode, emulatorHost: config.emulatorHost });
    app = await createProductionApp({
      db, verifier, projectId: config.projectId, storeId: store.id, qrSecret: config.qrSecret,
      allowedOrigins: config.allowedOrigins, localOnly: config.environment === 'local',
      authMode: config.authMode, logger: true, trustProxyHops: config.trustProxyHops,
      webAppDirectory: process.env.WEB_APP_DIRECTORY || resolve(process.cwd(), 'web'),
      commerce: {
        db: commerceDb,
        reservationsEnabled: commerceConfig.reservationsEnabled, pushEnabled: commerceConfig.pushEnabled,
        webPush: commerceConfig.webPush,
        onQueued: () => pushWorker?.wake(),
      },
    });
    let processing = false;
    let nextRetentionRun = 0;
    const runMaintenance = async () => {
      if (processing) return;
      processing = true;
      try {
        try {
          const result = await processDeletionJobs(db, verifier, config.projectId);
          if (result.failed) app!.log.warn({ event: 'account_deletion_retry', count: result.failed }, '未完了の退会処理を次回再試行します。');
        } catch { app!.log.warn({ event: 'account_deletion_worker_failed' }, '退会処理の再試行を次回実行します。'); }
        try {
          if (await commerceDb.processPickupLifecycle()) pushWorker?.wake();
        } catch { app!.log.warn({ event: 'pickup_lifecycle_failed' }, '取り置きの時刻確認を次回再試行します。'); }
        try {
          if (await commerceDb.expirePendingReservations()) pushWorker?.wake();
        } catch { app!.log.warn({ event: 'reservation_expiry_failed' }, '取り置きの期限確認を次回再試行します。'); }
        if (Date.now() >= nextRetentionRun) {
          nextRetentionRun = Date.now() + 60 * 60_000;
          try {
            await commerceDb.purgeOldReservationContacts();
            await commerceDb.purgeExpiredReservationMessages();
            const counts = await db.purgeDetachedRecords(store.id, config.projectId);
            if (Object.values(counts).some((count) => count > 0)) {
              app!.log.info({ event: 'detached_records_purged', counts }, '90日を経過した退会後の記録を削除しました。');
            }
          } catch {
            nextRetentionRun = Date.now() + 5 * 60_000;
            app!.log.warn({ event: 'detached_record_retention_failed' }, '退会後の記録の定期削除を次回再試行します。');
          }
        }
      }
      finally { processing = false; }
    };
    const listening = await startListeningWithMaintenance(
      () => app!.listen({ host: config.host, port: config.port }), runMaintenance,
      { onError: () => app!.log.warn({ event: 'maintenance_worker_failed' }, '定期処理を次回再試行します。') },
    );
    worker = listening.worker;
    if (commerceConfig.pushEnabled || commerceConfig.webPush.enabled) {
      pushWorker = startPushWorker(createExpoPushDispatcher({
        store: commerceDb, enabled: true, accessToken: commerceConfig.accessToken, nativeEnabled: commerceConfig.pushEnabled,
        webPush: createWebPushProvider(commerceConfig.webPush),
      }), { onError: () => app!.log.warn({ event: 'push_worker_failed' }, '通知は送信待ちとして保持し、次回再試行します。') });
    }
    const address = listening.address;
    console.log(`玉屋 会員サービスAPI: ${address}`);
    console.log(config.authMode === 'emulator' ? 'ローカル検証用です。認証・会員データは本番に引き継ぎません。' : 'Firebase認証・共有PostgreSQLを使用しています。');
    if (!store.reward.operationsEnabled) console.log('正式な特典内容が未確定のため、スタンプ・特典の運用は停止しています。');
    console.log('終了: Ctrl + C');
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      const maintenanceStopped = worker?.stop();
      const pushStopped = pushWorker?.stop();
      try { await app!.close(); }
      finally {
        await maintenanceStopped;
        await pushStopped;
        await db.close();
      }
    };
    const onShutdown = () => {
      void shutdown().catch(() => {
        console.error('管理サーバーの終了処理に失敗しました。秘密値はログへ出力していません。');
        process.exitCode = 1;
      });
    };
    process.once('SIGINT', onShutdown);
    process.once('SIGTERM', onShutdown);
  } catch (error) {
    const maintenanceStopped = worker?.stop();
    const pushStopped = pushWorker?.stop();
    try { if (app) await app.close(); }
    finally {
      await maintenanceStopped;
      await pushStopped;
      await db.close();
    }
    throw error;
  }
}
main().catch((error: unknown) => {
  // Credentials and connection strings can be contained in upstream SDK error messages.
  console.error(error instanceof ProductionConfigurationError ? error.message : '管理サーバーを起動できませんでした。環境変数、DBマイグレーション、認証設定を確認してください。秘密値はログへ出力していません。');
  process.exitCode = 1;
});
