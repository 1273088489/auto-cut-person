import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { resolve } from "node:path";

const controlPlaneOrigin = "https://control-plane.invalid";
const mediaOrigin = "https://media.invalid";
const createdAt = "2026-07-18T02:20:00.000Z";

const scenes = [
  { id: "scene-hook", purpose: "视觉钩子", duration: "0-3 秒", visual: "热气升腾的招牌牛肉面近景", narration: "这一碗，等的就是现在。" },
  { id: "scene-proof", purpose: "卖点证明", duration: "3-9 秒", visual: "后厨现切牛肉与浇汤特写", narration: "每日现切牛肉，慢熬汤底。" },
  { id: "scene-use", purpose: "使用场景", duration: "9-14 秒", visual: "午休顾客到店用餐", narration: "工作日午餐，也能吃得满足。" },
  { id: "scene-cta", purpose: "行动号召", duration: "14-18 秒", visual: "门店与套餐信息同屏", narration: "到店出示视频，套餐立减。" }
];

const candidates = [
  { id: "candidate-steady", name: "稳妥介绍", summary: "信息完整、镜头舒展。", duration: "18 秒", mood: "自然温暖" },
  { id: "candidate-brisk", name: "节奏明快", summary: "前三秒快速抓眼。", duration: "15 秒", mood: "轻快有力" },
  { id: "candidate-selling", name: "卖点突出", summary: "强化产品与优惠信息。", duration: "16 秒", mood: "直接清晰" }
];

const project = {
  id: "project-synthetic",
  name: "巷口牛肉面 · 午市套餐",
  description: "工作日双人套餐立减 12 元",
  version: 3,
  created_at: createdAt
};
const createdProject = {
  ...project,
  brief: { industry: { value: "零售" }, creative_purpose: { value: "新品推广" }, target_audience: "附近居民", primary_message: "新品到店优惠" },
  current_revision: { revision_id: "revision-3", revision_version: 3, fencing_token: 4 }
};

const previewAsset = {
  id: "asset-preview",
  project_id: project.id,
  kind: "video",
  status: "ready",
  content_type: "video/mp4",
  byte_size: 244_000,
  created_at: createdAt,
  media: {
    preview_url: `${mediaOrigin}/synthetic-preview.mp4`,
    expires_at: "2030-01-01T00:00:00.000Z",
    content_type: "video/mp4",
    dimensions: { width: 360, height: 640 },
    duration_ms: 4_000,
    captions: [{
      url: `${mediaOrigin}/synthetic-captions.vtt`,
      expires_at: "2030-01-01T00:00:00.000Z",
      language: "zh-CN",
      kind: "captions",
      label: "简体中文"
    }]
  }
};

const renderTask = {
  id: "task-render",
  project_id: project.id,
  revision_id: "revision-3",
  type: "render",
  state: "succeeded",
  stages: [
    { id: "prepare", label: "整理素材", state: "complete" },
    { id: "compose", label: "合成画面", state: "complete" },
    { id: "caption", label: "生成字幕", state: "complete" },
    { id: "package", label: "准备预览", state: "complete" }
  ],
  progress: { percent: 100, message: "预览已准备好" },
  preview_asset_id: previewAsset.id,
  updated_at: "2026-07-18T03:12:00.000Z"
};

const steps = [
  ["素材", "汇集能证明卖点的画面"],
  ["脚本与分镜", "逐镜确认叙事与口播"],
  ["候选", "选择最符合这次目标的表达"],
  ["渲染", "把已确认方案制成预览"],
  ["预览", "检查成片内容"],
  ["导出记录", "获取并管理成片"]
] as const;

