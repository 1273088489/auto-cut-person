export type LoadState = "loading" | "ready" | "empty" | "error" | "unauthorized";
export type TaskState = "queued" | "in_progress" | "succeeded" | "failed" | "cancelled" | "expired";
export type ApprovalDecision = "approved" | "rejected";
export type ApprovalState = "approved" | "rejected" | "revoked";

export interface Project {
  id: string;
  name: string;
  description?: string;
  version?: number;
  brief?: ProjectBrief;
  currentRevision?: RevisionFence;
  createdAt: string;
}

export interface BriefCategory { value: string; customLabel?: string; }
export interface ProjectBrief {
  industry: BriefCategory;
  creativePurpose: BriefCategory;
  targetAudience: string;
  primaryMessage: string;
}
export interface RevisionFence { revisionId: string; revisionVersion: number; fencingToken: number; }

export interface GenerationTask {
  id: string;
  operation: "description_suggestion" | "storyboard_generation" | "candidate_generation";
  state: TaskState;
  detail: string;
  updatedAt: string;
  suggestion?: { baseDescription: string; suggestedDescription: string };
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
  purpose: string;
  duration: string;
  visual: string;
  narration: string;
}

export interface Candidate {
  id: string;
  name: string;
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
  generationTasks: GenerationTask[];
}

export interface ProjectInput {
  name: string;
  description: string;
  brief: ProjectBrief;
}

export interface ControlPlaneApi {
  loadWorkspace(signal?: AbortSignal): Promise<WorkspaceData>;
  refreshWorkspace(signal?: AbortSignal): Promise<WorkspaceData>;
  createProject(input: ProjectInput): Promise<Project>;
  updateProject(input: Omit<ProjectInput, "name">): Promise<Project>;
  startDescriptionSuggestion(): Promise<GenerationTask>;
  startStoryboardGeneration(): Promise<GenerationTask>;
  startCandidateGeneration(directionId: string): Promise<GenerationTask>;
  uploadAssets(files: File[]): Promise<Asset[]>;
  saveStoryboard(scenes: StoryboardScene[]): Promise<StoryboardScene[]>;
  selectCandidate(candidateId: string): Promise<string>;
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
    public readonly retryable = false,
    public readonly status?: number
  ) {
    super(message);
    this.name = "ControlPlaneApiError";
  }
}
