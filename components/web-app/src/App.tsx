import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleUserRound,
  Clapperboard,
  Download,
  FileVideo2,
  Film,
  FolderOpen,
  History,
  ImagePlus,
  LayoutTemplate,
  LoaderCircle,
  LogIn,
  Menu,
  Play,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Subtitles,
  Upload,
  Video,
  Volume2,
  X
} from "lucide-react";
import type {
  ApprovalDecision,
  ApprovalRecord,
  Asset,
  Candidate,
  ControlPlaneApi,
  ExportRecord,
  LoadState,
  PreviewMedia,
  ProjectInput,
  RenderJob,
  StoryboardScene,
  WorkspaceData
} from "./api/types";
import { ControlPlaneApiError } from "./api/types";

type ViewId = "project" | "assets" | "storyboard" | "candidates" | "render" | "preview" | "exports";

interface AppProps {
  api: ControlPlaneApi;
}

const views: Array<{ id: ViewId; label: string; icon: typeof FolderOpen }> = [
  { id: "project", label: "项目", icon: FolderOpen },
  { id: "assets", label: "素材", icon: ImagePlus },
  { id: "storyboard", label: "脚本与分镜", icon: Clapperboard },
  { id: "candidates", label: "候选", icon: LayoutTemplate },
  { id: "render", label: "渲染", icon: Sparkles },
  { id: "preview", label: "预览", icon: Play },
  { id: "exports", label: "导出记录", icon: History }
];

const emptyWorkspace: WorkspaceData = {
  project: null,
  assets: [],
  scenes: [],
  candidates: [],
  selectedCandidateId: null,
  render: null,
  preview: null,
  approval: null,
  exports: [],
  hasActiveTasks: false,
  generationTasks: []
};

type SyncState = "synced" | "saving" | "offline" | "error";

function formatDate(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(value));
}

function statusLabel(state: RenderJob["state"] | ExportRecord["state"]) {
  return {
    queued: "排队中",
    in_progress: "处理中",
    succeeded: "已完成",
    failed: "未完成",
    cancelled: "已取消",
    expired: "已过期"
  }[state];
}

function exportStatusLabel(state: ExportRecord["state"]) {
  return state === "failed" ? "导出失败" : statusLabel(state);
}

function PageMessage({
  icon: Icon,
  title,
  description,
  action
}: {
  icon: typeof AlertCircle;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <section className="page-message" aria-labelledby="page-message-title">
      <span className="message-icon" aria-hidden="true"><Icon size={24} /></span>
      <h1 id="page-message-title">{title}</h1>
      <p>{description}</p>
      {action}
    </section>
  );
}

function LoadingScreen() {
  return (
    <main className="loading-screen" aria-busy="true">
      <LoaderCircle className="spin" aria-hidden="true" />
      <p role="status">正在打开工作台…</p>
      <div className="loading-lines" aria-hidden="true"><span /><span /><span /></div>
    </main>
  );
}

function ProjectForm({ onCreate }: { onCreate: (input: ProjectInput) => Promise<void> }) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const nameId = useId();
  const industryId = useId();
  const purposeId = useId();
  const descriptionId = useId();
  const messageId = useId();
  const audienceId = useId();

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const industry = String(form.get("industry"));
    const purpose = String(form.get("purpose"));
    const input: ProjectInput = { name: String(form.get("name")), description: String(form.get("description")), brief: { industry: { value: industry, ...(industry === "custom" ? { customLabel: String(form.get("industryCustom")) } : {}) }, creativePurpose: { value: purpose, ...(purpose === "custom" ? { customLabel: String(form.get("purposeCustom")) } : {}) }, targetAudience: String(form.get("audience")), primaryMessage: String(form.get("primaryMessage")) } };
    setSubmitting(true);
    setError("");
    try {
      await onCreate(input);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "项目创建失败，请重试");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="create-project" aria-labelledby="create-title">
      <div className="create-intro">
        <span className="eyebrow">新项目</span>
        <h1 id="create-title">先告诉我们这次要推广什么</h1>
        <p>这些资料会作为后续脚本、分镜与候选方案的共同依据。</p>
      </div>
      <form className="project-form" onSubmit={submit}>
        <div className="field field-wide">
          <label htmlFor={nameId}>项目名称</label>
          <input id={nameId} name="name" required maxLength={80} placeholder="例如：巷口牛肉面 · 午市套餐" />
        </div>
        <div className="field">
          <label htmlFor={industryId}>行业分类</label>
          <select id={industryId} name="industry" required defaultValue=""><option value="" disabled>请选择行业</option><option value="餐饮">餐饮</option><option value="零售">零售</option><option value="生活服务">生活服务</option><option value="教育">教育</option><option value="custom">自定义</option></select>
        </div>
        <div className="field">
          <label htmlFor={purposeId}>创作目的</label>
          <select id={purposeId} name="purpose" required defaultValue=""><option value="" disabled>请选择目的</option><option value="到店引流">到店引流</option><option value="新品推广">新品推广</option><option value="品牌认知">品牌认知</option><option value="活动转化">活动转化</option><option value="custom">自定义</option></select>
        </div>
        <div className="field">
          <label htmlFor={audienceId}>主要顾客</label>
          <input id={audienceId} name="audience" required maxLength={100} placeholder="例如：周边写字楼上班族" />
        </div>
        <div className="field field-wide">
          <label htmlFor={descriptionId}>项目描述</label>
          <textarea id={descriptionId} name="description" required maxLength={2000} rows={3} placeholder="说明产品、服务与这次推广背景" />
        </div>
        <div className="field">
          <label>自定义行业<input name="industryCustom" maxLength={100} placeholder="选择自定义时必填" /></label>
        </div>
        <div className="field">
          <label>自定义目的<input name="purposeCustom" maxLength={100} placeholder="选择自定义时必填" /></label>
        </div>
        <div className="field field-wide">
          <label htmlFor={messageId}>本次主推信息</label>
          <textarea id={messageId} name="primaryMessage" required maxLength={1000} rows={3} placeholder="例如：工作日双人套餐立减 12 元" />
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="button primary field-wide" type="submit" disabled={submitting}>
          {submitting ? <LoaderCircle className="spin" aria-hidden="true" /> : <Plus aria-hidden="true" />}
          {submitting ? "正在创建…" : "创建项目"}
        </button>
      </form>
    </section>
  );
}

