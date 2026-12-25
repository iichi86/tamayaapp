import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  ?? (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
export default defineConfig({
  testDir: './tests', testMatch: 'production.web-app.browser.spec.ts', workers: 1, fullyParallel: false,
  timeout: 120_000, expect: { timeout: 15_000 }, outputDir: 'test-results/web-app',
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report-web' }]],
  use: { headless: true, viewport: { width: 390, height: 900 }, screenshot: 'only-on-failure', trace: 'retain-on-failure',
    // Every allowed URL is fulfilled from our local emulator/API below. Unhandled traffic cannot reach production.
    launchOptions: { ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox', '--proxy-server=http://127.0.0.1:1'] } },
  webServer: { command: 'node scripts/local-services.mjs --no-web', url: 'http://127.0.0.1:3002/health',
    timeout: 180_000, reuseExistingServer: false, stdout: 'pipe', stderr: 'pipe',
    gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },
    env: { CI: '1', WEB_APP_DIRECTORY: resolve(process.cwd(), 'dist-web') } },
});
