import type {
  ApprovalRecord,
  Asset,
  Candidate,
  ControlPlaneApi,
  ExportRecord,
  GenerationTask,
  ProjectBrief,
  PreviewMedia,
  Project,
  RenderJob,
  StoryboardScene,
  TaskState,
  WorkspaceData
} from "./types";
import { ControlPlaneApiError } from "./types";

type FetchLike = typeof fetch;

export interface HttpControlPlaneOptions {
  baseUrl: string;
  workspaceId: string;
  projectId?: string;
  getAccessToken: () => string | Promise<string>;
  fetchImpl?: FetchLike;
  openDownload?: (url: string) => void;
  idFactory?: () => string;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

interface HttpAsset {
  id: string;
  project_id: string;
  kind: string;
  status?: string;
  content_type?: string;
  byte_size?: number;
  metadata?: Record<string, unknown>;
  media?: {
    preview_url: string;
    expires_at: string;
    content_type: string;
    dimensions: { width: number; height: number };
    duration_ms: number;
    captions: Array<{ url: string; expires_at: string; language: string; kind: string; label: string }>;
  };
  upload?: { upload_url: string; method: "PUT" | "POST"; headers: Record<string, string>; expires_at?: string };
  created_at: string;
}

interface HttpTask {
  id: string;
  project_id?: string;
  revision_id?: string;
  type: "generation" | "render" | "export";
  operation?: GenerationTask["operation"];
  revision_version?: number;
  fencing_token?: number;
  state: TaskState;
  stages?: Array<{ id: string; label: string; state: "complete" | "active" | "pending" | "failed"; percent?: number }>;
  progress?: { message?: string; percent?: number };
  error?: { message?: string };
  effect?: { kind?: string; suggestion?: { base_description: string; suggested_description: string } };
  preview_asset_id?: string;
  updated_at: string;
}

interface HttpRevision {
  id: string;
  project_id: string;
  version: number;
  projection?: {
    scenes?: StoryboardScene[];
    candidates?: Candidate[];
    selected_candidate_id?: string | null;
    render_task_id?: string | null;
  };
}

interface HttpProject {
  id: string; name: string; description?: string; version: number; created_at: string;
  brief?: { industry: { value: string; custom_label?: string }; creative_purpose: { value: string; custom_label?: string }; target_audience: string; primary_message: string };
  current_revision?: { revision_id: string; revision_version: number; fencing_token: number };
}
interface HttpCapability { provider: string; capabilities: Array<{ kind: "llm" | "video"; models: string[]; operations: string[] }>; }

interface HttpExport {
  id: string;
  revision_id: string;
  render_task_id: string;
  approval_id: string;
  state: TaskState;
  profile?: string;
  name?: string;
  download_url?: string;
  error?: { message?: string };
  created_at: string;
}

interface HttpApproval {
  id: string;
  revision_id: string;
  render_task_id: string;
  state: ApprovalRecord["state"];
  created_at?: string;
}

const TERMINAL_TASKS = new Set<TaskState>(["succeeded", "failed", "cancelled", "expired"]);

const normalizeBase = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed) throw new TypeError("baseUrl is required");
  const sameOrigin = trimmed.startsWith("/") && !trimmed.startsWith("//");
  const parsed = sameOrigin ? new URL(trimmed, "http://same-origin.invalid") : new URL(trimmed);
  if (!sameOrigin && !["http:", "https:"].includes(parsed.protocol)) throw new TypeError("baseUrl must use HTTP or HTTPS");
  if (parsed.username || parsed.password || /[?#]/.test(trimmed)) throw new TypeError("baseUrl must not contain credentials or query data");
  return trimmed.replace(/\/$/, "");
};

const requireHttpsUrl = (value: string, field: string) => {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") throw new Error("invalid protocol");
    return parsed.toString();
  } catch {
    throw new ControlPlaneApiError(`${field} 不是有效的签名地址`, "request");
  }
};

const idempotency = (factory: () => string) => {
  const value = factory();
  if (value.length < 8) throw new TypeError("idFactory must return an idempotency key of at least 8 characters");
  return value;
};

