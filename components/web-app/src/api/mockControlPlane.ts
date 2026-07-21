import type {
  Asset,
  Candidate,
  ControlPlaneApi,
  ExportRecord,
  Project,
  ProjectInput,
  StoryboardScene,
  WorkspaceData
} from "./types";
import { ControlPlaneApiError } from "./types";

const pause = (duration = 180, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(resolve, duration);
    signal?.addEventListener("abort", () => {
      window.clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });

const clone = <T,>(value: T): T => structuredClone(value);

const initialScenes: StoryboardScene[] = [
  { id: "scene-hook", purpose: "视觉钩子", duration: "0-3 秒", visual: "热气升腾的招牌牛肉面近景，筷子夹起面条", narration: "这一碗，等的就是现在。" },
  { id: "scene-proof", purpose: "卖点证明", duration: "3-9 秒", visual: "后厨现切牛肉、浇汤与满碗配料的连续特写", narration: "每日现切牛肉，慢熬汤底，料足才够香。" },
  { id: "scene-use", purpose: "使用场景", duration: "9-14 秒", visual: "午休顾客到店落座，和同事轻松用餐", narration: "工作日午餐，也能吃得踏实又满足。" },
  { id: "scene-cta", purpose: "行动号召", duration: "14-18 秒", visual: "门店外景与套餐信息清晰同屏", narration: "到店出示视频，双人套餐立减 12 元。" }
];

const candidates: Candidate[] = [
  { id: "candidate-steady", name: "稳妥介绍", summary: "信息完整、镜头舒展，适合门店主页长期展示。", duration: "18 秒", mood: "自然温暖" },
  { id: "candidate-brisk", name: "节奏明快", summary: "前三秒快速抓眼，转场更紧凑，适合信息流。", duration: "15 秒", mood: "轻快有力" },
  { id: "candidate-selling", name: "卖点突出", summary: "强化现切牛肉与优惠信息，适合活动引流。", duration: "16 秒", mood: "直接清晰" }
];

const readyWorkspace = (): WorkspaceData => ({
  project: {
    id: "project-demo",
    name: "巷口牛肉面 · 午市套餐",
    description: "工作日双人套餐立减 12 元",
    version: 1,
    brief: { industry: { value: "餐饮" }, creativePurpose: { value: "到店引流" }, targetAudience: "周边写字楼 22-35 岁上班族", primaryMessage: "工作日双人套餐立减 12 元" },
    currentRevision: { revisionId: "revision-demo", revisionVersion: 1, fencingToken: 1 },
    createdAt: "2026-07-18T02:20:00.000Z"
  },
  assets: [
    { id: "asset-1", name: "招牌牛肉面.jpg", kind: "image", sizeLabel: "3.8 MB", status: "ready" },
    { id: "asset-2", name: "后厨现切.mp4", kind: "video", sizeLabel: "18.2 MB", status: "ready" },
    { id: "asset-3", name: "门店外景.jpg", kind: "image", sizeLabel: "4.1 MB", status: "ready" }
  ],
  scenes: clone(initialScenes),
  candidates: clone(candidates),
  selectedCandidateId: "candidate-steady",
  render: {
    id: "task-render-demo",
    state: "succeeded",
    stages: [
      { id: "prepare", label: "整理素材", state: "complete" },
      { id: "compose", label: "合成画面", state: "complete" },
      { id: "caption", label: "生成字幕", state: "complete" },
      { id: "package", label: "准备预览", state: "complete" }
    ],
    detail: "预览已准备好",
    updatedAt: "2026-07-18T03:12:00.000Z"
  },
  preview: null,
  approval: {
    id: "approval-demo",
    revisionId: "revision-demo",
    renderTaskId: "task-render-demo",
    state: "approved",
    decidedAt: "2026-07-18T03:14:00.000Z"
  },
  exports: [
    { id: "export-1", name: "巷口牛肉面_午市套餐_竖版.mp4", profile: "竖版 1080 × 1920", state: "succeeded", createdAt: "2026-07-17T08:26:00.000Z", sizeLabel: "28.4 MB" },
    { id: "export-2", name: "巷口牛肉面_午市套餐_方形.mp4", profile: "方形 1080 × 1080", state: "failed", createdAt: "2026-07-16T09:05:00.000Z" }
  ],
  hasActiveTasks: false,
  generationTasks: []
});

export interface MockOptions {
  initialState?: "ready" | "empty" | "error" | "unauthorized";
  delay?: number;
}

export function createMockControlPlane(options: MockOptions = {}): ControlPlaneApi {
  const delay = options.delay ?? 180;
  const data = options.initialState === "empty"
    ? { ...readyWorkspace(), project: null, assets: [], scenes: [], selectedCandidateId: null, render: null, approval: null, exports: [] }
    : readyWorkspace();
  let loadAttempts = 0;

  return {
    async loadWorkspace(signal) {
      await pause(delay, signal);
      loadAttempts += 1;
      if (options.initialState === "unauthorized") throw new ControlPlaneApiError("当前账号无权访问此工作区", "unauthorized");
      if (options.initialState === "error" && loadAttempts === 1) throw new ControlPlaneApiError("工作台暂时未能加载", "request", true);
      return clone(data);
    },
    async refreshWorkspace(signal) {
      return this.loadWorkspace(signal);
    },
    async createProject(input: ProjectInput) {
      await pause(delay);
      const project: Project = { id: `project-${Date.now()}`, ...input, version: 1, currentRevision: { revisionId: "revision-demo", revisionVersion: 1, fencingToken: 1 }, createdAt: new Date().toISOString() };
      data.project = project;
      if (data.scenes.length === 0) data.scenes = clone(initialScenes);
      data.candidates = clone(candidates);
      data.hasActiveTasks = false;
      return clone(project);
    },
    async updateProject(input) {
      await pause(delay);
      if (!data.project) throw new ControlPlaneApiError("请先创建项目", "request");
      data.project = { ...data.project, ...input, version: (data.project.version ?? 0) + 1, currentRevision: { revisionId: `revision-${Date.now()}`, revisionVersion: (data.project.currentRevision?.revisionVersion ?? 0) + 1, fencingToken: (data.project.currentRevision?.fencingToken ?? 0) + 1 } };
      return clone(data.project);
    },
    async startDescriptionSuggestion() {
      await pause(delay);
      if (!data.project) throw new ControlPlaneApiError("请先创建项目", "request");
      const task = { id: `task-description-${Date.now()}`, operation: "description_suggestion" as const, state: "succeeded" as const, detail: "描述建议已准备好", updatedAt: new Date().toISOString(), suggestion: { baseDescription: data.project.description ?? "", suggestedDescription: `${data.project.description ?? data.project.brief?.primaryMessage ?? ""}，突出核心卖点与清晰行动号召。` } };
      data.generationTasks = [task, ...data.generationTasks];
      return clone(task);
    },
    async startStoryboardGeneration() {
      await pause(delay);
      const task = { id: `task-storyboard-${Date.now()}`, operation: "storyboard_generation" as const, state: "succeeded" as const, detail: "四段分镜与三个创作方向已准备好", updatedAt: new Date().toISOString() };
      data.generationTasks = [task, ...data.generationTasks];
      data.scenes = clone(initialScenes);
      data.candidates = clone(candidates);
      return clone(task);
    },
    async startCandidateGeneration(directionId) {
      await pause(delay);
      if (!data.candidates.some((candidate) => candidate.id === directionId)) throw new ControlPlaneApiError("请先选择一个分镜方向", "request");
      const storyboard = data.generationTasks.find((task) => task.operation === "storyboard_generation" && task.state === "succeeded");
      if (!storyboard) throw new ControlPlaneApiError("请先完成分镜生成", "request");
      const task = { id: `task-candidate-${Date.now()}`, operation: "candidate_generation" as const, state: "queued" as const, detail: "候选视频已加入生成队列", updatedAt: new Date().toISOString() };
      data.generationTasks = [task, ...data.generationTasks];
      data.hasActiveTasks = true;
      return clone(task);
    },
    async uploadAssets(files: File[]) {
      await pause(delay);
      const uploaded: Asset[] = files.map((file, index) => ({
        id: `asset-${Date.now()}-${index}`,
        name: file.name,
        kind: file.type.startsWith("video/") ? "video" : "image",
        sizeLabel: `${Math.max(0.1, file.size / 1024 / 1024).toFixed(1)} MB`,
        status: "ready"
      }));
      data.assets = [...data.assets, ...uploaded];
      return clone(uploaded);
    },
    async saveStoryboard(scenes) {
      await pause(delay);
      if (scenes.length === data.scenes.length && scenes.every((scene, index) => {
        const current = data.scenes[index];
        return current.id === scene.id && current.purpose === scene.purpose && current.duration === scene.duration && current.visual === scene.visual && current.narration === scene.narration;
      })) return clone(scenes);
      data.scenes = clone(scenes);
      data.render = null;
      data.preview = null;
      data.approval = null;
      data.exports = data.exports.map((record) => record.state === "succeeded" ? { ...record, state: "expired" } : record);
      return clone(data.scenes);
    },
    async selectCandidate(candidateId) {
      await pause(delay);
      if (!data.candidates.some((candidate) => candidate.id === candidateId)) {
        throw new ControlPlaneApiError("候选方案不存在", "request");
      }
      if (data.selectedCandidateId === candidateId) return candidateId;
      data.selectedCandidateId = candidateId;
      data.render = null;
      data.preview = null;
      data.approval = null;
      data.exports = data.exports.map((record) => record.state === "succeeded" ? { ...record, state: "expired" } : record);
      return candidateId;
    },
    async startRender(candidateId) {
      await pause(delay);
      if (candidateId !== data.selectedCandidateId) throw new ControlPlaneApiError("请先确认候选方案", "request");
      data.render = {
        id: `task-${Date.now()}`,
        state: "in_progress",
        stages: [
          { id: "prepare", label: "整理素材", state: "complete" },
          { id: "compose", label: "合成画面", state: "active" },
          { id: "caption", label: "生成字幕", state: "pending" },
          { id: "package", label: "准备预览", state: "pending" }
        ],
        detail: "正在合成画面，可稍后返回查看",
        updatedAt: new Date().toISOString()
      };
      data.hasActiveTasks = true;
      data.approval = null;
      return clone(data.render);
    },
    async retryRender() {
      await pause(delay);
      if (!data.render || data.render.state !== "failed") throw new ControlPlaneApiError("当前任务无需重试", "request");
      data.render = { ...data.render, state: "queued", detail: "已重新加入队列", updatedAt: new Date().toISOString() };
      data.hasActiveTasks = true;
      data.approval = null;
      return clone(data.render);
    },
    async recordApproval(decision) {
      await pause(delay);
      if (data.render?.state !== "succeeded") throw new ControlPlaneApiError("预览完成后才能提交审核", "request");
      if (data.approval) throw new ControlPlaneApiError("当前预览已存在审核决定", "request");
      data.approval = {
        id: `approval-${Date.now()}`,
        revisionId: "revision-demo",
        renderTaskId: data.render.id,
        state: decision,
        decidedAt: new Date().toISOString()
      };
      return clone(data.approval);
    },
    async createExport() {
      await pause(delay);
      if (data.render?.state !== "succeeded") throw new ControlPlaneApiError("预览完成后才能导出", "request");
      if (data.approval?.state !== "approved" || data.approval.renderTaskId !== data.render.id) {
        throw new ControlPlaneApiError("当前 revision 与预览尚未获得服务端批准", "request");
      }
      const record: ExportRecord = {
        id: `export-${Date.now()}`,
        name: `${data.project?.name ?? "商家视频"}_竖版.mp4`,
        profile: "竖版 1080 × 1920",
        state: "queued",
        createdAt: new Date().toISOString()
      };
      data.exports = [record, ...data.exports];
      data.hasActiveTasks = true;
      return clone(record);
    },
    async downloadExport(exportId) {
      await pause(delay);
      const record = data.exports.find((item) => item.id === exportId);
      if (!record || record.state !== "succeeded") throw new ControlPlaneApiError("文件尚未可下载", "request");
    }
  };
}
