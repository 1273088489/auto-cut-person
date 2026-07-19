export type LoadState = "loading" | "ready" | "empty" | "error" | "unauthorized";
export type TaskState = "queued" | "in_progress" | "succeeded" | "failed" | "cancelled" | "expired";
export type ApprovalDecision = "approved" | "rejected";
export type ApprovalState = "approved" | "rejected" | "revoked";

export interface Project {
  id: string;
  name: string;
  description?: string;
  version?: number;
  /** UI-only details retained for the current browser session. */
  category?: string;
  offer?: string;
  audience?: string;
  createdAt: string;
}

export interface Asset {
  id: string;
  name: string;
  kind: "image" | "video";
  sizeLabel: string;
  status: "ready" | "uploading" | "failed";
  preview?: PreviewMedia;
}

export interface PreviewMedia {
  previewUrl: string;
  expiresAt: string;
  contentType: string;
  dimensions: { width: number; height: number };
  durationMs: number;
  captions: Array<{ url: string; expiresAt: string; language: string; kind: string; label: string }>;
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
  preview?: PreviewMedia;
}

export interface ExportRecord {
  id: string;
  revisionId?: string;
  renderTaskId?: string;
  approvalId?: string;
  name: string;
  profile: string;
  state: TaskState;
  createdAt: string;
  sizeLabel?: string;
  errorMessage?: string;
}

export interface ApprovalRecord {
  id: string;
  revisionId: string;
  renderTaskId: string;
  state: ApprovalState;
  decidedAt?: string;
}

export interface WorkspaceData {
  project: Project | null;
  assets: Asset[];
  scenes: StoryboardScene[];
  candidates: Candidate[];
  selectedCandidateId: string | null;
  render: RenderJob | null;
  preview: PreviewMedia | null;
  approval: ApprovalRecord | null;
  exports: ExportRecord[];
  hasActiveTasks: boolean;
}

export interface ProjectInput {
  name: string;
  description?: string;
  category: string;
  offer: string;
  audience: string;
}

export interface ControlPlaneApi {
  loadWorkspace(signal?: AbortSignal): Promise<WorkspaceData>;
  refreshWorkspace(signal?: AbortSignal): Promise<WorkspaceData>;
  createProject(input: ProjectInput): Promise<Project>;
  uploadAssets(files: File[]): Promise<Asset[]>;
  saveStoryboard(scenes: StoryboardScene[]): Promise<StoryboardScene[]>;
  selectCandidate(candidateId: string): Promise<string>;
  startGeneration?(): Promise<RenderJob>;
  startRender(candidateId: string): Promise<RenderJob>;
  retryRender(): Promise<RenderJob>;
  recordApproval(decision: ApprovalDecision): Promise<ApprovalRecord>;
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
