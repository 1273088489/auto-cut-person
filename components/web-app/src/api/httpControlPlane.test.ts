import { describe, expect, it } from "vitest";
import { createHttpControlPlane } from "./httpControlPlane";

const project = { id: "project-1", name: "Demo", description: "Offer", version: 1, created_at: "2026-07-18T00:00:00.000Z" };
const revision = { id: "revision-1", project_id: project.id, version: 1, projection: { scenes: [], candidates: [{ id: "candidate-1", name: "稳妥介绍", summary: "", duration: "18 秒", mood: "自然" }], selected_candidate_id: "candidate-1", render_task_id: "task-render" } };
const renderTask = { id: "task-render", project_id: project.id, revision_id: revision.id, type: "render" as const, state: "succeeded" as const, stages: [], updated_at: "2026-07-18T00:01:00.000Z" };

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

function workspaceFetch(extra: (url: string, init: RequestInit) => Response | undefined = () => undefined) {
  return async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const custom = extra(url, init);
    if (custom) return custom;
    if (url.endsWith("/projects")) return json({ items: [project] });
    if (url.endsWith("/assets")) return json({ items: [] });
    if (url.endsWith("/tasks")) return json({ items: [renderTask] });
    if (url.endsWith("/approvals")) return json({ items: [{ id: "approval-1", revision_id: revision.id, render_task_id: renderTask.id, state: "approved" }] });
    if (url.endsWith("/exports")) return json({ items: [] });
    if (url.endsWith("/revisions")) return json({ items: [revision] });
    throw new Error(`unexpected request ${url}`);
  };
}

