import { expect, test } from "@playwright/test";

async function check(action: () => Promise<void>, fixture: string, expected: string) {
  try { await action(); } catch (error) {
    const actual = error instanceof Error ? error.message : String(error);
    throw new Error(JSON.stringify({ component: "components/web-app", fixture, expected, actual, category: "failed" }), { cause: error });
  }
}

test("deployed Compose Web serves the runtime and remains usable on desktop/mobile", async ({ page }) => {
  await check(() => page.goto("/").then(() => undefined), "deployed web", "Compose Web page loads");
  await check(() => expect(page.locator("body")).toBeVisible(), "deployed web", "application shell is visible");
  await check(async () => { expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true); }, "responsive layout", "no horizontal overflow");
  await check(() => page.evaluate(() => fetch("/runtime-config.js").then((response) => { if (!response.ok) throw new Error(`runtime config HTTP ${response.status}`); })), "runtime config", "deployed session bootstrap is present");
});
