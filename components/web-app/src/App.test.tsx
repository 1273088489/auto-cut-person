import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { createMockControlPlane } from "./api/mockControlPlane";

describe("merchant workflow", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows a visible loading state before the workspace is ready", async () => {
    render(<App api={createMockControlPlane({ delay: 20 })} />);

    expect(screen.getByText("正在打开工作台…")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: /巷口牛肉面/ })).toBeInTheDocument();
  });

  it("recovers from a retryable workspace error", async () => {
    const user = userEvent.setup();
    render(<App api={createMockControlPlane({ initialState: "error", delay: 1 })} />);

    expect(await screen.findByRole("heading", { name: "工作台未能加载" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重新加载" }));

    expect(await screen.findByRole("heading", { name: /巷口牛肉面/ })).toBeInTheDocument();
  });

  it("keeps unauthorized access separate from ordinary errors", async () => {
    render(<App api={createMockControlPlane({ initialState: "unauthorized", delay: 1 })} />);

    expect(await screen.findByRole("heading", { name: "无法访问此工作区" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新登录" })).toBeInTheDocument();
  });

  it("creates a project from the empty state and continues to assets", async () => {
    const user = userEvent.setup();
    render(<App api={createMockControlPlane({ initialState: "empty", delay: 1 })} />);

    await user.type(await screen.findByLabelText("项目名称"), "夏日新品");
    await user.type(screen.getByLabelText("经营品类"), "零售门店");
    await user.type(screen.getByLabelText("主要顾客"), "附近居民");
    await user.type(screen.getByLabelText("本次主推信息"), "新品到店优惠");
    await user.click(screen.getByRole("button", { name: "创建项目" }));

    expect(await screen.findByRole("heading", { name: "汇集能证明卖点的画面" })).toBeInTheDocument();
    expect(screen.getByText("还没有素材")).toBeInTheDocument();
  });

  it("uses a keyboard-operable radio group for candidate selection", async () => {
    const user = userEvent.setup();
    render(<App api={createMockControlPlane({ delay: 1 })} />);

    await screen.findByRole("heading", { name: /巷口牛肉面/ });
    await user.click(screen.getByRole("button", { name: "候选" }));
    const brisk = screen.getByRole("radio", { name: /节奏明快/ });
    await user.click(brisk);

    expect(brisk).toBeChecked();
    expect(screen.getByRole("group", { name: "选择候选方案" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "确认候选方案" }));
    expect(await screen.findByText("候选方案已确认")).toBeInTheDocument();
  });

  it("only enables downloads for completed exports", async () => {
    const user = userEvent.setup();
    render(<App api={createMockControlPlane({ delay: 1 })} />);

    await screen.findByRole("heading", { name: /巷口牛肉面/ });
    await user.click(screen.getByRole("button", { name: "导出记录" }));

    expect(screen.getByRole("button", { name: /下载 巷口牛肉面_午市套餐_竖版/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /重新创建 巷口牛肉面_午市套餐_方形/ })).toBeDisabled();
    expect(screen.getByText("导出失败")).toBeInTheDocument();
  });

  it("refreshes the server projection after a successful upload", async () => {
    const user = userEvent.setup();
    const base = createMockControlPlane({ delay: 1 });
    const uploadAssets = vi.fn(base.uploadAssets);
    const refreshWorkspace = vi.fn(() => base.refreshWorkspace());
    const api = { ...base, uploadAssets, refreshWorkspace };

    render(<App api={api} />);
    await screen.findByRole("heading", { name: /巷口牛肉面/ });
    await user.click(screen.getByRole("button", { name: "素材" }));
    await user.upload(screen.getByLabelText("选择图片或视频素材"), new File(["video"], "fresh-upload.mp4", { type: "video/mp4" }));

    expect(await screen.findByText("fresh-upload.mp4")).toBeInTheDocument();
    expect(screen.getByText("已添加 1 个素材")).toBeInTheDocument();
    expect(uploadAssets).toHaveBeenCalledTimes(1);
    expect(refreshWorkspace).toHaveBeenCalledTimes(1);
  });

  it("refreshes an aborted upload while retaining the original upload error", async () => {
    const user = userEvent.setup();
    const base = createMockControlPlane({ delay: 1 });
    const initial = await base.loadWorkspace();
    const uploadAssets = vi.fn().mockRejectedValue(new Error("原始上传错误"));
    const refreshWorkspace = vi.fn().mockResolvedValue({
      ...initial,
      assets: [...initial.assets, { id: "asset-failed", name: "failed-upload.mp4", kind: "video" as const, sizeLabel: "0.1 MB", status: "failed" as const }]
    });
    const api = { ...base, loadWorkspace: vi.fn().mockResolvedValue(initial), uploadAssets, refreshWorkspace };

    render(<App api={api} />);
    await screen.findByRole("heading", { name: /巷口牛肉面/ });
    await user.click(screen.getByRole("button", { name: "素材" }));
    await user.upload(screen.getByLabelText("选择图片或视频素材"), new File(["video"], "failed-upload.mp4", { type: "video/mp4" }));

    expect(await screen.findByText("原始上传错误")).toBeInTheDocument();
    expect(screen.getByText("failed-upload.mp4")).toBeInTheDocument();
    expect(screen.getByText("上传失败")).toBeInTheDocument();
    expect(refreshWorkspace).toHaveBeenCalledTimes(1);
  });

  it("does not mask an upload error when the post-abort refresh also fails", async () => {
    const user = userEvent.setup();
    const base = createMockControlPlane({ delay: 1 });
    const uploadAssets = vi.fn().mockRejectedValue(new Error("原始上传错误"));
    const refreshWorkspace = vi.fn().mockRejectedValue(new Error("刷新失败"));
    const api = { ...base, uploadAssets, refreshWorkspace };

    render(<App api={api} />);
    await screen.findByRole("heading", { name: /巷口牛肉面/ });
    await user.click(screen.getByRole("button", { name: "素材" }));
    await user.upload(screen.getByLabelText("选择图片或视频素材"), new File(["video"], "failed-upload.mp4", { type: "video/mp4" }));

    expect(await screen.findByText("原始上传错误")).toBeInTheDocument();
    expect(screen.queryByText("刷新失败")).not.toBeInTheDocument();
    expect(refreshWorkspace).toHaveBeenCalledTimes(1);
  });

  it("uses the refreshed server export state after creation", async () => {
    const user = userEvent.setup();
    const base = createMockControlPlane({ delay: 1 });
    const initial = await base.loadWorkspace();
    const preview = {
      previewUrl: "https://objects.invalid/preview.mp4",
      expiresAt: "2026-07-19T21:00:00.000Z",
      contentType: "video/mp4",
      dimensions: { width: 1080, height: 1920 },
      durationMs: 18_000,
      captions: []
    };
    const created = { id: "export-created", name: "optimistic-name.mp4", profile: "竖版", state: "queued" as const, createdAt: "2026-07-20T00:00:00.000Z" };
    const serverRecord = { ...created, name: "server-synchronized.mp4", state: "succeeded" as const };
    const createExport = vi.fn().mockResolvedValue(created);
    const refreshWorkspace = vi.fn().mockResolvedValue({ ...initial, preview, exports: [serverRecord, ...initial.exports] });
    const api = { ...base, loadWorkspace: vi.fn().mockResolvedValue({ ...initial, preview }), createExport, refreshWorkspace };

    render(<App api={api} />);
    await screen.findByRole("heading", { name: /巷口牛肉面/ });
    await user.click(screen.getByRole("button", { name: "导出记录" }));
    await user.click(screen.getByRole("button", { name: "创建导出" }));

    expect(await screen.findByText("server-synchronized.mp4")).toBeInTheDocument();
    expect(screen.queryByText("optimistic-name.mp4")).not.toBeInTheDocument();
    expect(createExport).toHaveBeenCalledTimes(1);
    expect(refreshWorkspace).toHaveBeenCalledTimes(1);
  });

  it("shows server approval state and does not treat local checks as approval", async () => {
    const user = userEvent.setup();
    const base = createMockControlPlane({ delay: 1 });
    const initial = await base.loadWorkspace();
    const api = {
      ...base,
      loadWorkspace: vi.fn().mockResolvedValue({
        ...initial,
        approval: null,
        preview: {
          previewUrl: "https://objects.invalid/preview.mp4",
          expiresAt: "2026-07-19T21:00:00.000Z",
          contentType: "video/mp4",
          dimensions: { width: 1080, height: 1920 },
          durationMs: 18_000,
          captions: []
        }
      }),
      recordApproval: vi.fn().mockResolvedValue({
        id: "approval-2",
        revisionId: "revision-demo",
        renderTaskId: "task-render-demo",
        state: "rejected" as const
      })
    };

    render(<App api={api} />);
    await screen.findByRole("heading", { name: /巷口牛肉面/ });
    await user.click(screen.getByRole("button", { name: "预览" }));
    expect(screen.getByText("等待提交审核决定")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "拒绝此预览" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "拒绝此预览" }));
    const rejected = await screen.findByText("服务端审核已拒绝");
    expect(rejected).toBeInTheDocument();
    expect(rejected.closest("[role='status']")).toHaveFocus();
    expect(api.recordApproval).toHaveBeenCalledWith("rejected");
  });

  it("disables export when the latest approval can no longer be confirmed", async () => {
    const user = userEvent.setup();
    const base = createMockControlPlane({ delay: 1 });
    const initial = await base.loadWorkspace();
    const createExport = vi.fn(base.createExport);
    const api = {
      ...base,
      createExport,
      loadWorkspace: vi.fn().mockResolvedValue({
        ...initial,
        preview: {
          previewUrl: "https://objects.invalid/preview.mp4",
          expiresAt: "2026-07-19T21:00:00.000Z",
          contentType: "video/mp4",
          dimensions: { width: 1080, height: 1920 },
          durationMs: 18_000,
          captions: []
        }
      })
    };

    render(<App api={api} />);
    await screen.findByRole("heading", { name: /巷口牛肉面/ });
    await user.click(screen.getByRole("button", { name: "导出记录" }));
    expect(screen.getByRole("button", { name: "创建导出" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: /重新创建 巷口牛肉面_午市套餐_方形/ }));
    expect(createExport).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("已重新加入导出队列")).toBeInTheDocument();
    window.dispatchEvent(new Event("offline"));
    expect(await screen.findByText("审核状态待刷新")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建导出" })).toBeDisabled();
  });

  it("reports offline state and clears it when connectivity returns", async () => {
    render(<App api={createMockControlPlane({ delay: 1 })} />);
    await screen.findByRole("heading", { name: /巷口牛肉面/ });

    window.dispatchEvent(new Event("offline"));
    expect(await screen.findByText("离线，尚未同步")).toBeInTheDocument();

    window.dispatchEvent(new Event("online"));
    expect(await screen.findByText("已同步")).toBeInTheDocument();
  });

  it("polls active tasks and stops after the refreshed workspace is terminal", async () => {
    const base = createMockControlPlane({ delay: 1 });
    const initial = await base.loadWorkspace();
    vi.useFakeTimers();
    const refreshWorkspace = vi.fn().mockResolvedValue({ ...initial, hasActiveTasks: false });
    const api = {
      ...base,
      loadWorkspace: vi.fn().mockResolvedValue({ ...initial, hasActiveTasks: true }),
      refreshWorkspace
    };

    render(<App api={api} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: /巷口牛肉面/ })).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(refreshWorkspace).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(refreshWorkspace).toHaveBeenCalledTimes(1);
  });
});
