/**
 * 课表编辑器页面交互测试（S6-a2）。
 *
 * 用真实页面 + Ant Design 上下文验证：增删、复制、模板生成、冲突提示、
 * 首尾相接只出现一次课间转换、非法输入阻止保存、合法保存调用 saveConfig。
 * 后端 `getBuiltinSounds` 在 jsdom 中跳过（非 Tauri 环境），铃声选项只含默认/静音。
 */

import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AppConfig, Period, TimetablePlan } from "../../lib/types";
import { useAppStore } from "../../stores/app";
import TimetablePage from "./TimetablePage";

const originalSaveConfig = useAppStore.getState().saveConfig;

function period(id: string, name: string, start: string, end: string): Period {
  return {
    id,
    name,
    start,
    end,
    start_sound_id: null,
    end_sound_id: null,
  };
}

function plan(periods: Period[], name = "测试课表"): TimetablePlan {
  return {
    name,
    validity: {
      weekdays: [true, true, true, true, true, false, false],
      start_date: null,
      end_date: null,
      skip_dates: [],
    },
    periods,
  };
}

function config(timetable: TimetablePlan): AppConfig {
  return {
    schema_version: 1,
    enabled: true,
    active_mode: "timetable",
    first_run_completed: true,
    timetable,
    interval: {
      validity: {
        weekdays: [true, true, true, true, true, false, false],
        start_date: null,
        end_date: null,
        skip_dates: [],
      },
      work_min: 45,
      break_min: 10,
      start_time: "09:00",
      end_time: "12:00",
      start_sound_id: null,
      break_sound_id: null,
      resume_sound_id: null,
    },
    sound: {
      master_volume: 80,
      default_sound_id: "builtin:classic",
      ring_duration_sec: 10,
      fade_out_ms: 500,
      sounds: [],
    },
    notifications: {
      enabled: true,
      class_start: true,
      class_end: true,
      break_start: true,
      break_end: true,
      focus_start: true,
      transition: true,
    },
    overlay: {
      enabled: false,
      class_start: false,
      class_end: false,
      break_start: false,
      break_end: false,
      focus_start: false,
      transition: false,
      auto_close_sec: 20,
      health_hints: true,
      max_rest_overlay_min: 60,
      display: "primary_only",
    },
    general: {
      autostart: false,
      start_minimized: false,
      close_to_tray: true,
      theme: "light",
      language: "zh-CN",
    },
  };
}

function renderPage(timetable: TimetablePlan) {
  const value = config(timetable);
  const saveConfig = vi.fn(async (next: AppConfig) => {
    useAppStore.setState({ config: next });
    return next;
  });
  useAppStore.setState({
    config: value,
    serverDate: "2026-12-02",
    saveConfig,
  });
  render(
    <ConfigProvider locale={zhCN}>
      <AntdApp>
        <MemoryRouter initialEntries={["/timetable"]}>
          <TimetablePage />
        </MemoryRouter>
      </AntdApp>
    </ConfigProvider>,
  );
  return { saveConfig };
}

beforeAll(() => {
  if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(() => {
  useAppStore.setState({
    config: null,
    serverDate: null,
    saveConfig: originalSaveConfig,
  });
});

describe("TimetablePage", () => {
  it("renders the plan form, period table and live preview", () => {
    renderPage(plan([period("p1", "数学", "08:00", "08:45")]));

    expect(screen.getByText("方案信息")).toBeTruthy();
    expect(screen.getByText("课程")).toBeTruthy();
    expect(screen.getByText("当天预览")).toBeTruthy();
    expect(screen.getByText("今天生效")).toBeTruthy();
    expect(screen.getByLabelText("第 1 节课名称")).toHaveValue("数学");
    expect(screen.getAllByText(/第 1 节|数学/).length).toBeGreaterThan(0);
  }, 30000);

  it("adds, duplicates and deletes periods", () => {
    renderPage(plan([period("p1", "数学", "08:00", "08:45")]));

    fireEvent.click(screen.getByRole("button", { name: /新增课程/ }));
    expect(screen.getAllByLabelText(/节课名称/)).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "复制数学" }));
    expect(screen.getAllByLabelText(/节课名称/)).toHaveLength(3);
    expect(screen.getByDisplayValue("数学（副本）")).toBeTruthy();

    const deleteButtons = screen.getAllByRole("button", { name: /删除/ });
    fireEvent.click(deleteButtons[deleteButtons.length - 1]);
    expect(screen.getAllByLabelText(/节课名称/)).toHaveLength(2);
  }, 30000);

  it("generates the student template after confirmation and keeps editing possible", async () => {
    renderPage(plan([period("p1", "数学", "08:00", "08:45")]));

    fireEvent.click(screen.getByRole("button", { name: /生成模板/ }));
    const item = await screen.findByText(/学生版 ·/);
    fireEvent.click(item);
    expect(await screen.findByText("生成学生版课表？")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "生成模板" }));
    await waitFor(() => {
      expect(screen.getAllByLabelText(/节课名称/)).toHaveLength(4);
    });
    expect(screen.getByLabelText("第 1 节课名称")).toHaveValue("第 1 节");
    expect(screen.getByLabelText("第 4 节课名称")).toHaveValue("第 4 节");
  }, 30000);

  it("flags conflicts, highlights rows and blocks saving", () => {
    const { saveConfig } = renderPage(
      plan([
        period("a", "数学", "08:00", "09:00"),
        period("b", "语文", "08:30", "09:30"),
      ]),
    );

    expect(screen.getByText(/还有 1 处问题，修复后才能保存/)).toBeTruthy();
    expect(screen.getAllByText("时间重叠")).toHaveLength(2);
    expect(
      screen.getAllByText(/「数学」08:00–09:00 与「语文」08:30–09:30 时间重叠/).length,
    ).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: /保存/ }));
    expect(saveConfig).not.toHaveBeenCalled();
  }, 30000);

  it("shows exactly one transition for touching periods", () => {
    renderPage(
      plan([
        period("a", "数学", "08:00", "08:45"),
        period("b", "语文", "08:45", "09:30"),
      ]),
    );

    expect(screen.getAllByText("课间 · 数学 → 语文")).toHaveLength(1);
    expect(screen.getByText(/共 2 节课 · 3 个铃声事件 · 1 次课间转换/)).toBeTruthy();
  }, 30000);

  it("guides the empty state to a template or manual add", () => {
    renderPage(plan([]));

    expect(screen.getByText("还没有课程")).toBeTruthy();
    expect(screen.getByRole("button", { name: "手动添加" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "使用学生版模板" }));
    expect(screen.getAllByLabelText(/节课名称/)).toHaveLength(4);
  }, 30000);

  it("saves a valid draft through saveConfig", async () => {
    const { saveConfig } = renderPage(
      plan([period("p1", "数学", "08:00", "08:45")]),
    );

    fireEvent.click(screen.getByRole("button", { name: /保存/ }));
    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));

    const saved = saveConfig.mock.calls[0][0] as AppConfig;
    expect(saved.timetable.periods).toHaveLength(1);
    expect(saved.timetable.periods[0].name).toBe("数学");
    expect(await screen.findByText("课表已保存，之后会按新时间打铃")).toBeTruthy();
  }, 30000);
});
