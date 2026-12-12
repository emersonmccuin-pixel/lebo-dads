import {defineConfig} from '@playwright/test';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const port = 5191;
const remote = process.env.E2E_BASE_URL; // set to check a deployed site instead of a local server
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  workers: 1, // one shared local server; parallel sign-ups trip its rate limits
  reporter: process.env.CI ? [['list'], ['html', {open: 'never', outputFolder: 'playwright-report'}]] : 'list',
  use: {baseURL: remote || `http://127.0.0.1:${port}`, viewport: {width: 390, height: 844}, trace: 'retain-on-failure'},
  webServer: remote ? undefined : {
    command: 'node serve.mjs',
    url: `http://127.0.0.1:${port}/api/config`,
    reuseExistingServer: false,
    timeout: 60_000,
    // In-memory database, local test sign-in, no background jobs or outside services.
    env: {PORT: String(port), HOST: '127.0.0.1', DEV_LOGIN: '1', BACKGROUND_JOBS: '0', TOWN_FIXTURE: '1', UPLOAD_DIR: mkdtempSync(join(tmpdir(), 'lebo-e2e-')), DATABASE_URL: '', RAILWAY_ENVIRONMENT_ID: '', RAILWAY_ENVIRONMENT: '', RAILWAY_PROJECT_ID: ''},
  },
});
