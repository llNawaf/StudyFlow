import { defineConfig } from '@playwright/test';

export default defineConfig({
    testDir: 'tests/e2e',
    workers: 1,
    reporter: 'line',
    use: { baseURL: 'http://127.0.0.1:8765', actionTimeout: 10_000 },
    webServer: { command: 'npm start', url: 'http://127.0.0.1:8765', reuseExistingServer: false }
});
