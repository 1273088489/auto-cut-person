import { expect, test } from "@playwright/test";

async function check(action: () => Promise<void>, fixture: string, expected: string) {
  try { await action(); } catch (error) {
    const actual = error instanceof Error ? error.message : String(error);
    throw new Error(JSON.stringify({ component: "components/web-app", fixture, expected, actual, category: "failed" }), { cause: error });
  }
}

test("local mock supports candidate selection, render progress, and preview", async ({ page }) => {
  await check(() => page.goto("/").then(() => undefined), "ready workspace", "local mock page loads");
  await check(() => expect(page.getByRole("heading", { name: "巷口牛肉面 · 午市套餐" })).toBeVisible(), "ready workspace", "project heading visible");
  await check(() => page.getByRole("button", { name: "候选", exact: true }).click(), "navigation", "candidate view opens");
  await check(() => expect(page.getByRole("heading", { name: "选择最符合这次目标的表达" })).toBeVisible(), "candidates view", "candidate heading visible");
  const candidate = page.getByRole("radio", { name: /节奏明快/ });
  await check(() => candidate.check(), "candidate selection", "radio selected");
  await check(() => page.getByRole("button", { name: /确认候选方案|已确认此方案/ }).click(), "candidate selection", "selection submitted");
  await check(() => expect(page.getByRole("status")).toContainText("候选方案已确认"), "candidate selection", "selection acknowledgement");
  await check(() => page.getByRole("button", { name: "前往渲染", exact: true }).click(), "candidate selection", "render view opens");
  await check(() => expect(page.getByRole("heading", { name: "把已确认方案制成预览" })).toBeVisible(), "render view", "render heading visible");
  await check(() => expect(page.getByText("已完成").first()).toBeVisible(), "render view", "completed stage visible");
  await check(() => page.getByRole("button", { name: "查看预览" }).click(), "render completion", "preview view opens");
  await check(() => expect(page.getByRole("heading", { name: "检查成片内容" })).toBeVisible(), "preview view", "preview heading visible");
  await check(() => expect(page.locator(".video-frame")).toBeVisible(), "preview view", "video frame visible");
});
