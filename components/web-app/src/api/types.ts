export type LoadState = "loading" | "ready" | "empty" | "error" | "unauthorized";
export type TaskState = "queued" | "in_progress" | "succeeded" | "failed" | "cancelled" | "expired";

export interface Project {
  id: string;
  name: string;
  category: string;
  offer: string;
  audience: string;
  createdAt: string;
}

export interface Asset {
  id: string;
  name: string;
  kind: "image" | "video";
  sizeLabel: string;
  status: "ready" | "uploading" | "failed";
}

export interface StoryboardScene {
  id: string;
  purpose: "视觉钩子" | "卖点证明" | "使用场景" | "行动号召";
  duration: string;
  visual: string;
  narration: string;
}

export interface Candidate {
  id: string;
  name: "稳妥介绍" | "节奏明快" | "卖点突出";
  summary: string;
  duration: string;
  mood: string;
}

export interface RenderStage {
  id: string;
  label: string;
  state: "complete" | "active" | "pending" | "failed";
}

export interface RenderJob {
  id: string;
  state: TaskState;
  stages: RenderStage[];
  detail: string;
  updatedAt: string;
}

export interface ExportRecord {
  id: string;
  name: string;
  profile: string;
  state: TaskState;
  createdAt: string;
  sizeLabel?: string;
}

export interface WorkspaceData {
  project: Project | null;
  assets: Asset[];
  scenes: StoryboardScene[];
  candidates: Candidate[];
  selectedCandidateId: string | null;
  render: RenderJob | null;
  exports: ExportRecord[];
}

export interface ProjectInput {
  name: string;
  category: string;
  offer: string;
  audience: string;
}

export interface ControlPlaneApi {
  loadWorkspace(signal?: AbortSignal): Promise<WorkspaceData>;
  createProject(input: ProjectInput): Promise<Project>;
  uploadAssets(files: File[]): Promise<Asset[]>;
  saveStoryboard(scenes: StoryboardScene[]): Promise<StoryboardScene[]>;
  selectCandidate(candidateId: string): Promise<string>;
  startRender(candidateId: string): Promise<RenderJob>;
  retryRender(): Promise<RenderJob>;
  createExport(): Promise<ExportRecord>;
  downloadExport(exportId: string): Promise<void>;
}

export class ControlPlaneApiError extends Error {
  constructor(
    message: string,
    public readonly kind: "unauthorized" | "request",
    public readonly retryable = false
  ) {
    super(message);
    this.name = "ControlPlaneApiError";
  }
}
