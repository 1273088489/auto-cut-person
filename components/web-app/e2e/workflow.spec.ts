import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type TestInfo } from "@playwright/test";

const steps = [
  ["素材", "汇集能证明卖点的画面"],
  ["脚本与分镜", "逐镜确认叙事与口播"],
  ["候选", "选择最符合这次目标的表达"],
  ["渲染", "把已确认方案制成预览"],
  ["预览", "检查成片内容"],
  ["导出记录", "获取并管理成片"]
] as const;

async function openStep(page: Page, label: string, mobile: boolean) {
  if (mobile) {
    const menu = page.getByRole("button", { name: "打开导航" });
    await menu.focus();
    await page.keyboard.press("Enter");
  }
  const target = page.getByRole("button", { name: label, exact: true });
  await target.focus();
  await page.keyboard.press("Enter");
}

async function expectNoHorizontalOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
    offenders: Array.from(document.querySelectorAll<HTMLElement>("body *"))
      .filter((element) => element.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .slice(0, 8)
      .map((element) => ({
        element: `${element.tagName.toLowerCase()}.${element.className}`,
        right: Math.round(element.getBoundingClientRect().right),
        width: Math.round(element.getBoundingClientRect().width),
        overflow: getComputedStyle(element).overflowX
      }))
  }));
  expect(dimensions.document, JSON.stringify(dimensions.offenders)).toBeLessThanOrEqual(dimensions.viewport);
}

test("merchant workflow is responsive and keyboard operable", async ({ page }, testInfo: TestInfo) => {
  const mobile = testInfo.project.name === "mobile";
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "巷口牛肉面 · 午市套餐" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: testInfo.outputPath("project.png"), fullPage: true });

  for (const [label, heading] of steps) {
    await openStep(page, label, mobile);
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  }

  await openStep(page, "候选", mobile);
  const briskCandidate = page.getByRole("radio", { name: /节奏明快/ });
  await briskCandidate.focus();
  await page.keyboard.press("Space");
  await expect(briskCandidate).toBeChecked();

  await openStep(page, "预览", mobile);
  await expect(page.locator("#main-content")).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  const frame = page.locator(".video-frame");
  const box = await frame.boundingBox();
  expect(box).not.toBeNull();
  expect((box?.height ?? 0) / (box?.width ?? 1)).toBeGreaterThan(1.7);
  await page.screenshot({ path: testInfo.outputPath("preview.png") });
});

test("key pages have no automatically detectable accessibility violations", async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === "mobile";
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "巷口牛肉面 · 午市套餐" })).toBeVisible();

  let result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations).toEqual([]);

  await openStep(page, "预览", mobile);
  result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations).toEqual([]);
});