const scenesEqual = (left: StoryboardScene[], right: StoryboardScene[]) =>
  left.length === right.length && left.every((scene, index) => {
    const other = right[index];
    return scene.id === other.id && scene.purpose === other.purpose && scene.duration === other.duration && scene.visual === other.visual && scene.narration === other.narration;
  });

const toPreview = (media: HttpAsset["media"]): PreviewMedia | undefined => media && ({
  previewUrl: requireHttpsUrl(media.preview_url, "preview_url"),
  expiresAt: media.expires_at,
  contentType: media.content_type,
  dimensions: media.dimensions,
  durationMs: media.duration_ms,
  captions: media.captions.map((caption) => ({ ...caption, url: requireHttpsUrl(caption.url, "caption.url"), expiresAt: caption.expires_at }))
});

const toAsset = (value: HttpAsset, names: Map<string, string>): Asset => ({
  id: value.id,
  name: names.get(value.id) ?? `素材 ${value.id}`,
  kind: value.kind === "video" ? "video" : "image",
  sizeLabel: typeof value.byte_size === "number" ? `${Math.max(0.1, value.byte_size / 1024 / 1024).toFixed(1)} MB` : "大小待确认",
  status: value.status === "ready" ? "ready" : value.status === "failed" || value.status === "aborted" ? "failed" : "uploading",
  preview: toPreview(value.media)
});

const toRender = (task: HttpTask | undefined, assets: Map<string, Asset>): RenderJob | null => {
  if (!task) return null;
  const preview = task.preview_asset_id ? assets.get(task.preview_asset_id)?.preview : undefined;
  return {
    id: task.id,
    state: task.state,
    stages: (task.stages ?? []).map((stage) => ({ id: stage.id, label: stage.label, state: stage.state })),
    detail: task.error?.message ?? task.progress?.message ?? (task.state === "succeeded" ? "预览已准备好" : "正在处理"),
    updatedAt: task.updated_at,
    ...(preview ? { preview } : {})
  };
};

const toBrief = (brief: HttpProject["brief"]): ProjectBrief | undefined => brief && ({
  industry: { value: brief.industry.value, customLabel: brief.industry.custom_label },
  creativePurpose: { value: brief.creative_purpose.value, customLabel: brief.creative_purpose.custom_label },
  targetAudience: brief.target_audience, primaryMessage: brief.primary_message
});
const toProject = (project: HttpProject) => ({ id: project.id, name: project.name, description: project.description, version: project.version, createdAt: project.created_at, brief: toBrief(project.brief), currentRevision: project.current_revision ? { revisionId: project.current_revision.revision_id, revisionVersion: project.current_revision.revision_version, fencingToken: project.current_revision.fencing_token } : undefined });
const toGenerationTask = (task: HttpTask): GenerationTask => ({
  id: task.id, operation: task.operation!, state: task.state, detail: task.error?.message ?? task.progress?.message ?? (task.state === "succeeded" ? "生成已完成" : "正在生成"), updatedAt: task.updated_at,
  ...(task.effect?.kind === "description_suggestion" && task.effect.suggestion ? { suggestion: { baseDescription: task.effect.suggestion.base_description, suggestedDescription: task.effect.suggestion.suggested_description } } : {})
});

const toExport = (value: HttpExport): ExportRecord => ({
  id: value.id,
  revisionId: value.revision_id,
  renderTaskId: value.render_task_id,
  approvalId: value.approval_id,
  name: value.name ?? `导出 ${value.id}`,
  profile: value.profile ?? "默认规格",
  state: value.state,
  createdAt: value.created_at,
  ...(value.error?.message ? { errorMessage: value.error.message } : {})
});

const toApproval = (value: HttpApproval): ApprovalRecord => ({
  id: value.id,
  revisionId: value.revision_id,
  renderTaskId: value.render_task_id,
  state: value.state,
  ...(value.created_at ? { decidedAt: value.created_at } : {})
});