async function installSyntheticRuntime(page: Page, options: { empty?: boolean } = {}) {
  let hasProject = !options.empty;
  let candidateTask: Record<string, unknown> | null = null;
  let storyboardGenerated = false;
  await page.addInitScript(({ empty }) => {
    Object.assign(window, {
      __AUTO_CUT_CONFIG__: {
        controlPlaneBaseUrl: "https://control-plane.invalid",
        workspaceId: "workspace-synthetic",
        ...(empty ? {} : { projectId: "project-synthetic" })
      },
      __AUTO_CUT_SESSION__: { getAccessToken: () => "synthetic-browser-token" }
    });
  }, { empty: Boolean(options.empty) });

  await page.route(`${controlPlaneOrigin}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") {
      await route.fulfill({
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key",
          "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, OPTIONS"
        }
      });
      return;
    }

    const path = new URL(request.url()).pathname;
    let body: unknown;
    if (path.endsWith("/projects") && request.method() === "GET") body = { items: hasProject ? [options.empty ? createdProject : project] : [] };
    else if (path.endsWith("/projects") && request.method() === "POST") { hasProject = true; body = createdProject; }
    else if (path.endsWith(`/projects/${project.id}`) && ["PUT", "PATCH"].includes(request.method())) body = createdProject;
    else if (path.endsWith("/generation-capabilities")) body = { items: [{ provider: "synthetic-text", capabilities: [{ kind: "llm", models: ["synthetic-model"], operations: ["submit"] }] }, { provider: "synthetic-video", capabilities: [{ kind: "video", models: ["synthetic-video-model"], operations: ["submit"] }] }] };
    else if (path.endsWith("/storyboard-generations") && request.method() === "POST") { storyboardGenerated = true; body = { id: "task-storyboard", project_id: project.id, revision_id: "revision-3", type: "generation", operation: "storyboard_generation", state: "queued", updated_at: createdAt }; }
    else if (path.endsWith("/candidate-generations") && request.method() === "POST") { candidateTask = { id: "task-candidate", project_id: project.id, revision_id: "revision-3", type: "generation", operation: "candidate_generation", state: "queued", updated_at: createdAt }; body = candidateTask; }
    else if (path.endsWith("/assets")) body = { items: [previewAsset] };
    else if (path.endsWith("/tasks")) body = { items: [renderTask, ...(storyboardGenerated ? [{ id: "task-storyboard", project_id: project.id, revision_id: "revision-3", type: "generation", operation: "storyboard_generation", state: "succeeded", updated_at: createdAt }] : []), ...(candidateTask ? [candidateTask] : [])] };
    else if (path.endsWith("/approvals")) body = { items: [{ id: "approval-ready", revision_id: "revision-3", render_task_id: renderTask.id, state: "approved" }] };
    else if (path.endsWith("/exports")) body = { items: [{ id: "export-ready", revision_id: "revision-3", render_task_id: renderTask.id, approval_id: "approval-ready", state: "succeeded", profile: "竖版 360 × 640", name: "巷口牛肉面_午市套餐_竖版.mp4", created_at: "2026-07-18T03:15:00.000Z" }] };
    else if (path.endsWith("/revisions")) body = { items: [{ id: "revision-3", project_id: project.id, version: 3, projection: { scenes, candidates, selected_candidate_id: "candidate-steady", render_task_id: renderTask.id } }] };
    else throw new Error(`Unhandled synthetic Control Plane request: ${request.method()} ${path}`);

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify(body)
    });
  });

  await page.route(`${mediaOrigin}/**`, async (route) => {
    const file = route.request().url().endsWith(".vtt")
      ? "synthetic-captions.vtt"
      : "synthetic-preview.mp4";
    await route.fulfill({
      path: resolve(process.cwd(), "public", "fixtures", file),
      contentType: file.endsWith(".vtt") ? "text/vtt" : "video/mp4",
      headers: { "Access-Control-Allow-Origin": "*" }
    });
  });
}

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

test.beforeEach(async ({ page }) => {
  await installSyntheticRuntime(page);
});

test("merchant workflow is responsive, keyboard operable, and plays real media", async ({ page }, testInfo: TestInfo) => {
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

  const video = page.getByLabel("成片预览");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(1);
  const metadata = await video.evaluate((element: HTMLVideoElement) => ({ width: element.videoWidth, height: element.videoHeight, tracks: element.textTracks.length }));
  expect(metadata.width).toBeGreaterThan(0);
  expect(metadata.height).toBeGreaterThan(0);
  expect(metadata.tracks).toBe(1);
  await video.evaluate(async (element: HTMLVideoElement) => {
    element.muted = true;
    await element.play();
  });
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0);
  await page.screenshot({ path: testInfo.outputPath("preview.png") });
});

test("key pages have no automatically detectable accessibility violations", async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === "mobile";
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "巷口牛肉面 · 午市套餐" })).toBeVisible();

  let result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations).toEqual([]);

  await openStep(page, "预览", mobile);
  await expect(page.getByLabel("成片预览")).toBeVisible();
  result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations).toEqual([]);
});

test("merchant can create a classified project and reach candidate selection", async ({ page }, testInfo) => {
  await installSyntheticRuntime(page, { empty: true });
  await page.goto("/");
  await page.getByLabel("项目名称").fill("夏日新品");
  await page.getByLabel("行业分类").selectOption("零售");
  await page.getByLabel("创作目的").selectOption("新品推广");
  await page.getByLabel("主要顾客").fill("附近居民");
  await page.getByLabel("项目描述").fill("夏日新品到店推广");
  await page.getByLabel("本次主推信息").fill("新品到店优惠");
  await page.getByRole("button", { name: "创建项目" }).click();
  await expect(page.getByRole("heading", { name: "汇集能证明卖点的画面" })).toBeVisible();
  await openStep(page, "脚本与分镜", testInfo.project.name === "mobile");
  await page.getByRole("button", { name: "生成脚本与分镜" }).click();
  await openStep(page, "候选", testInfo.project.name === "mobile");
  const candidate = page.getByRole("radio", { name: /节奏明快/ });
  await candidate.check();
  await expect(candidate).toBeChecked();
  await page.getByRole("button", { name: "生成候选视频" }).click();
  await expect(page.getByRole("button", { name: "候选视频排队中" })).toBeDisabled();
  await expectNoHorizontalOverflow(page);
});