describe("createHttpControlPlane", () => {
  it("accepts a same-origin root-relative base URL", async () => {
    const calls: string[] = [];
    const api = createHttpControlPlane({
      baseUrl: "/api/",
      workspaceId: "workspace-1",
      getAccessToken: () => "synthetic-token",
      fetchImpl: workspaceFetch((url) => { calls.push(url); return undefined; })
    });
    await api.loadWorkspace();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((url) => url.startsWith("/api/v1/workspaces/workspace-1/"))).toBe(true);
  });

  it.each([
    "api",
    "//other-host.invalid/api",
    "ftp://control-plane.invalid",
    "https://user:password@control-plane.invalid",
    "https://control-plane.invalid/api?mode=test",
    "/api#fragment"
  ])("rejects an unsafe or ambiguous base URL: %s", (baseUrl) => {
    expect(() => createHttpControlPlane({ baseUrl, workspaceId: "workspace-1", getAccessToken: () => "synthetic-token" })).toThrow(TypeError);
  });

  it("loads the published project projection and maps task state", async () => {
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl: workspaceFetch() });
    const data = await api.loadWorkspace();
    expect(data.project?.name).toBe("Demo");
    expect(data.candidates[0].id).toBe("candidate-1");
    expect(data.render?.state).toBe("succeeded");
    expect(data.hasActiveTasks).toBe(false);
  });

  it("persists a brief and creates a fenced storyboard task through the published endpoint", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const current = { ...project, brief: { industry: { value: "餐饮" }, creative_purpose: { value: "到店引流" }, target_audience: "附近居民", primary_message: "午市优惠" }, current_revision: { revision_id: revision.id, revision_version: 1, fencing_token: 2 } };
    const fetchImpl = workspaceFetch((url, init) => {
      calls.push({ url, method: init.method ?? "GET", body: typeof init.body === "string" ? init.body : undefined });
      if (url.endsWith("/projects") && !init.method) return json({ items: [current] });
      if (url.endsWith("/generation-capabilities")) return json({ items: [{ provider: "text-provider", capabilities: [{ kind: "llm", models: ["text-model"], operations: ["submit"] }] }] });
      if (url.endsWith("/storyboard-generations") && init.method === "POST") return json({ id: "task-storyboard", project_id: project.id, revision_id: revision.id, type: "generation", operation: "storyboard_generation", state: "queued", updated_at: project.created_at }, 202);
      if (url.endsWith(`/projects/${project.id}`) && init.method === "PATCH") return json({ error: { message: "Not found" } }, 404);
      if (url.endsWith(`/projects/${project.id}`) && init.method === "PUT") return json(current);
      return undefined;
    });
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl });
    await api.loadWorkspace();
    await api.updateProject({ description: "更新描述", brief: { industry: { value: "custom", customLabel: "宠物服务" }, creativePurpose: { value: "到店引流" }, targetAudience: "附近居民", primaryMessage: "午市优惠" } });
    await api.startStoryboardGeneration();
    const update = calls.find((call) => call.method === "PUT");
    expect(update?.body).toContain('"custom_label":"宠物服务"');
    expect(calls.some((call) => call.method === "PATCH")).toBe(true);
    const generation = calls.find((call) => call.url.endsWith("/storyboard-generations"));
    expect(JSON.parse(generation?.body ?? "{}")).toEqual({ revision_id: revision.id, revision_version: 1, fencing_token: 2, provider: { provider: "text-provider", model: "text-model" } });
    expect(calls.some((call) => call.url.endsWith("/tasks") && call.method === "POST")).toBe(false);
  });

  it("keeps a failed storyboard task and its server error in the refreshed workspace", async () => {
    const failed = { id: "task-storyboard", project_id: project.id, revision_id: revision.id, type: "generation" as const, operation: "storyboard_generation" as const, state: "failed" as const, error: { message: "结构化分镜未通过校验" }, updated_at: project.created_at };
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl: workspaceFetch((url) => url.endsWith("/tasks") ? json({ items: [renderTask, failed] }) : undefined) });
    const data = await api.loadWorkspace();
    expect(data.generationTasks).toEqual([expect.objectContaining({ id: "task-storyboard", state: "failed", detail: "结构化分镜未通过校验" })]);
    expect(data.hasActiveTasks).toBe(false);
  });

  it("does not create a new revision for unchanged storyboard or candidate selection", async () => {
    const calls: string[] = [];
    const fetchImpl = workspaceFetch((url, init) => {
      calls.push(`${init.method ?? "GET"} ${url}`);
      return undefined;
    });
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl });
    const data = await api.loadWorkspace();
    await api.saveStoryboard(data.scenes);
    await api.selectCandidate("candidate-1");
    expect(calls.filter((call) => call.includes("/revisions") && call.startsWith("POST"))).toHaveLength(0);
  });

  it("creates one fenced candidate-video task and renders only the selected ready MP4 candidate", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const current = { ...project, current_revision: { revision_id: revision.id, revision_version: 1, fencing_token: 2 } };
    const storyboardTask = { id: "task-storyboard", project_id: project.id, revision_id: revision.id, type: "generation" as const, operation: "storyboard_generation" as const, state: "succeeded" as const, updated_at: project.created_at };
    const selectedVideo = { id: "candidate-1", project_id: project.id, kind: "video", status: "ready", content_type: "video/mp4", byte_size: 4096, created_at: project.created_at };
    const fetchImpl = workspaceFetch((url, init) => {
      calls.push({ url, method: init.method ?? "GET", body: typeof init.body === "string" ? init.body : undefined });
      if (url.endsWith("/projects") && !init.method) return json({ items: [current] });
      if (url.endsWith("/assets")) return json({ items: [selectedVideo, { ...selectedVideo, id: "unselected-image", kind: "image" }] });
      if (url.endsWith("/tasks") && !init.method) return json({ items: [storyboardTask] });
      if (url.endsWith("/generation-capabilities")) return json({ items: [{ provider: "synthetic", capabilities: [{ kind: "video", models: ["agnes-video"], operations: ["submit"] }] }] });
      if (url.endsWith("/candidate-generations") && init.method === "POST") return json({ id: "task-candidate", project_id: project.id, revision_id: revision.id, type: "generation", operation: "candidate_generation", state: "queued", updated_at: project.created_at }, 202);
      if (url.endsWith("/tasks") && init.method === "POST") return json({ id: "task-new-render", project_id: project.id, revision_id: revision.id, type: "render", state: "queued", updated_at: project.created_at }, 202);
      return undefined;
    });
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl });
    await api.loadWorkspace();
    await api.startCandidateGeneration("candidate-1");
    await api.startRender("candidate-1");
    const candidateRequest = calls.find((call) => call.url.endsWith("/candidate-generations"));
    expect(JSON.parse(candidateRequest?.body ?? "{}")).toEqual({ revision_id: revision.id, revision_version: 1, fencing_token: 2, storyboard_task_id: storyboardTask.id, direction_index: 0, provider: { provider: "synthetic", model: "agnes-video" } });
    const renderRequest = calls.find((call) => call.url.endsWith("/tasks") && call.method === "POST");
    expect(JSON.parse(renderRequest?.body ?? "{}")).toMatchObject({ input: { source_asset_id: selectedVideo.id, profile: "vertical" } });
  });

  it("keeps only exports that belong to the current project's revisions", async () => {
    const fetchImpl = workspaceFetch((url) => {
      if (url.endsWith("/exports")) return json({ items: [
        { id: "export-current", revision_id: revision.id, render_task_id: renderTask.id, approval_id: "approval-1", state: "succeeded", created_at: project.created_at },
        { id: "export-foreign", revision_id: "revision-other-project", render_task_id: "task-other", approval_id: "approval-other", state: "succeeded", created_at: project.created_at }
      ] });
      return undefined;
    });
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl });
    const data = await api.loadWorkspace();
    expect(data.exports.map((record) => record.id)).toEqual(["export-current"]);
    expect(data.exports[0]).toMatchObject({ revisionId: revision.id, renderTaskId: renderTask.id, approvalId: "approval-1" });
  });

  it("advances If-Match from the server project version across consecutive revisions", async () => {
    const headers: string[] = [];
    let nextRevisionVersion = 2;
    const versionedProject = { ...project, version: 2 };
    const fetchImpl = workspaceFetch((url, init) => {
      if (url.endsWith("/projects") && !init.method) return json({ items: [versionedProject] });
      if (url.endsWith("/revisions") && !init.method) return json({ items: [{ ...revision, version: 1 }] });
      if (url.endsWith("/revisions") && init.method === "POST") {
        headers.push(new Headers(init.headers).get("If-Match") ?? "");
        const created = { ...revision, id: `revision-${nextRevisionVersion + 1}`, version: nextRevisionVersion++, projection: { scenes: [], candidates: revision.projection?.candidates ?? [], selected_candidate_id: "candidate-1", render_task_id: null } };
        return json(created, 201);
      }
      return undefined;
    });
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl });
    await api.loadWorkspace();
    await api.saveStoryboard([{ id: "scene-1", purpose: "视觉钩子", duration: "0-3 秒", visual: "第一版", narration: "口播" }]);
    await api.saveStoryboard([{ id: "scene-1", purpose: "视觉钩子", duration: "0-3 秒", visual: "第二版", narration: "口播" }]);
    expect(headers).toEqual(['"2"', '"3"']);
  });

  it("creates an upload intent, PUTs to the signed URL, then completes it", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers }> = [];
    const fetchImpl = workspaceFetch((url, init) => {
      calls.push({ url, method: init.method ?? "GET", headers: new Headers(init.headers) });
      if (url.endsWith("/assets") && init.method === "POST") return json({ id: "asset-1", project_id: project.id, kind: "image", status: "pending_upload", created_at: project.created_at, upload: { upload_id: "upload-1", upload_url: "https://objects.invalid/upload", method: "PUT", headers: {} } }, 201);
      if (url === "https://objects.invalid/upload") return new Response(null, { status: 200, headers: { ETag: "etag-1" } });
      if (url.endsWith("/assets/asset-1/upload/complete")) return json({ id: "asset-1", project_id: project.id, kind: "image", status: "ready", byte_size: 3, created_at: project.created_at });
      return undefined;
    });
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl });
    await api.loadWorkspace();
    const [asset] = await api.uploadAssets([new File(["abc"], "cover.jpg", { type: "image/jpeg" })]);
    expect(asset.status).toBe("ready");
    expect(calls.map((call) => call.method)).toContain("PUT");
    expect(calls.some((call) => call.url.endsWith("/upload/complete"))).toBe(true);
    expect(calls.find((call) => call.method === "PUT")?.headers.has("Authorization")).toBe(false);
    expect(calls.find((call) => call.url.endsWith("/assets") && call.method === "POST")?.headers.get("Authorization")).toBe("Bearer synthetic-token");
  });

  it("submits an explicit approval decision and creates an export only from that server result", async () => {
    const opened: string[] = [];
    const fetchImpl = workspaceFetch((url, init) => {
      if (url.endsWith("/approvals") && init.method === "POST") {
        expect(JSON.parse(String(init.body))).toMatchObject({ revision_id: revision.id, render_task_id: renderTask.id, decision: "approved" });
        return json({ id: "approval-1", revision_id: revision.id, render_task_id: renderTask.id, state: "approved" }, 201);
      }
      if (url.endsWith("/exports") && init.method === "POST") return json({ id: "export-1", revision_id: revision.id, render_task_id: renderTask.id, approval_id: "approval-1", state: "succeeded", name: "demo.mp4", profile: "vertical", created_at: project.created_at }, 202);
      if (url.endsWith("/exports/export-1/download")) return json({ id: "export-1", revision_id: revision.id, render_task_id: renderTask.id, approval_id: "approval-1", state: "succeeded", download_url: "https://objects.invalid/download", created_at: project.created_at });
      return undefined;
    });
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl, openDownload: (url) => opened.push(url) });
    await api.loadWorkspace();
    const approval = await api.recordApproval("approved");
    expect(approval.state).toBe("approved");
    const record = await api.createExport();
    await api.downloadExport(record.id);
    expect(record.state).toBe("succeeded");
    expect(opened).toEqual(["https://objects.invalid/download"]);
  });

  it("does not create an approval from createExport when the server has no decision", async () => {
    const calls: string[] = [];
    const fetchImpl = workspaceFetch((url, init) => {
      calls.push(`${init.method ?? "GET"} ${url}`);
      if (url.endsWith("/approvals")) return json({ items: [] });
      return undefined;
    });
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl });
    await api.loadWorkspace();
    await expect(api.createExport()).rejects.toThrow("尚未获得服务端批准");
    expect(calls.filter((call) => call === "POST https://control-plane.invalid/v1/workspaces/workspace-1/approvals")).toHaveLength(0);
  });

  it("classifies a 401 without exposing the bearer value", async () => {
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-secret", fetchImpl: async () => json({ error: { message: "Authentication required" } }, 401) });
    await expect(api.loadWorkspace()).rejects.toMatchObject({ kind: "unauthorized" });
  });
});