function EmptyBlock({ icon: Icon, title, description, action }: {
  icon: typeof ImagePlus;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty-block">
      <Icon aria-hidden="true" />
      <h2>{title}</h2>
      <p>{description}</p>
      {action}
    </div>
  );
}

function SectionHeading({ eyebrow, title, description, action }: {
  eyebrow: string;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <header className="section-heading">
      <div>
        <span className="eyebrow">{eyebrow}</span>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {action}
    </header>
  );
}

function ProjectView({ data, onNavigate, onUpdate, onOptimize }: { data: WorkspaceData; onNavigate: (view: ViewId) => void; onUpdate: (input: Omit<ProjectInput, "name">) => Promise<void>; onOptimize: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dismissedSuggestion, setDismissedSuggestion] = useState<string | null>(null);
  const [draft, setDraft] = useState(data.project!.description ?? "");
  const [draftBrief, setDraftBrief] = useState(data.project!.brief);
  const suggestionTask = data.generationTasks.find((task) => task.operation === "description_suggestion" && task.state === "succeeded");
  const suggestion = suggestionTask?.id === dismissedSuggestion ? undefined : suggestionTask?.suggestion;
  const brief = data.project!.brief;
  useEffect(() => { if (!editing) { setDraft(data.project!.description ?? ""); setDraftBrief(data.project!.brief); } }, [data.project, editing]);
  async function act(action: () => Promise<void>) { setBusy(true); setError(""); try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : "操作未完成，请重试"); } finally { setBusy(false); } }
  async function save(description = draft, nextBrief = draftBrief) { if (!nextBrief) return; await act(async () => { await onUpdate({ description, brief: nextBrief }); setEditing(false); }); }
  const completed = [
    data.assets.length > 0,
    data.scenes.length > 0,
    Boolean(data.selectedCandidateId),
    Boolean(data.render),
    data.exports.some((item) => item.state === "succeeded")
  ].filter(Boolean).length;

  return (
    <div className="view">
      <SectionHeading eyebrow="当前项目" title={data.project!.name} description={`${brief?.industry.customLabel ?? brief?.industry.value ?? "商家项目"} · 创建于 ${formatDate(data.project!.createdAt)}`} action={<div className="heading-actions"><button className="button secondary" type="button" onClick={() => setEditing((value) => !value)}>编辑资料</button><button className="button primary" type="button" disabled={busy} onClick={() => void act(onOptimize)}><Sparkles aria-hidden="true" />AI 优化描述</button></div>} />
      <div className="project-overview">
        <section className="project-brief" aria-labelledby="brief-title">
          <h2 id="brief-title">推广资料</h2>
          <dl>
            <div><dt>项目描述</dt><dd>{data.project!.description || "尚未填写项目描述"}</dd></div>
            {brief && <><div><dt>创作目的</dt><dd>{brief.creativePurpose.customLabel ?? brief.creativePurpose.value}</dd></div><div><dt>主要顾客</dt><dd>{brief.targetAudience}</dd></div><div><dt>主推信息</dt><dd>{brief.primaryMessage}</dd></div></>}
          </dl>
          {editing && draftBrief && <form className="project-edit" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <label>项目描述<textarea value={draft} required maxLength={2000} rows={4} onChange={(event) => setDraft(event.target.value)} /></label>
            <label>行业分类<select value={draftBrief.industry.value} onChange={(event) => setDraftBrief((current) => current ? { ...current, industry: { value: event.target.value, ...(event.target.value === "custom" ? { customLabel: current.industry.customLabel ?? "" } : {}) } } : current)}><option value="餐饮">餐饮</option><option value="零售">零售</option><option value="生活服务">生活服务</option><option value="教育">教育</option><option value="custom">自定义</option></select></label>
            {draftBrief.industry.value === "custom" && <label>自定义行业<input required value={draftBrief.industry.customLabel ?? ""} maxLength={100} onChange={(event) => setDraftBrief((current) => current ? { ...current, industry: { value: "custom", customLabel: event.target.value } } : current)} /></label>}
            <label>创作目的<select value={draftBrief.creativePurpose.value} onChange={(event) => setDraftBrief((current) => current ? { ...current, creativePurpose: { value: event.target.value, ...(event.target.value === "custom" ? { customLabel: current.creativePurpose.customLabel ?? "" } : {}) } } : current)}><option value="到店引流">到店引流</option><option value="新品推广">新品推广</option><option value="品牌认知">品牌认知</option><option value="活动转化">活动转化</option><option value="custom">自定义</option></select></label>
            {draftBrief.creativePurpose.value === "custom" && <label>自定义目的<input required value={draftBrief.creativePurpose.customLabel ?? ""} maxLength={100} onChange={(event) => setDraftBrief((current) => current ? { ...current, creativePurpose: { value: "custom", customLabel: event.target.value } } : current)} /></label>}
            <label>主要顾客<input required value={draftBrief.targetAudience} maxLength={1000} onChange={(event) => setDraftBrief((current) => current ? { ...current, targetAudience: event.target.value } : current)} /></label>
            <label>本次主推信息<textarea required value={draftBrief.primaryMessage} maxLength={1000} rows={3} onChange={(event) => setDraftBrief((current) => current ? { ...current, primaryMessage: event.target.value } : current)} /></label>
            <div><button className="button primary" type="submit" disabled={busy}><Save aria-hidden="true" />保存项目资料</button><button className="button secondary" type="button" onClick={() => { setEditing(false); setDraft(data.project!.description ?? ""); setDraftBrief(data.project!.brief); }}>取消</button></div>
          </form>}
          {suggestion && <section className="suggestion-preview" aria-labelledby="suggestion-title"><h3 id="suggestion-title">AI 建议稿</h3><p><strong>原文</strong>{suggestion.baseDescription}</p><p><strong>建议</strong>{suggestion.suggestedDescription}</p><div><button className="button primary" type="button" disabled={busy} onClick={() => void save(suggestion.suggestedDescription)}>确认应用</button><button className="button secondary" type="button" onClick={() => setDismissedSuggestion(suggestionTask?.id ?? null)}>取消</button></div></section>}
          {error && <p className="form-error" role="alert">{error}</p>}
        </section>
        <section className="progress-summary" aria-labelledby="progress-title">
          <div className="summary-top">
            <div><h2 id="progress-title">制作进度</h2><p>{completed} / 5 个环节已完成</p></div>
            <span className="progress-number" aria-hidden="true">{completed}<small>/5</small></span>
          </div>
          <ol className="project-checklist">
            {[
              ["素材已就绪", data.assets.length > 0, "assets"],
              ["脚本与分镜已保存", data.scenes.length > 0, "storyboard"],
              ["候选方案已确认", Boolean(data.selectedCandidateId), "candidates"],
              ["预览已准备", data.render?.state === "succeeded", "preview"],
              ["成片已导出", data.exports.some((item) => item.state === "succeeded"), "exports"]
            ].map(([label, done, view]) => (
              <li key={String(view)}>
                <button type="button" aria-label={`${String(label)}，${done ? "已完成" : "未完成"}`} onClick={() => onNavigate(view as ViewId)}>
                  <span className={done ? "check done" : "check"} aria-hidden="true">{done ? <Check /> : null}</span>
                  <span>{label}</span><ChevronRight aria-hidden="true" />
                </button>
              </li>
            ))}
          </ol>
        </section>
      </div>
      <button className="next-action" type="button" onClick={() => onNavigate(data.assets.length ? "storyboard" : "assets")}>
        <span><small>下一步</small>{data.assets.length ? "审核脚本与分镜" : "上传项目素材"}</span>
        <ArrowRight aria-hidden="true" />
      </button>
    </div>
  );
}

