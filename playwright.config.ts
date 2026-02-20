import { defineConfig } from '@playwright/test';

const nodeProcess = (globalThis as {
  process?: { env?: Record<string, string | undefined>; platform?: string };
}).process;

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 12_000 },
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    // Windows developers already have Edge; other platforms use Playwright's
    // bundled Chromium (`npx playwright install chromium`).  Override with
    // PWA_E2E_CHANNEL if a specific installed browser is required.
    channel: nodeProcess?.env?.PWA_E2E_CHANNEL || (nodeProcess?.platform === 'win32' ? 'msedge' : undefined),
    headless: true,
    viewport: { width: 390, height: 844 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'npm run preview -- --host 127.0.0.1 --port 4173',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
