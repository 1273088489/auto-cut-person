import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const syntheticFixture = fileURLToPath(new URL("../../web-app/public/fixtures/synthetic-preview.mp4", import.meta.url));
const expectedFixtureBytes = 244_551;
const expectedFixtureSha256 = "3741c802f80007bc6ab845812c04f004e21ab423fe327f7b365d45c94d74c41f";

async function check(action: () => Promise<void>, fixture: string, expected: string) {
  try { await action(); } catch (error) {
    const actual = error instanceof Error ? error.message : String(error);
    throw new Error(JSON.stringify({ component: "components/web-app", fixture, expected, actual, category: "failed" }), { cause: error });
  }
}

test("deployed Compose Web serves the runtime and completes a signed object round trip", async ({ page }, testInfo) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const apiResponses: Array<{ url: string; status: number }> = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/api/")) apiResponses.push({ url: url.pathname, status: response.status() });
  });

  await check(async () => {
    const response = await page.goto("/");
    expect(response?.ok()).toBe(true);
  }, "deployed web", "Compose Web page loads");
  await check(async () => {
    const sidebar = page.locator('aside[aria-label="工作流导航"]');
    await expect(sidebar).toBeAttached();
    // Below the 1024px breakpoint the sidebar is collapsed behind a hamburger; reveal it first.
    if ((page.viewportSize()?.width ?? 0) < 1024) {
      const menuButton = page.getByRole("button", { name: "打开导航" });
      await menuButton.click();
    }
    await expect(sidebar).toBeVisible();
  }, "deployed web", "React application shell is reachable");
  await check(async () => { expect(await page.locator("#root").innerHTML()).not.toBe(""); }, "deployed web", "React root is not empty");
  await check(async () => {
    expect(apiResponses.length).toBeGreaterThan(0);
    expect(apiResponses.filter((response) => response.status >= 400)).toEqual([]);
  }, "deployed web API", "initial workspace requests succeed");
  await check(async () => {
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  }, "browser diagnostics", "no page or console errors");
  await check(async () => { expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true); }, "responsive layout", "no horizontal overflow");
  await check(() => page.evaluate(() => fetch("/runtime-config.js").then((response) => { if (!response.ok) throw new Error(`runtime config HTTP ${response.status}`); })), "runtime config", "deployed session bootstrap is present");

  await check(async () => {
    const fixtureName = `synthetic-${testInfo.project.name}-${testInfo.workerIndex}-${Date.now()}.mp4`;
    const fixture = await readFile(syntheticFixture);
    expect(fixture.byteLength).toBe(expectedFixtureBytes);

    await page.getByRole("button", { name: "素材", exact: true }).click();
    await expect(page.getByRole("heading", { name: "汇集能证明卖点的画面" })).toBeVisible();

    const createResponsePromise = page.waitForResponse((response) => {
      const request = response.request();
      return request.method() === "POST" && /\/api\/v1\/workspaces\/[^/]+\/assets$/.test(new URL(response.url()).pathname);
    });
    const uploadResponsePromise = page.waitForResponse((response) => {
      const request = response.request();
      return request.method() === "PUT" && /\/autocut\/private\//.test(new URL(response.url()).pathname);
    });
    const completeResponsePromise = page.waitForResponse((response) => {
      const request = response.request();
      return request.method() === "POST" && /\/api\/v1\/workspaces\/[^/]+\/assets\/[^/]+\/upload\/complete$/.test(new URL(response.url()).pathname);
    });

    await page.getByLabel("选择图片或视频素材").setInputFiles({ name: fixtureName, mimeType: "video/mp4", buffer: fixture });
    const [createResponse, uploadResponse, completeResponse] = await Promise.all([
      createResponsePromise,
      uploadResponsePromise,
      completeResponsePromise
    ]);

    expect(createResponse.status()).toBe(201);
    expect(uploadResponse.status()).toBe(200);
    expect(await uploadResponse.headerValue("access-control-allow-origin")).toBe(new URL(page.url()).origin);
    expect(completeResponse.status()).toBe(200);

    const completed = await completeResponse.json() as { status?: string; media?: { preview_url?: string } };
    expect(completed.status).toBe("ready");
    expect(completed.media?.preview_url).toMatch(/^https:\/\/127\.0\.0\.1:\d+\//);

    const uploadedAsset = page.locator(".asset-list li").filter({ hasText: fixtureName });
    await expect(uploadedAsset).toBeVisible();
    await expect(uploadedAsset.getByText("已就绪", { exact: true })).toBeVisible();

    const downloaded = await page.evaluate(async (url) => {
      const response = await fetch(url);
      const bytes = await response.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return {
        status: response.status,
        byteLength: bytes.byteLength,
        sha256: Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join(""),
        etag: response.headers.get("ETag")
      };
    }, completed.media!.preview_url!);
    expect(downloaded.status).toBe(200);
    expect(downloaded.byteLength).toBe(expectedFixtureBytes);
    expect(downloaded.sha256).toBe(expectedFixtureSha256);
    expect(downloaded.etag).toBeTruthy();
  }, "signed object upload", "create, cross-origin PUT, complete, immediate ready state, and signed GET checksum succeed");

  await check(async () => {
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  }, "browser diagnostics after upload", "signed object round trip produces no page or console errors");
});
