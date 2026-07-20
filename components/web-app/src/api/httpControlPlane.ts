import type {
  ApprovalRecord,
  Asset,
  Candidate,
  ControlPlaneApi,
  ExportRecord,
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
  state: TaskState;
  stages?: Array<{ id: string; label: string; state: "complete" | "active" | "pending" | "failed"; percent?: number }>;
  progress?: { message?: string; percent?: number };
  error?: { message?: string };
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
  const state: { project?: Project; revision?: HttpRevision; approval?: ApprovalRecord; scenes: StoryboardScene[]; candidates: Candidate[]; selected: string | null; renderTaskId?: string } = {
    scenes: [], candidates: [], selected: null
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
      if (response.status === 401) throw new ControlPlaneApiError(payload.error?.message ?? "当前账号无权访问此工作区", "unauthorized");
      throw new ControlPlaneApiError(payload.error?.message ?? "请求未完成，请重试", "request", Boolean(payload.error?.retryable) || response.status >= 500);
    }
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  }

  const path = (suffix: string) => `/v1/workspaces/${workspaceId}${suffix}`;

  async function loadWorkspace(signal?: AbortSignal): Promise<WorkspaceData> {
    const [projects, assetsResponse, tasks, approvals, exports] = await Promise.all([
      request<{ items: Array<{ id: string; name: string; description?: string; version: number; created_at: string }> }>(path("/projects"), { signal }),
      request<{ items: HttpAsset[] }>(path("/assets"), { signal }),
      request<{ items: HttpTask[] }>(path("/tasks"), { signal }),
      request<{ items: HttpApproval[] }>(path("/approvals"), { signal }),
      request<{ items: HttpExport[] }>(path("/exports"), { signal })
    ]);
    const projectDto = options.projectId
      ? projects.items.find((project) => project.id === options.projectId)
      : [...projects.items].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    if (options.projectId && !projectDto) throw new ControlPlaneApiError("指定的项目不存在或不可访问", "request");
    const project = projectDto ? {
      id: projectDto.id, name: projectDto.name, description: projectDto.description, version: projectDto.version, createdAt: projectDto.created_at,
      category: state.project?.id === projectDto.id ? state.project.category : undefined,
      offer: state.project?.id === projectDto.id ? state.project.offer : undefined,
      audience: state.project?.id === projectDto.id ? state.project.audience : undefined
    } : null;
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
    const projectExports = exports.items.filter((record) => projectRevisionIds.has(record.revision_id));
    const mappedExports = projectExports.map(toExport);
    const hasActiveTasks = projectTasks.some((task) => !TERMINAL_TASKS.has(task.state)) || projectExports.some((record) => !TERMINAL_TASKS.has(record.state));
    return { project, assets, scenes: state.scenes, candidates: state.candidates, selectedCandidateId: state.selected, render, preview, approval, exports: mappedExports, hasActiveTasks };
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

  const api: ControlPlaneApi = {
    loadWorkspace,
    refreshWorkspace: loadWorkspace,
    async createProject(input) {
      const projectDto = await request<{ id: string; name: string; description?: string; version: number; created_at: string }>(path("/projects"), {
        method: "POST", body: JSON.stringify({ name: input.name, description: (input.description ?? input.offer) || undefined })
      }, true);
      const project = { id: projectDto.id, name: projectDto.name, description: projectDto.description, version: projectDto.version, createdAt: projectDto.created_at, category: input.category, offer: input.offer, audience: input.audience };
      state.project = project;
      return project;
    },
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
    async startGeneration() {
      const revision = state.revision ?? await createRevision();
      const task = await request<HttpTask>(path("/tasks"), { method: "POST", body: JSON.stringify({ type: "generation", project_id: state.project?.id, revision_id: revision.id, input: {} }) }, true);
      return taskToRender(task);
    },
    async startRender(candidateId) {
      if (state.selected !== candidateId) throw new ControlPlaneApiError("请先确认候选方案", "request");
      const revision = state.revision ?? await createRevision();
      const readySource = [...(await request<{ items: HttpAsset[] }>(path("/assets"))).items]
        .find((asset) => asset.project_id === state.project?.id && asset.status === "ready" && ["video", "image"].includes(asset.kind));
      if (!readySource) throw new ControlPlaneApiError("请先上传并确认可用素材", "request");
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