function AssetsView({ assets, onUpload }: { assets: Asset[]; onUpload: (files: File[]) => Promise<void> }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    setMessage("");
    try {
      await onUpload(Array.from(files));
      setMessage(`已添加 ${files.length} 个素材`);
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : "素材上传失败，请重试");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <div className="view">
      <SectionHeading eyebrow="素材" title="汇集能证明卖点的画面" description="优先选择清晰的商品、服务过程、门店环境与品牌信息。" action={
        <button className="button primary" type="button" onClick={() => inputRef.current?.click()} disabled={busy}>
          {busy ? <LoaderCircle className="spin" aria-hidden="true" /> : <Upload aria-hidden="true" />}
          {busy ? "正在添加…" : "添加素材"}
        </button>
      } />
      <input ref={inputRef} className="visually-hidden" type="file" multiple accept="image/*,video/*" aria-label="选择图片或视频素材" tabIndex={-1} onChange={(event) => void upload(event.target.files)} />
      <div className="upload-drop" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); void upload(event.dataTransfer.files); }}>
        <ImagePlus aria-hidden="true" />
        <div><strong>把图片或视频拖到这里</strong><span>支持常见图片和视频格式，单次可多选</span></div>
        <button className="button secondary" type="button" onClick={() => inputRef.current?.click()} disabled={busy}>选择文件</button>
      </div>
      <p className="live-message" aria-live="polite">{message}</p>
      {assets.length === 0 ? (
        <EmptyBlock icon={ImagePlus} title="还没有素材" description="添加至少一张商品或门店图片，后续才可生成匹配的分镜。" />
      ) : (
        <section aria-labelledby="asset-list-title">
          <div className="list-heading"><h2 id="asset-list-title">项目素材</h2><span>{assets.length} 个</span></div>
          <ul className="asset-list">
            {assets.map((asset) => (
              <li key={asset.id}>
                <span className={`asset-thumb ${asset.kind}`} aria-hidden="true">{asset.kind === "video" ? <Video /> : <ImagePlus />}</span>
                <span className="asset-name"><strong>{asset.name}</strong><small>{asset.kind === "video" ? "视频" : "图片"} · {asset.sizeLabel}</small></span>
                <span className={`status ${asset.status}`}>{asset.status === "ready" ? "已就绪" : asset.status === "uploading" ? "上传中" : "上传失败"}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function StoryboardView({ scenes, generationTasks, onSave, onGenerate }: { scenes: StoryboardScene[]; generationTasks: WorkspaceData["generationTasks"]; onSave: (scenes: StoryboardScene[]) => Promise<void>; onGenerate: () => Promise<void> }) {
  const [draft, setDraft] = useState(scenes);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [generating, setGenerating] = useState(false);
  const storyboardTask = generationTasks.find((task) => task.operation === "storyboard_generation");

  useEffect(() => { if (!saving) setDraft(scenes); }, [scenes, saving]);

  function update(id: string, field: "visual" | "narration", value: string) {
    setSaved(false);
    setDraft((current) => current.map((scene) => scene.id === id ? { ...scene, [field]: value } : scene));
  }

  async function save() {
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      await onSave(draft);
      setSaved(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "脚本与分镜未能保存，请重试");
    } finally {
      setSaving(false);
    }
  }
  async function generate() { setGenerating(true); setError(""); try { await onGenerate(); } catch (reason) { setError(reason instanceof Error ? reason.message : "分镜生成未能启动，请重试"); } finally { setGenerating(false); } }

  return (
    <div className="view">
      <SectionHeading eyebrow="脚本与分镜" title="逐镜确认叙事与口播" description="镜头依次建立兴趣、证明卖点、带入场景，再给出清晰行动。" action={
        <button className="button primary" type="button" onClick={() => void save()} disabled={saving || draft.length === 0}>
          {saving ? <LoaderCircle className="spin" aria-hidden="true" /> : <Save aria-hidden="true" />}
          {saving ? "正在保存…" : "保存修改"}
        </button>
      } />
      <p className="live-message" role="status">{saved ? "脚本与分镜已保存" : storyboardTask ? `分镜任务${statusLabel(storyboardTask.state)}：${storyboardTask.detail}` : ""}</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      {draft.length === 0 ? (
        <EmptyBlock icon={Clapperboard} title={storyboardTask?.state === "failed" || storyboardTask?.state === "expired" ? "分镜生成未完成" : "还没有分镜"} description={storyboardTask?.detail ?? "提交生成任务后，这里会显示可审核的脚本与镜头安排。"} action={<button className="button primary" type="button" disabled={generating || storyboardTask?.state === "queued" || storyboardTask?.state === "in_progress"} onClick={() => void generate()}>{generating ? <LoaderCircle className="spin" aria-hidden="true" /> : <Sparkles aria-hidden="true" />}{storyboardTask?.state === "failed" || storyboardTask?.state === "expired" ? "重新生成" : "生成脚本与分镜"}</button>} />
      ) : (
        <ol className="scene-list">
          {draft.map((scene, index) => (
            <li key={scene.id} className="scene-row">
              <div className="scene-index"><span>{String(index + 1).padStart(2, "0")}</span><small>{scene.duration}</small></div>
              <div className="scene-purpose"><strong>{scene.purpose}</strong><span>{index === 0 ? "抓住注意" : index === 1 ? "建立信任" : index === 2 ? "代入体验" : "促成行动"}</span></div>
              <div className="scene-fields">
                <label>画面<textarea value={scene.visual} maxLength={240} rows={2} onChange={(event) => update(scene.id, "visual", event.target.value)} /></label>
                <label>口播<textarea value={scene.narration} maxLength={160} rows={2} onChange={(event) => update(scene.id, "narration", event.target.value)} /></label>
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function CandidatesView({ candidates, selectedId, generationTasks, onSelect, onGenerate, onNavigate }: {
  candidates: Candidate[];
  selectedId: string | null;
  generationTasks: WorkspaceData["generationTasks"];
  onSelect: (id: string) => Promise<void>;
  onGenerate: (id: string) => Promise<void>;
  onNavigate: (view: ViewId) => void;
}) {
  const [value, setValue] = useState(selectedId ?? "");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const candidateTask = generationTasks.find((task) => task.operation === "candidate_generation");
  const isGeneratedVideo = Boolean(selectedId && candidates.some((candidate) => candidate.id === selectedId) && candidateTask?.state === "succeeded");
  useEffect(() => { if (!saving) setValue(selectedId ?? ""); }, [selectedId, saving]);

  async function confirm() {
    if (!value) return;
    setSaving(true);
    setMessage("");
    setError("");
    try {
      await onSelect(value);
      setMessage("候选方案已确认");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "候选方案未能确认，请重试");
    } finally {
      setSaving(false);
    }
  }

  async function generate() {
    if (!value) return;
    setSaving(true);
    setMessage("");
    setError("");
    try {
      await onGenerate(value);
      setMessage("候选视频已提交生成");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "候选视频未能启动，请重试");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="view">
      <SectionHeading eyebrow="候选" title="选择最符合这次目标的表达" description="三种方案使用同一份项目资料，只调整信息重心与节奏。" />
      {candidates.length === 0 ? (
        <EmptyBlock icon={LayoutTemplate} title="还没有候选方案" description="先完成脚本与分镜审核，再选择适合本次推广的表达。" />
      ) : (
        <fieldset className="candidate-fieldset">
          <legend className="visually-hidden">选择候选方案</legend>
          <div className="candidate-grid">
            {candidates.map((candidate, index) => (
              <label className={`candidate-card ${value === candidate.id ? "selected" : ""}`} key={candidate.id}>
                <input type="radio" name="candidate" value={candidate.id} checked={value === candidate.id} onChange={() => { setValue(candidate.id); setMessage(""); }} />
                <span className="candidate-visual" aria-hidden="true"><b>0{index + 1}</b><Film /></span>
                <span className="candidate-copy"><strong>{candidate.name}</strong><small>{[candidate.duration, candidate.mood].filter(Boolean).join(" · ")}</small><span>{candidate.summary}</span></span>
                <span className="radio-mark" aria-hidden="true">{value === candidate.id && <Check />}</span>
              </label>
            ))}
          </div>
          <div className="sticky-actions">
            <p role="status">{message}</p>
            {error && <p className="form-error" role="alert">{error}</p>}
            <button className="button primary" type="button" disabled={!value || saving} onClick={() => void confirm()}>
              {saving ? <LoaderCircle className="spin" aria-hidden="true" /> : <Check aria-hidden="true" />}
              {saving ? "正在确认…" : selectedId === value ? "已确认此方案" : "确认候选方案"}
            </button>
            <button className="button secondary" type="button" disabled={!value || saving || candidateTask?.state === "queued" || candidateTask?.state === "in_progress"} onClick={() => void generate()}>
              {saving ? <LoaderCircle className="spin" aria-hidden="true" /> : <Film aria-hidden="true" />}
              {candidateTask?.state === "queued" || candidateTask?.state === "in_progress" ? `候选视频${statusLabel(candidateTask.state)}` : "生成候选视频"}
            </button>
            {isGeneratedVideo && <button className="button secondary" type="button" onClick={() => onNavigate("render")}>前往渲染<ArrowRight aria-hidden="true" /></button>}
          </div>
        </fieldset>
      )}
    </div>
  );
}

function RenderView({ render, selectedId, onStart, onRetry, onNavigate }: {
  render: RenderJob | null;
  selectedId: string | null;
  onStart: (candidateId: string) => Promise<void>;
  onRetry: () => Promise<void>;
  onNavigate: (view: ViewId) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : "操作未完成，请重试"); } finally { setBusy(false); }
  }

  return (
    <div className="view">
      <SectionHeading eyebrow="渲染" title="把已确认方案制成预览" description="离开页面不会中断处理，完成后可在预览中逐项检查。" />
      {!render ? (
        <EmptyBlock icon={Sparkles} title={selectedId ? "可以开始制作预览" : "还未确认候选方案"} description={selectedId ? "已保留当前脚本、分镜与素材，开始后会按模板完成合成。" : "先确认一个候选方案，再开始制作预览。"} action={
          selectedId
            ? <button className="button primary" type="button" disabled={busy} onClick={() => void act(() => onStart(selectedId))}>{busy ? <LoaderCircle className="spin" aria-hidden="true" /> : <Sparkles aria-hidden="true" />}开始渲染</button>
            : <button className="button secondary" type="button" onClick={() => onNavigate("candidates")}>选择候选<ArrowRight aria-hidden="true" /></button>
        } />
      ) : (
        <section className="render-status" aria-labelledby="render-title" aria-live="polite">
          <div className={`render-state ${render.state}`}>
            <span aria-hidden="true">{render.state === "succeeded" ? <CheckCircle2 /> : render.state === "failed" || render.state === "expired" ? <AlertCircle /> : <LoaderCircle className={render.state === "in_progress" ? "spin" : ""} />}</span>
            <div><p id="render-title">{statusLabel(render.state)}</p><strong>{render.detail}</strong><small>更新于 {formatDate(render.updatedAt)}</small></div>
          </div>
          <ol className="render-stages">
            {render.stages.map((stage) => (
              <li key={stage.id} className={stage.state}>
                <span className="stage-dot" aria-hidden="true">{stage.state === "complete" ? <Check /> : stage.state === "failed" ? <X /> : null}</span>
                <strong>{stage.label}</strong><small>{stage.state === "complete" ? "已完成" : stage.state === "active" ? "处理中" : stage.state === "failed" ? "未完成" : "等待中"}</small>
              </li>
            ))}
          </ol>
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="render-actions">
            {render.state === "failed" && <button className="button primary" type="button" disabled={busy} onClick={() => void act(onRetry)}><RefreshCw aria-hidden="true" />重新尝试</button>}
            {render.state === "succeeded" && <button className="button primary" type="button" onClick={() => onNavigate("preview")}><Play aria-hidden="true" />查看预览</button>}
          </div>
        </section>
      )}
    </div>
  );
}

function PreviewView({ render, preview, approval, approvalStale, onReview, onNavigate }: {
  render: RenderJob | null;
  preview: PreviewMedia | null;
  approval: ApprovalRecord | null;
  approvalStale: boolean;
  onReview: (decision: ApprovalDecision) => Promise<void>;
  onNavigate: (view: ViewId) => void;
}) {
  const [checks, setChecks] = useState({ captions: false, brand: false, audio: false, cta: false });
  const [mediaError, setMediaError] = useState("");
  const [reviewError, setReviewError] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const approvalStatusRef = useRef<HTMLDivElement>(null);
  const focusApprovalAfterReviewRef = useRef(false);
  const complete = Object.values(checks).every(Boolean);

  useEffect(() => {
    if (!focusApprovalAfterReviewRef.current || !approval) return;
    focusApprovalAfterReviewRef.current = false;
    approvalStatusRef.current?.focus();
  }, [approval]);

  useEffect(() => {
    setChecks({ captions: false, brand: false, audio: false, cta: false });
    setMediaError("");
  }, [render?.id]);

  async function review(decision: ApprovalDecision) {
    setReviewing(true);
    setReviewError("");
    focusApprovalAfterReviewRef.current = true;
    try {
      await onReview(decision);
    } catch (reason) {
      focusApprovalAfterReviewRef.current = false;
      setReviewError(reason instanceof Error ? reason.message : "审核决定未能提交，请重试");
    } finally {
      setReviewing(false);
    }
  }

  if (render?.state !== "succeeded" || !preview) {
    return <div className="view"><SectionHeading eyebrow="预览" title="检查成片内容" description="预览准备好后，可从字幕、品牌、声音和行动信息四方面审核。" /><EmptyBlock icon={Play} title="预览尚未准备好" description="请等待渲染完成，或处理未完成的渲染任务。" action={<button className="button secondary" type="button" onClick={() => onNavigate("render")}>查看渲染<ArrowRight aria-hidden="true" /></button>} /></div>;
  }

  return (
    <div className="view preview-view">
      <SectionHeading eyebrow="预览" title="检查成片内容" description="重点确认信息准确、声音清楚，字幕不会遮挡商品与品牌。" />
      <div className="preview-layout">
        <section className="video-stage" aria-label="竖版视频预览">
          <div className="video-frame">
            <video className="preview-video" controls playsInline preload="metadata" aria-label="成片预览" onError={() => setMediaError("预览媒体暂时无法加载，请刷新签名地址后重试。")}>
              <source src={preview.previewUrl} type={preview.contentType} />
              {preview.captions.map((caption) => <track key={caption.url} kind={caption.kind === "descriptions" ? "descriptions" : caption.kind} src={caption.url} srcLang={caption.language} label={caption.label} default={caption.kind === "captions"} />)}
              当前浏览器不支持视频预览。
            </video>
          </div>
          {mediaError && <p className="form-error" role="alert">{mediaError}</p>}
        </section>
        <section className="review-panel" aria-labelledby="review-title">
          <div className="review-head"><h2 id="review-title">预览检查</h2><span>{Object.values(checks).filter(Boolean).length}/4</span></div>
          <div className="review-list">
            {[
              ["captions", Subtitles, "字幕", "位置清晰，文字与口播一致"],
              ["brand", CircleUserRound, "品牌信息", "名称、门店画面与优惠准确"],
              ["audio", Volume2, "人声与音乐", "口播清楚，背景音乐不过响"],
              ["cta", ArrowRight, "行动号召", "到店方式与优惠条件完整"]
            ].map(([id, Icon, title, description]) => (
              <label key={String(id)} className="review-item">
                <input type="checkbox" checked={checks[id as keyof typeof checks]} onChange={(event) => setChecks((current) => ({ ...current, [id as string]: event.target.checked }))} />
                <span className="review-icon" aria-hidden="true"><Icon /></span>
                <span><strong>{String(title)}</strong><small>{String(description)}</small></span>
                <span className="checkbox-mark" aria-hidden="true">{checks[id as keyof typeof checks] && <Check />}</span>
              </label>
            ))}
          </div>
          <div ref={approvalStatusRef} className={`approval-state ${approvalStale ? "pending" : approval?.state ?? "pending"}`} role="status" aria-live="polite" aria-atomic="true" tabIndex={-1}>
            <strong>{approvalStale ? "审核状态待刷新" : approval?.state === "approved" ? "服务端审核已通过" : approval?.state === "rejected" ? "服务端审核已拒绝" : approval?.state === "revoked" ? "审核已失效" : "等待提交审核决定"}</strong>
            <span>{approvalStale ? "当前同步未完成，不能据此创建导出。" : approval?.state === "approved" ? "当前 revision 与预览已获准导出。" : approval?.state === "rejected" ? "请修改分镜或候选方案并生成新的预览。" : approval?.state === "revoked" ? "内容或预览已经变化，需要对新版本重新审核。" : "检查项只帮助复核，批准结果以服务端记录为准。"}</span>
          </div>
          {reviewError && <p className="form-error" role="alert">{reviewError}</p>}
          {!approvalStale && approval?.state === "approved" ? (
            <button className="button primary review-next" type="button" onClick={() => onNavigate("exports")}><FileVideo2 aria-hidden="true" />前往导出</button>
          ) : !approvalStale && (approval?.state === "rejected" || approval?.state === "revoked") ? (
            <button className="button secondary review-next" type="button" onClick={() => onNavigate("storyboard")}><Clapperboard aria-hidden="true" />修改分镜</button>
          ) : (
            <div className="review-actions">
              <button className="button secondary" type="button" disabled={approvalStale || reviewing} onClick={() => void review("rejected")}><X aria-hidden="true" />拒绝此预览</button>
              <button className="button primary" type="button" disabled={approvalStale || !complete || reviewing} onClick={() => void review("approved")}>
                {reviewing ? <LoaderCircle className="spin" aria-hidden="true" /> : <CheckCircle2 aria-hidden="true" />}
                {reviewing ? "正在提交…" : complete ? "提交审核通过" : "完成检查后提交"}
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function ExportsView({ exports, approval, approvalStale, canExport, onCreate, onDownload }: {
  exports: ExportRecord[];
  approval: ApprovalRecord | null;
  approvalStale: boolean;
  canExport: boolean;
  onCreate: () => Promise<void>;
  onDownload: (id: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);

  async function act(action: () => Promise<void>, success: string) {
    setBusy(true);
    setMessage("");
    setFailed(false);
    try { await action(); setMessage(success); } catch (reason) { setFailed(true); setMessage(reason instanceof Error ? reason.message : "操作未完成"); } finally { setBusy(false); }
  }

  return (
    <div className="view">
      <SectionHeading eyebrow="导出记录" title="获取并管理成片" description="服务端审核通过后才能创建导出；失败或失效记录会保留状态。" action={
        <button className="button primary" type="button" disabled={!canExport || busy} onClick={() => void act(onCreate, "已加入导出队列")}><FileVideo2 aria-hidden="true" />创建导出</button>
      } />
      <div className={`approval-state ${approvalStale ? "pending" : approval?.state ?? "pending"}`} role="status">
        <strong>{approvalStale ? "审核状态待刷新" : approval?.state === "approved" ? "已获服务端批准" : approval?.state === "rejected" ? "审核已拒绝" : approval?.state === "revoked" ? "审核已失效" : "当前预览待审核"}</strong>
        <span>{canExport ? "可以为当前 revision 和预览创建导出。" : approvalStale ? "当前同步未完成，不能创建导出。" : "返回预览页完成或处理审核后再导出。"}</span>
      </div>
      <p className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        导出状态：{exports.length === 0 ? "暂无记录" : exports.map((record) => `${record.name}${exportStatusLabel(record.state)}`).join("，")}
      </p>
      <p className={failed ? "form-error" : "live-message"} role={failed ? "alert" : "status"}>{message}</p>
      {exports.length === 0 ? (
        <EmptyBlock icon={History} title="还没有导出记录" description={canExport ? "服务端审核通过后，在这里创建第一份成片。" : "预览完成并通过服务端审核后才可以创建导出。"} />
      ) : (
        <section className="export-section" aria-labelledby="exports-title">
          <div className="list-heading"><h2 id="exports-title">全部文件</h2><span>{exports.length} 条记录</span></div>
          <div className="export-table-wrap" role="region" aria-label="导出文件表格，可横向滚动" tabIndex={0}>
            <table className="export-table">
              <caption className="visually-hidden">项目导出文件、规格、创建时间、状态和下载操作</caption>
              <thead><tr><th>文件</th><th>规格</th><th>创建时间</th><th>状态</th><th>操作</th></tr></thead>
              <tbody>
                {exports.map((record) => (
                  <tr key={record.id}>
                    <td><span className="file-cell"><FileVideo2 aria-hidden="true" /><span><strong>{record.name}</strong><small>{record.sizeLabel ?? "等待生成"}</small></span></span></td>
                    <td>{record.profile}</td><td>{formatDate(record.createdAt)}</td><td><span className={`status ${record.state}`}>{exportStatusLabel(record.state)}</span>{record.errorMessage && <small className="export-error">{record.errorMessage}</small>}</td>
                    <td>{record.state === "failed" || record.state === "expired" ? (
                      <button className="icon-button" type="button" aria-label={`重新创建 ${record.name}`} title="重新创建" disabled={!canExport || busy} onClick={() => void act(onCreate, "已重新加入导出队列")}><RefreshCw aria-hidden="true" /></button>
                    ) : (
                      <button className="icon-button" type="button" aria-label={`下载 ${record.name}`} title="下载" disabled={record.state !== "succeeded" || busy} onClick={() => void act(() => onDownload(record.id), "下载已准备好")}><Download aria-hidden="true" /></button>
                    )}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

export function App({ api }: AppProps) {
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [data, setData] = useState<WorkspaceData>(emptyWorkspace);
  const [activeView, setActiveView] = useState<ViewId>("project");
  const [menuOpen, setMenuOpen] = useState(false);
  const [loadMessage, setLoadMessage] = useState("");
  const [syncState, setSyncState] = useState<SyncState>("synced");
  const mainRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const focusAfterNavigationRef = useRef(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoadState("loading");
    setLoadMessage("");
    try {
      const workspace = await api.loadWorkspace(signal);
      setData(workspace);
      setLoadState(workspace.project ? "ready" : "empty");
      setSyncState("synced");
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === "AbortError") return;
      if (reason instanceof ControlPlaneApiError && reason.kind === "unauthorized") {
        setLoadState("unauthorized");
        setLoadMessage(reason.message);
        setSyncState("error");
      } else {
        setLoadState("error");
        setLoadMessage(reason instanceof Error ? reason.message : "工作台暂时未能加载");
        setSyncState(navigator.onLine ? "error" : "offline");
      }
    }
  }, [api]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    const markOnline = () => { void load(); };
    const markOffline = () => setSyncState("offline");
    window.addEventListener("online", markOnline);
    window.addEventListener("offline", markOffline);
    return () => {
      window.removeEventListener("online", markOnline);
      window.removeEventListener("offline", markOffline);
    };
  }, [load]);

  useEffect(() => {
    if (loadState !== "ready" || !data.hasActiveTasks) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      if (!navigator.onLine) {
        setSyncState("offline");
        return;
      }
      void api.refreshWorkspace(controller.signal).then((workspace) => {
        setData(workspace);
        setSyncState("synced");
      }).catch((reason) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        if (reason instanceof ControlPlaneApiError && reason.kind === "unauthorized") {
          setLoadState("unauthorized");
          setLoadMessage(reason.message);
        } else {
          setSyncState(navigator.onLine ? "error" : "offline");
        }
      });
    }, 2000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [api, data.hasActiveTasks, loadState]);

  useEffect(() => {
    if (!menuOpen) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setMenuOpen(false);
        requestAnimationFrame(() => menuButtonRef.current?.focus());
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [menuOpen]);

  useEffect(() => {
    if (!focusAfterNavigationRef.current || menuOpen || loadState !== "ready") return;
    focusAfterNavigationRef.current = false;
    mainRef.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }, [activeView, loadState, menuOpen]);

  function navigate(view: ViewId) {
    focusAfterNavigationRef.current = true;
    setActiveView(view);
    setMenuOpen(false);
  }

  async function createProject(input: ProjectInput) {
    if ((input.brief.industry.value === "custom" && !input.brief.industry.customLabel) || (input.brief.creativePurpose.value === "custom" && !input.brief.creativePurpose.customLabel)) {
      throw new Error("选择自定义行业或创作目的时，请填写对应名称");
    }
    await mutate(async () => {
      const project = await api.createProject(input);
      focusAfterNavigationRef.current = true;
      setData((current) => ({ ...current, project }));
      setLoadState("ready");
      setActiveView("assets");
    });
  }

  async function mutate<T>(operation: () => Promise<T>) {
    setSyncState("saving");
    try {
      const result = await operation();
      setSyncState("synced");
      return result;
    } catch (reason) {
      setSyncState(navigator.onLine ? "error" : "offline");
      throw reason;
    }
  }

  async function uploadAssets(files: File[]) {
    await mutate(async () => {
      try {
        await api.uploadAssets(files);
      } catch (uploadError) {
        try { setData(await api.refreshWorkspace()); } catch { /* Preserve the upload failure. */ }
        throw uploadError;
      }
      setData(await api.refreshWorkspace());
      focusAfterNavigationRef.current = true;
      setActiveView("storyboard");
    });
  }

  async function createExport() {
    await mutate(async () => {
      await api.createExport();
      setData(await api.refreshWorkspace());
    });
  }

  function openMenu() {
    setMenuOpen(true);
    requestAnimationFrame(() => sidebarRef.current?.querySelector<HTMLButtonElement>("nav button")?.focus());
  }

  function closeMenu() {
    setMenuOpen(false);
    requestAnimationFrame(() => menuButtonRef.current?.focus());
  }

  if (loadState === "loading") return <LoadingScreen />;
  if (loadState === "unauthorized") return <main className="standalone"><PageMessage icon={LogIn} title="无法访问此工作区" description={loadMessage || "请确认登录状态或联系工作区管理员。"} action={<button className="button primary" type="button" onClick={() => void load()}><LogIn />重新登录</button>} /></main>;
  if (loadState === "error") return <main className="standalone"><PageMessage icon={AlertCircle} title="工作台未能加载" description={loadMessage || "连接暂时不可用，请稍后再试。"} action={<button className="button primary" type="button" onClick={() => void load()}><RefreshCw />重新加载</button>} /></main>;
  if (loadState === "empty") return <main className="standalone create-shell"><div className="brand standalone-brand"><span>片</span><strong>片场</strong></div><ProjectForm onCreate={createProject} /></main>;

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">跳到主要内容</a>
      <p className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{syncState === "saving" ? "正在同步" : syncState === "offline" ? "离线，尚未同步" : syncState === "error" ? "同步失败" : "已同步"}</p>
      <aside ref={sidebarRef} className={menuOpen ? "sidebar open" : "sidebar"} aria-label="工作流导航">
        <div className="brand"><span>片</span><strong>片场</strong></div>
        <div className="sidebar-project"><small>当前项目</small><strong>{data.project?.name}</strong></div>
        <nav>
          {views.map(({ id, label, icon: Icon }) => (
            <button key={id} className={activeView === id ? "active" : ""} type="button" aria-current={activeView === id ? "page" : undefined} onClick={() => navigate(id)}>
              <Icon aria-hidden="true" /><span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-foot"><span className="avatar" aria-hidden="true">林</span><span><strong>林店长</strong><small>门店管理员</small></span></div>
      </aside>
      {menuOpen && <button className="backdrop" type="button" aria-label="关闭导航" onClick={closeMenu} />}
      <div className="app-main" inert={menuOpen ? true : undefined}>
        <header className="topbar">
          <button ref={menuButtonRef} className="icon-button menu-button" type="button" aria-label="打开导航" aria-expanded={menuOpen} onClick={openMenu}><Menu aria-hidden="true" /></button>
          <div className="mobile-title"><small>当前项目</small><strong>{data.project?.name}</strong></div>
          <div className={`autosave ${syncState}`} role="status">{syncState === "saving" ? <LoaderCircle className="spin" aria-hidden="true" /> : syncState === "offline" ? <AlertCircle aria-hidden="true" /> : syncState === "error" ? <AlertCircle aria-hidden="true" /> : <CheckCircle2 aria-hidden="true" />}{syncState === "saving" ? "正在同步" : syncState === "offline" ? "离线，尚未同步" : syncState === "error" ? "同步失败" : "已同步"}</div>
          <button className="user-button" type="button" aria-label="账号菜单"><span className="avatar" aria-hidden="true">林</span><span>林店长</span></button>
        </header>
        <main id="main-content" className="content" tabIndex={-1} ref={mainRef} aria-label="当前工作步骤">
          {activeView === "project" && <ProjectView data={data} onNavigate={navigate} onUpdate={(input) => mutate(async () => { await api.updateProject(input); setData(await api.refreshWorkspace()); })} onOptimize={() => mutate(async () => { await api.startDescriptionSuggestion(); setData(await api.refreshWorkspace()); })} />}
          {activeView === "assets" && <AssetsView assets={data.assets} onUpload={uploadAssets} />}
          {activeView === "storyboard" && <StoryboardView scenes={data.scenes} generationTasks={data.generationTasks} onSave={(scenes) => mutate(async () => { await api.saveStoryboard(scenes); setData(await api.refreshWorkspace()); })} onGenerate={() => mutate(async () => { await api.startStoryboardGeneration(); setData(await api.refreshWorkspace()); })} />}
          {activeView === "candidates" && <CandidatesView candidates={data.candidates} selectedId={data.selectedCandidateId} generationTasks={data.generationTasks} onSelect={(id) => mutate(async () => { await api.selectCandidate(id); setData(await api.refreshWorkspace()); })} onGenerate={(id) => mutate(async () => { await api.startCandidateGeneration(id); setData(await api.refreshWorkspace()); })} onNavigate={navigate} />}
          {activeView === "render" && <RenderView render={data.render} selectedId={data.selectedCandidateId} onStart={(id) => mutate(async () => { const render = await api.startRender(id); setData((current) => ({ ...current, render, preview: null, approval: null, hasActiveTasks: true })); })} onRetry={() => mutate(async () => { const render = await api.retryRender(); setData((current) => ({ ...current, render, preview: null, approval: null, hasActiveTasks: true })); })} onNavigate={navigate} />}
          {activeView === "preview" && <PreviewView render={data.render} preview={data.preview} approval={syncState === "synced" ? data.approval : null} approvalStale={syncState !== "synced"} onReview={(decision) => mutate(async () => { const approval = await api.recordApproval(decision); setData((current) => ({ ...current, approval })); })} onNavigate={navigate} />}
          {activeView === "exports" && <ExportsView exports={data.exports} approval={syncState === "synced" ? data.approval : null} approvalStale={syncState !== "synced"} canExport={syncState === "synced" && data.render?.state === "succeeded" && Boolean(data.preview) && data.approval?.state === "approved"} onCreate={createExport} onDownload={(id) => mutate(() => api.downloadExport(id))} />}
        </main>
      </div>
    </div>
  );
}
