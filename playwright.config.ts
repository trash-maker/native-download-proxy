import { defineConfig, devices } from '@playwright/test';

// Chromium names non-ASCII downloads "download" when the locale is not UTF-8 (bare CI containers).
if (!process.env.LANG && !process.env.LC_ALL) process.env.LANG = 'C.UTF-8';

// Browsers: `npm run test:e2e -- --project=chromium` (any shell), or the E2E_BROWSERS
// environment variable (comma-separated; default: all three).
const wanted = (process.env.E2E_BROWSERS ?? 'chromium,firefox,webkit').split(',').map((s) => s.trim());

export default defineConfig({
  testDir: 'e2e',
  timeout: 120_000,
  fullyParallel: false,
  workers: 1, // one shared server with stateful routes (trickle)
  reporter: [['list']],
  globalSetup: './e2e/global-setup.ts',
  use: {
    baseURL: 'http://localhost:4310',
    acceptDownloads: true,
    trace: 'off',
  },
  webServer: {
    command: 'node e2e/server.mjs',
    url: 'http://localhost:4310/health',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ].filter((p) => wanted.includes(p.name)),
});
