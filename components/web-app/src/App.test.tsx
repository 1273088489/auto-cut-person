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
    expect(screen.getByRole("button", { name: /下载 巷口牛肉面_午市套餐_方形/ })).toBeDisabled();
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