export function createHttpControlPlane(options: HttpControlPlaneOptions): ControlPlaneApi {
  const baseUrl = normalizeBase(options.baseUrl);
  const workspaceId = encodeURIComponent(options.workspaceId);
  const fetchImpl = options.fetchImpl ?? fetch;
  const makeId = options.idFactory ?? (() => globalThis.crypto?.randomUUID?.() ?? `web-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const openDownload = options.openDownload ?? ((url: string) => window.location.assign(url));
  const assetNames = new Map<string, string>();
  const state: { project?: Project; revision?: HttpRevision; approval?: ApprovalRecord; scenes: StoryboardScene[]; candidates: Candidate[]; selected: string | null; renderTaskId?: string; generationTasks: GenerationTask[] } = {
    scenes: [], candidates: [], selected: null, generationTasks: []
  };

  async function request<T>(path: string, init: RequestInit = {}, withIdempotency = false): Promise<T> {
    const token = await options.getAccessToken();
    if (!token) throw new ControlPlaneApiError("当前登录状态已失效", "unauthorized");
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (withIdempotency) headers.set("Idempotency-Key", idempotency(makeId));
    let response: Response;
    try { response = await fetchImpl(`${baseUrl}${path}`, { ...init, headers }); }
    catch (error) { throw new ControlPlaneApiError(error instanceof Error ? error.message : "网络连接失败", "request", true); }
    if (!response.ok) {
      let payload: { error?: { message?: string; retryable?: boolean } } = {};
      try { payload = await response.json() as typeof payload; } catch { /* non-JSON error */ }
      if (response.status === 401) throw new ControlPlaneApiError(payload.error?.message ?? "当前账号无权访问此工作区", "unauthorized", false, response.status);
      throw new ControlPlaneApiError(payload.error?.message ?? "请求未完成，请重试", "request", Boolean(payload.error?.retryable) || response.status >= 500, response.status);
    }
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  }

  const path = (suffix: string) => `/v1/workspaces/${workspaceId}${suffix}`;

  async function loadWorkspace(signal?: AbortSignal): Promise<WorkspaceData> {
    const [projects, assetsResponse, tasks, approvals, exports] = await Promise.all([
      request<{ items: HttpProject[] }>(path("/projects"), { signal }),
      request<{ items: HttpAsset[] }>(path("/assets"), { signal }),
      request<{ items: HttpTask[] }>(path("/tasks"), { signal }),
      request<{ items: HttpApproval[] }>(path("/approvals"), { signal }),
      request<{ items: HttpExport[] }>(path("/exports"), { signal })
    ]);
    const projectDto = options.projectId
      ? projects.items.find((project) => project.id === options.projectId)
      : [...projects.items].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    if (options.projectId && !projectDto) throw new ControlPlaneApiError("指定的项目不存在或不可访问", "request");
    const project = projectDto ? toProject(projectDto) : null;
    const assets = assetsResponse.items.map((asset) => toAsset(asset, assetNames));
    const assetMap = new Map(assets.map((asset) => [asset.id, asset]));
    let projectRevisions: HttpRevision[] = [];
    let revision: HttpRevision | undefined;
    if (projectDto) {
      const revisions = await request<{ items: HttpRevision[] }>(path(`/projects/${encodeURIComponent(projectDto.id)}/revisions`), { signal });
      projectRevisions = revisions.items;
      revision = [...projectRevisions].sort((a, b) => b.version - a.version)[0];
    }
    const projectRevisionIds = new Set(projectRevisions.map((item) => item.id));
    const projectTasks = tasks.items.filter((task) =>
      (projectDto && task.project_id === projectDto.id) || (task.revision_id ? projectRevisionIds.has(task.revision_id) : false));
    const projection = revision?.projection;
    const generationTasks = projectTasks.filter((task) => task.type === "generation" && task.operation).map(toGenerationTask).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const currentRenderTasks = revision
      ? projectTasks.filter((task) => task.type === "render" && task.revision_id === revision.id)
      : [];
    const renderTask = [...currentRenderTasks].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
    const render = toRender(renderTask, assetMap);
    const preview = renderTask?.preview_asset_id ? assetMap.get(renderTask.preview_asset_id)?.preview ?? null : null;
    const approvalDto = revision && renderTask
      ? approvals.items.find((item) => item.revision_id === revision.id && item.render_task_id === renderTask.id)
      : undefined;
    const approval = approvalDto ? toApproval(approvalDto) : null;
    state.project = project ?? undefined;
    state.revision = revision;
    state.scenes = projection?.scenes ?? [];
    state.candidates = projection?.candidates ?? [];
    state.selected = projection?.selected_candidate_id ?? null;
    state.renderTaskId = renderTask?.id;
    state.approval = approval ?? undefined;
    state.generationTasks = generationTasks;
    const projectExports = exports.items.filter((record) => projectRevisionIds.has(record.revision_id));
    const mappedExports = projectExports.map(toExport);
    const hasActiveTasks = projectTasks.some((task) => !TERMINAL_TASKS.has(task.state)) || projectExports.some((record) => !TERMINAL_TASKS.has(record.state));
    return { project, assets, scenes: state.scenes, candidates: state.candidates, selectedCandidateId: state.selected, render, preview, approval, exports: mappedExports, hasActiveTasks, generationTasks };
  }

  async function createRevision(): Promise<HttpRevision> {
    if (!state.project) throw new ControlPlaneApiError("请先创建项目", "request");
    const body = { projection: { scenes: state.scenes, candidates: state.candidates, selected_candidate_id: state.selected, render_task_id: state.renderTaskId ?? null } };
    const revision = await request<HttpRevision>(path(`/projects/${encodeURIComponent(state.project.id)}/revisions`), {
      method: "POST", body: JSON.stringify(body), headers: state.project ? { "If-Match": `"${state.project.version ?? 1}"` } : undefined
    }, true);
    state.revision = revision;
    // The Control Plane increments the project version after allocating the revision version.
    state.project = { ...state.project, version: revision.version + 1 };
    state.renderTaskId = revision.projection?.render_task_id ?? undefined;
    state.approval = undefined;
    return revision;
  }

  async function taskToRender(task: HttpTask): Promise<RenderJob> {
    if (task.type === "render") {
      state.renderTaskId = task.id;
      state.approval = undefined;
    }
    return toRender(task, new Map()) ?? { id: task.id, state: task.state, stages: [], detail: "正在处理", updatedAt: task.updated_at };
  }

  async function startGeneration(suffix: "description-suggestions" | "storyboard-generations"): Promise<GenerationTask> {
    if (!state.project?.currentRevision) throw new ControlPlaneApiError("请先保存完整项目资料", "request");
    const capabilities = await request<{ items: HttpCapability[] }>(path("/generation-capabilities"));
    const capability = capabilities.items.flatMap((entry) => entry.capabilities.map((item) => ({ provider: entry.provider, ...item })))
      .find((item) => item.kind === "llm" && item.operations.includes("submit") && item.models.length > 0);
    if (!capability) throw new ControlPlaneApiError("当前工作区没有可用的文本生成能力", "request");
    const fence = state.project.currentRevision;
    const task = await request<HttpTask>(path(`/projects/${encodeURIComponent(state.project.id)}/${suffix}`), {
      method: "POST", body: JSON.stringify({ revision_id: fence.revisionId, revision_version: fence.revisionVersion, fencing_token: fence.fencingToken, provider: { provider: capability.provider, model: capability.models[0] } })
    }, true);
    const mapped = toGenerationTask(task);
    state.generationTasks = [mapped, ...state.generationTasks.filter((item) => item.id !== mapped.id)];
    return mapped;
  }

  async function startCandidateGeneration(directionId: string): Promise<GenerationTask> {
    if (!state.project?.currentRevision) throw new ControlPlaneApiError("请先保存完整项目资料", "request");
    const directionIndex = state.candidates.findIndex((candidate) => candidate.id === directionId);
    if (directionIndex < 0 || directionIndex > 2) throw new ControlPlaneApiError("请先选择一个分镜方向", "request");
    const storyboardTask = state.generationTasks.find((task) => task.operation === "storyboard_generation" && task.state === "succeeded");
    if (!storyboardTask) throw new ControlPlaneApiError("请先完成分镜生成", "request");
    const capabilities = await request<{ items: HttpCapability[] }>(path("/generation-capabilities"));
    const capability = capabilities.items.flatMap((entry) => entry.capabilities.map((item) => ({ provider: entry.provider, ...item })))
      .find((item) => item.kind === "video" && item.operations.includes("submit") && item.models.length > 0);
    if (!capability) throw new ControlPlaneApiError("当前工作区没有可用的视频生成能力", "request");
    const fence = state.project.currentRevision;
    const task = await request<HttpTask>(path(`/projects/${encodeURIComponent(state.project.id)}/candidate-generations`), {
      method: "POST",
      body: JSON.stringify({ revision_id: fence.revisionId, revision_version: fence.revisionVersion, fencing_token: fence.fencingToken,
        storyboard_task_id: storyboardTask.id, direction_index: directionIndex, provider: { provider: capability.provider, model: capability.models[0] } })
    }, true);
    const mapped = toGenerationTask(task);
    state.generationTasks = [mapped, ...state.generationTasks.filter((item) => item.id !== mapped.id)];
    return mapped;
  }

  const api: ControlPlaneApi = {
    loadWorkspace,
    refreshWorkspace: loadWorkspace,
    async createProject(input) {
      const projectDto = await request<HttpProject>(path("/projects"), {
        method: "POST", body: JSON.stringify({ name: input.name, description: input.description })
      }, true);
      // Creation only publishes name/description; persist the complete brief with the fenced project update.
      state.project = toProject(projectDto);
      const project = await api.updateProject({ description: input.description, brief: input.brief });
      return project;
    },
    async updateProject(input) {
      if (!state.project) throw new ControlPlaneApiError("请先创建项目", "request");
      const body = { description: input.description, brief: { industry: { value: input.brief.industry.value, ...(input.brief.industry.customLabel ? { custom_label: input.brief.industry.customLabel } : {}) }, creative_purpose: { value: input.brief.creativePurpose.value, ...(input.brief.creativePurpose.customLabel ? { custom_label: input.brief.creativePurpose.customLabel } : {}) }, target_audience: input.brief.targetAudience, primary_message: input.brief.primaryMessage } };
      const requestUpdate = (method: "PATCH" | "PUT") => request<HttpProject>(path(`/projects/${encodeURIComponent(state.project!.id)}`), { method, body: JSON.stringify(body), headers: { "If-Match": `"${state.project!.version}"` } }, true);
      let response: HttpProject;
      try {
        response = await requestUpdate("PATCH");
      } catch (error) {
        // NXT-015's runtime currently exposes PUT while the published v1 contract specifies PATCH.
        if (!(error instanceof ControlPlaneApiError) || ![404, 405].includes(error.status ?? 0)) throw error;
        response = await requestUpdate("PUT");
      }
      const project = toProject(response);
      state.project = project;
      state.revision = undefined;
      return project;
    },
    async startDescriptionSuggestion() { return startGeneration("description-suggestions"); },
    async startStoryboardGeneration() { return startGeneration("storyboard-generations"); },
    startCandidateGeneration,
    async uploadAssets(files) {
      if (!state.project) throw new ControlPlaneApiError("请先创建项目", "request");
      const uploaded: Asset[] = [];
      for (const file of files) {
        const kind = file.type.startsWith("video/") ? "video" : "image";
        const created = await request<HttpAsset>(path("/assets"), {
          method: "POST", body: JSON.stringify({ project_id: state.project.id, kind, upload_intent: { content_type: file.type || "application/octet-stream", byte_size: file.size } })
        }, true);
        assetNames.set(created.id, file.name);
        if (!created.upload) throw new ControlPlaneApiError("服务端未返回上传地址", "request");
        try {
          const uploadResponse = await fetchImpl(requireHttpsUrl(created.upload.upload_url, "upload_url"), { method: created.upload.method, headers: created.upload.headers, body: file });
          if (!uploadResponse.ok) throw new Error("signed upload failed");
          const completed = await request<HttpAsset>(path(`/assets/${encodeURIComponent(created.id)}/upload/complete`), {
            method: "POST", body: JSON.stringify({ etag: uploadResponse.headers.get("ETag") ?? undefined, content_type: file.type || undefined, byte_size: file.size })
          }, true);
          uploaded.push(toAsset(completed, assetNames));
        } catch (error) {
          try { await request(path(`/assets/${encodeURIComponent(created.id)}/upload/abort`), { method: "POST" }, true); } catch { /* best effort cleanup */ }
          throw new ControlPlaneApiError(error instanceof Error ? error.message : "素材上传失败，请重试", "request", true);
        }
      }
      return uploaded;
    },
    async saveStoryboard(scenes) {
      if (scenesEqual(state.scenes, scenes)) return scenes;
      state.scenes = scenes;
      await createRevision();
      return scenes;
    },
    async selectCandidate(candidateId) {
      if (!state.candidates.some((candidate) => candidate.id === candidateId)) throw new ControlPlaneApiError("候选方案不存在", "request");
      if (state.selected === candidateId) return candidateId;
      state.selected = candidateId; await createRevision(); return candidateId;
    },
    async startRender(candidateId) {
      if (state.selected !== candidateId) throw new ControlPlaneApiError("请先确认候选方案", "request");
      const revision = state.revision ?? await createRevision();
      const selectedSourceId = revision.projection?.selected_candidate_id;
      if (!selectedSourceId || selectedSourceId !== candidateId) throw new ControlPlaneApiError("请等待候选视频生成完成并确认", "request");
      const readySource = (await request<{ items: HttpAsset[] }>(path("/assets"))).items
        .find((asset) => asset.id === selectedSourceId && asset.project_id === state.project?.id && asset.kind === "video" && asset.status === "ready" && asset.content_type === "video/mp4" && (asset.byte_size ?? 0) > 0);
      if (!readySource) throw new ControlPlaneApiError("已选候选视频尚未就绪", "request");
      const task = await request<HttpTask>(path("/tasks"), { method: "POST", body: JSON.stringify({ type: "render", project_id: state.project?.id, revision_id: revision.id, input: { source_asset_id: readySource.id, profile: "vertical" } }) }, true);
      return taskToRender(task);
    },
    async retryRender() {
      if (!state.renderTaskId) throw new ControlPlaneApiError("当前任务无需重试", "request");
      const task = await request<HttpTask>(path(`/tasks/${encodeURIComponent(state.renderTaskId)}/retry`), { method: "POST" }, true);
      return taskToRender(task);
    },
    async recordApproval(decision) {
      const revision = state.revision;
      if (!revision || !state.renderTaskId) throw new ControlPlaneApiError("预览完成后才能提交审核", "request");
      const approval = await request<HttpApproval>(path("/approvals"), {
        method: "POST",
        body: JSON.stringify({ revision_id: revision.id, render_task_id: state.renderTaskId, decision })
      }, true);
      state.approval = toApproval(approval);
      return state.approval;
    },
    async createExport() {
      const revision = state.revision;
      if (!revision || !state.renderTaskId) throw new ControlPlaneApiError("预览完成后才能导出", "request");
      const approval = state.approval;
      if (!approval || approval.state !== "approved" || approval.revisionId !== revision.id || approval.renderTaskId !== state.renderTaskId) {
        throw new ControlPlaneApiError("当前 revision 与预览尚未获得服务端批准", "request");
      }
      const created = await request<HttpExport>(path("/exports"), { method: "POST", body: JSON.stringify({ revision_id: revision.id, render_task_id: state.renderTaskId, approval_id: approval.id, profile: "vertical" }) }, true);
      return toExport(created);
    },
    async downloadExport(exportId) {
      const record = await request<HttpExport>(path(`/exports/${encodeURIComponent(exportId)}/download`));
      if (!record.download_url) throw new ControlPlaneApiError("文件尚未可下载", "request", true);
      openDownload(requireHttpsUrl(record.download_url, "download_url"));
    }
  };
  return api;
}
