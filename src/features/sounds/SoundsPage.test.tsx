/**
 * 铃声库页面交互测试（S6-a4）。
 *
 * 用真实页面 + Ant Design 上下文验证：
 * - 内置铃声按后端清单动态渲染，并显示静音选项；
 * - 试听调用 preview_sound 并带上当前音量/时长；
 * - 设为默认保存 save_config；
 * - 删除被课程引用的自定义铃声被拦截，并展示替换引导；
 * - 导入超大文件时展示可操作提示，配置不变。
 */

import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppConfig, SoundMeta } from "../../lib/types";
import { useAppStore } from "../../stores/app";
import SoundsPage from "./SoundsPage";

const ipcMocks = vi.hoisted(() => ({
  getBuiltinSounds: vi.fn(),
  previewSound: vi.fn(),
  importSound: vi.fn(),
  deleteSound: vi.fn(),
}));

vi.mock("../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/ipc")>();
  return {
    ...actual,
    isTauriRuntime: () => true,
    ipc: {
      ...actual.ipc,
      getBuiltinSounds: ipcMocks.getBuiltinSounds,
      previewSound: ipcMocks.previewSound,
      importSound: ipcMocks.importSound,
      deleteSound: ipcMocks.deleteSound,
    },
  };
});

const builtins: SoundMeta[] = [
  {
    id: "builtin:classic",
    name: "经典上课铃",
    source: { type: "builtin", key: "classic" },
    duration_ms: 3000,
  },
  {
    id: "builtin:electronic",
    name: "电子提示音",
    source: { type: "builtin", key: "electronic" },
    duration_ms: 2000,
  },
];

const customSound: SoundMeta = {
  id: "custom:a",
  name: "课堂提示",
  source: { type: "custom", file: "a.mp3" },
  duration_ms: 5000,
};

function makeConfig(): AppConfig {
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
          start_sound_id: "custom:a",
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
      sounds: [customSound],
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

const originalSaveConfig = useAppStore.getState().saveConfig;

function renderPage(): { saveConfig: ReturnType<typeof vi.fn> } {
  const saveConfig = vi.fn(async (next: AppConfig) => {
    useAppStore.setState({ config: next });
    return next;
  });
  useAppStore.setState({
    config: makeConfig(),
    lastError: null,
    saveConfig,
  });
  render(
    <ConfigProvider locale={zhCN}>
      <AntdApp>
        <MemoryRouter initialEntries={["/sounds"]}>
          <SoundsPage />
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

beforeEach(() => {
  ipcMocks.getBuiltinSounds.mockResolvedValue(builtins);
  ipcMocks.previewSound.mockResolvedValue(null);
  ipcMocks.importSound.mockResolvedValue(null);
  ipcMocks.deleteSound.mockResolvedValue(null);
});

afterEach(() => {
  useAppStore.setState({
    config: null,
    lastError: null,
    saveConfig: originalSaveConfig,
  });
  vi.clearAllMocks();
});

describe("SoundsPage", { timeout: 15000 }, () => {
  it("renders builtin sounds from the backend and the silent option", async () => {
    renderPage();

    expect((await screen.findAllByText("经典上课铃")).length).toBeGreaterThan(0);
    expect(screen.getByText("电子提示音")).toBeTruthy();
    expect(screen.getByText("静音")).toBeTruthy();
    expect(screen.getByText("课堂提示")).toBeTruthy();
    expect(screen.getByText("当前默认铃声")).toBeTruthy();
  });

  it("previews a builtin sound with the current settings", async () => {
    renderPage();
    await screen.findAllByText("经典上课铃");

    fireEvent.click(screen.getByRole("button", { name: "试听经典上课铃" }));

    await waitFor(() => expect(ipcMocks.previewSound).toHaveBeenCalledTimes(1));
    expect(ipcMocks.previewSound).toHaveBeenCalledWith({
      sound_id: "builtin:classic",
      volume: 80,
      duration_sec: 10,
    });
  });

  it("saves the default sound through saveConfig", async () => {
    const { saveConfig } = renderPage();
    await screen.findByText("电子提示音");

    fireEvent.click(
      screen.getByRole("button", { name: "将电子提示音设为默认" }),
    );

    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));
    const saved = saveConfig.mock.calls[0][0] as AppConfig;
    expect(saved.sound.default_sound_id).toBe("builtin:electronic");
    expect(saved.sound.master_volume).toBe(80);
  });

  it("saves volume, duration and fade through saveConfig", async () => {
    const { saveConfig } = renderPage();
    await screen.findAllByText("经典上课铃");

    const volume = screen.getByLabelText("主音量数值");
    fireEvent.change(volume, { target: { value: "55" } });
    fireEvent.blur(volume);

    const duration = screen.getByLabelText("打铃时长数值");
    fireEvent.change(duration, { target: { value: "12" } });
    fireEvent.blur(duration);

    const fade = screen.getByLabelText("淡出时长数值");
    fireEvent.change(fade, { target: { value: "1.5" } });
    fireEvent.blur(fade);

    const saveButton = screen.getByRole("button", { name: "保存设置" });
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));
    const saved = saveConfig.mock.calls[0][0] as AppConfig;
    expect(saved.sound.master_volume).toBe(55);
    expect(saved.sound.ring_duration_sec).toBe(12);
    expect(saved.sound.fade_out_ms).toBe(1500);
    expect(
      await screen.findByText("音频设置已保存，正式打铃将使用新参数。"),
    ).toBeTruthy();
  });

  it("blocks deleting a referenced custom sound and shows replacement guidance", async () => {
    renderPage();
    await screen.findByText("课堂提示");

    fireEvent.click(screen.getByRole("button", { name: "删除课堂提示" }));

    expect(await screen.findByText("无法删除：铃声仍在使用中")).toBeTruthy();
    expect(
      screen.getByText("课程「数学」上课铃（08:00）"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "去课表替换" })).toBeTruthy();
    expect(ipcMocks.deleteSound).not.toHaveBeenCalled();
  });

  it("shows an actionable hint for oversized imports and keeps the config", async () => {
    ipcMocks.importSound.mockRejectedValueOnce({
      code: "sound_too_large",
      message: "铃声文件过大：22000000 字节（上限 20971520 字节）",
    });
    renderPage();
    await screen.findAllByText("经典上课铃");
    const before = useAppStore.getState().config;

    fireEvent.click(screen.getByRole("button", { name: "导入铃声" }));

    const alert = await screen.findByText(/导入失败：铃声文件过大/);
    const alertBox = alert.closest(".ant-alert");
    expect(alertBox).toBeTruthy();
    expect(
      within(alertBox as HTMLElement).getByText(/不能超过 20MB/),
    ).toBeTruthy();
    expect(
      within(alertBox as HTMLElement).getByText(/配置未被修改/),
    ).toBeTruthy();
    expect(useAppStore.getState().config).toBe(before);
  });
});
