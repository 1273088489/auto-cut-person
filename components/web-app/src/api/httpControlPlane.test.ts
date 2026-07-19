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
  it("loads the published project projection and maps task state", async () => {
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl: workspaceFetch() });
    const data = await api.loadWorkspace();
    expect(data.project?.name).toBe("Demo");
    expect(data.candidates[0].id).toBe("candidate-1");
    expect(data.render?.state).toBe("succeeded");
    expect(data.hasActiveTasks).toBe(false);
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

  it("records approval, creates an export, and opens only the signed download URL", async () => {
    const opened: string[] = [];
    const fetchImpl = workspaceFetch((url, init) => {
      if (url.endsWith("/approvals") && init.method === "POST") return json({ id: "approval-1", revision_id: revision.id, render_task_id: renderTask.id, state: "approved" }, 201);
      if (url.endsWith("/exports") && init.method === "POST") return json({ id: "export-1", revision_id: revision.id, render_task_id: renderTask.id, approval_id: "approval-1", state: "succeeded", name: "demo.mp4", profile: "vertical", created_at: project.created_at }, 202);
      if (url.endsWith("/exports/export-1/download")) return json({ id: "export-1", revision_id: revision.id, render_task_id: renderTask.id, approval_id: "approval-1", state: "succeeded", download_url: "https://objects.invalid/download", created_at: project.created_at });
      return undefined;
    });
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-token", fetchImpl, openDownload: (url) => opened.push(url) });
    await api.loadWorkspace();
    const record = await api.createExport();
    await api.downloadExport(record.id);
    expect(record.state).toBe("succeeded");
    expect(opened).toEqual(["https://objects.invalid/download"]);
  });

  it("classifies a 401 without exposing the bearer value", async () => {
    const api = createHttpControlPlane({ baseUrl: "https://control-plane.invalid", workspaceId: "workspace-1", getAccessToken: () => "synthetic-secret", fetchImpl: async () => json({ error: { message: "Authentication required" } }, 401) });
    await expect(api.loadWorkspace()).rejects.toMatchObject({ kind: "unauthorized" });
  });
});
