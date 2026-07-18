import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./web",
  outputDir: "test-results",
  reporter: [["list"], ["json", { outputFile: "test-results/web-results.json" }]],
  retries: process.env.CI ? 1 : 0,
  use: { baseURL: "http://127.0.0.1:4174", trace: "retain-on-failure", screenshot: "only-on-failure" },
  webServer: { command: "npm run dev -- --port 4174", cwd: "../web-app", url: "http://127.0.0.1:4174", reuseExistingServer: true },
  projects: [{ name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }]
});
