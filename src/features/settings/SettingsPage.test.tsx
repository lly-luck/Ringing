/**
 * 设置页交互测试（S6-a5）。
 *
 * 验证：分区渲染、显式保存、恢复默认的二次确认、系统能力失败时的本地提示。
 * 非 Tauri 环境会显示「浏览器预览」提示，但保存与恢复默认仍走 store 的
 * `saveConfig`，这里用 mock 保持状态同步。
 */

import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { ipc } from "../../lib/ipc";
import type { AppConfig } from "../../lib/types";
import { useAppStore } from "../../stores/app";
import SettingsPage from "./SettingsPage";

const originalSaveConfig = useAppStore.getState().saveConfig;

function config(): AppConfig {
  return {
    schema_version: 1,
    enabled: true,
    active_mode: "timetable",
    first_run_completed: true,
    timetable: {
      name: "测试课表",
      validity: {
        weekdays: [true, true, true, true, true, false, false],
        start_date: null,
        end_date: null,
        skip_dates: [],
      },
      periods: [
        {
          id: "p1",
          name: "数学",
          start: "08:00",
          end: "08:45",
          start_sound_id: null,
          end_sound_id: null,
        },
      ],
    },
    interval: {
      validity: {
        weekdays: [true, true, true, true, true, false, false],
        start_date: null,
        end_date: null,
        skip_dates: [],
      },
      work_min: 25,
      break_min: 5,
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

function renderPage() {
  const saveConfig = vi.fn(async (next: AppConfig) => {
    useAppStore.setState({ config: next });
    return next;
  });
  useAppStore.setState({
    config: config(),
    status: "running",
    pausedToday: false,
    version: "0.1.0",
    dataDir: "C:\\Users\\Test\\AppData\\Roaming\\com.classbell.app",
    saveConfig,
    lastError: null,
  });
  render(
    <ConfigProvider
      locale={zhCN}
      theme={{ token: { motion: false } }}
      wave={{ disabled: true }}
    >
      <AntdApp>
        <MemoryRouter initialEntries={["/settings"]}>
          <SettingsPage />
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
  vi.restoreAllMocks();
  useAppStore.setState({
    config: null,
    status: "onboarding",
    pausedToday: false,
    version: "",
    dataDir: "",
    saveConfig: originalSaveConfig,
    lastError: null,
  });
});

describe("SettingsPage", () => {
  it("renders all P0 sections", () => {
    renderPage();

    expect(screen.getByText("通用")).toBeTruthy();
    expect(screen.getByText("通知")).toBeTruthy();
    expect(screen.getByText("全屏")).toBeTruthy();
    expect(screen.getByText("时间表")).toBeTruthy();
    expect(screen.getByText("数据")).toBeTruthy();
    expect(screen.getByText("关于")).toBeTruthy();
    expect(screen.getByText(/浏览器预览/)).toBeTruthy();
  });

  it(
    "saves changed notification settings explicitly",
    async () => {
      const { saveConfig } = renderPage();

      fireEvent.click(screen.getByRole("switch", { name: "通知总开关" }));
      expect(screen.getByText("有未保存的更改")).toBeTruthy();
      const saveButton = screen.getByRole("button", { name: /保存/ });
      expect(saveButton).not.toBeDisabled();
      await act(async () => {
        fireEvent.click(saveButton);
      });

      await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1), {
        timeout: 15000,
      });
      const saved = saveConfig.mock.calls[0][0] as AppConfig;
      expect(saved.notifications.enabled).toBe(false);
      expect(saved.general.theme).toBe("light");
      expect(saved.timetable.periods).toHaveLength(1);
    },
    20000,
  );

  it(
    "requires confirmation before restoring defaults",
    async () => {
      const { saveConfig } = renderPage();

      fireEvent.click(screen.getByRole("button", { name: /恢复默认设置/ }));
      expect(await screen.findByText("恢复默认设置？")).toBeTruthy();
      expect(saveConfig).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
      });
      await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1), {
        timeout: 15000,
      });
      const saved = saveConfig.mock.calls[0][0] as AppConfig;
      expect(saved.general.theme).toBe("system");
      expect(saved.timetable.periods).toHaveLength(4);
      expect(saved.sound.master_volume).toBe(70);
    },
    20000,
  );

  it(
    "shows an actionable message when test notification is unavailable",
    async () => {
      vi.spyOn(ipc, "testNotification").mockRejectedValueOnce(
        new Error("notification backend offline"),
      );
      renderPage();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /发送测试通知/ }));
      });

      expect(await screen.findByText("测试通知未发送成功")).toBeTruthy();
      expect(screen.getByText(/发送失败/)).toBeTruthy();
    },
    20000,
  );
});
