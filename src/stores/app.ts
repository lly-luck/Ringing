/**
 * 应用全局状态（S5）。
 *
 * 数据来源：
 * - `bootstrap` 命令返回的配置与运行时快照；
 * - 后端事件 `runtime://tick` / `runtime://timeline` / `config://changed` /
 *   `app://error` / `bell://ringing` / `overlay://dismissed`；
 * - 命令返回值（保存配置、切换开关、暂停今天）。
 *
 * 约定：
 * - 后端是唯一权威；本 store 只做镜像，不在前端推演调度结果。
 * - S6 页面通过这里的 action 调用命令，不要直接 `invoke`。
 * - 动作失败时抛出 {@link IpcError}，由 `useAsyncAction` 统一 toast；事件类错误
 *   直接写入 `lastError`。
 */

import { create } from "zustand";

import { ipc, normalizeError, type NormalizedError } from "../lib/ipc";
import type {
  AppConfig,
  AppErrorPayload,
  BellRingingPayload,
  ConfigChangedPayload,
  ErrorScope,
  NextEvent,
  OverlayDismissedPayload,
  RuntimeSnapshot,
  RuntimeStatus,
  TickPayload,
  TimelineEvent,
  TimelinePayload,
} from "../lib/types";

/** 前端统一错误形态：命令错误与 `app://error` 都能塞进来。 */
export interface UiError extends NormalizedError {
  scope?: ErrorScope;
  at?: string;
  event_key?: string | null;
}

function toUiError(error: unknown): UiError {
  return normalizeError(error);
}

function fromAppError(payload: AppErrorPayload): UiError {
  return {
    code: payload.code,
    message: payload.message,
    scope: payload.scope,
    at: payload.at,
    event_key: payload.event_key ?? undefined,
  };
}

function parseClockSeconds(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) {
    return null;
  }
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] ?? 0);
}

function isGated(status: RuntimeStatus): boolean {
  return status === "disabled" || status === "paused_today" || status === "onboarding";
}

/**
 * 用每秒 tick 的服务器时间推进时间线状态（S6-a1 共享状态增强）。
 *
 * 后端只在时间线结构变化时发送 `runtime://timeline`，单个事件触发/错过时不会
 * 重发；这里按 tick 的服务器时间补齐，让仪表盘的时间线实时反映「已响铃/已错过」。
 * 已经标记为 `fired`/`missed` 的事件保持原状态；关闭/暂停期间到达的事件与
 * 后端语义一致，记为 `fired`（已推进但不触发），恢复后不会补响。
 */
export function advanceTimelineStatuses(
  timeline: TimelineEvent[],
  serverDate: string | null,
  serverTime: string | null,
  status: RuntimeStatus,
): TimelineEvent[] {
  if (!serverDate || !serverTime || timeline.length === 0) {
    return timeline;
  }
  const now = parseClockSeconds(serverTime);
  if (now === null) {
    return timeline;
  }
  const gated = isGated(status);
  let changed = false;
  const next = timeline.map((event) => {
    if (event.date !== serverDate || event.status !== "upcoming") {
      return event;
    }
    const at = parseClockSeconds(event.at);
    if (at === null) {
      return event;
    }
    const late = now - at;
    if (late < 0) {
      return event;
    }
    changed = true;
    if (gated || late <= 90) {
      return { ...event, status: "fired" as const };
    }
    return { ...event, status: "missed" as const };
  });
  return changed ? next : timeline;
}

export interface AppStore {
  /** 是否已成功 bootstrap。 */
  ready: boolean;
  /** 是否正在 bootstrap。 */
  starting: boolean;
  config: AppConfig | null;
  runtime: RuntimeSnapshot | null;
  status: RuntimeStatus;
  nextEvent: NextEvent | null;
  secondsUntil: number | null;
  pausedToday: boolean;
  /** 服务端日期，用于前端展示与校时。 */
  serverDate: string | null;
  /** 服务端时间 `"HH:mm:ss"`，来自 `runtime://tick`；用于当前/下一节推导。 */
  serverTime: string | null;
  version: string;
  dataDir: string;
  /** 最近一次需要展示的错误（命令错误或 `app://error`）。 */
  lastError: UiError | null;
  /** 顶部提示条文案（如 `tray://hidden`）。 */
  notice: string | null;
  /** `bell://ringing` 最近一次触发，供仪表盘/动画使用。 */
  lastRinging: BellRingingPayload | null;
  /** `overlay://dismissed` 最近一次关闭。 */
  lastOverlayDismissed: OverlayDismissedPayload | null;
  /** 按操作键记录的 pending 状态，配合 `useAsyncAction`。 */
  pending: Record<string, boolean>;

  initialize: () => Promise<void>;
  refresh: () => Promise<void>;
  applyTick: (tick: TickPayload) => void;
  applyTimeline: (payload: TimelinePayload) => void;
  applyConfig: (config: AppConfig) => void;
  applyConfigChanged: (payload: ConfigChangedPayload) => void;
  applyRuntime: (snapshot: RuntimeSnapshot) => void;
  applyAppError: (payload: AppErrorPayload) => void;
  applyRinging: (payload: BellRingingPayload) => void;
  applyOverlayDismissed: (payload: OverlayDismissedPayload) => void;

  setEnabled: (enabled: boolean) => Promise<AppConfig>;
  setPausedToday: (paused: boolean) => Promise<void>;
  saveConfig: (config: AppConfig) => Promise<AppConfig>;

  setPending: (key: string, value: boolean) => void;
  reportError: (error: unknown) => void;
  clearError: () => void;
  showNotice: (message: string) => void;
  clearNotice: () => void;
}

export const useAppStore = create<AppStore>((set, get) => ({
  ready: false,
  starting: false,
  config: null,
  runtime: null,
  status: "onboarding",
  nextEvent: null,
  secondsUntil: null,
  pausedToday: false,
  serverDate: null,
  serverTime: null,
  version: "",
  dataDir: "",
  lastError: null,
  notice: null,
  lastRinging: null,
  lastOverlayDismissed: null,
  pending: {},

  initialize: async () => {
    set({ starting: true });
    try {
      const payload = await ipc.bootstrap();
      const runtime = payload.runtime;
      set({
        ready: true,
        starting: false,
        config: payload.config,
        runtime,
        status: runtime.status,
        nextEvent: runtime.next_event,
        secondsUntil: runtime.next_event?.seconds_until ?? null,
        pausedToday: runtime.paused_date === runtime.date,
        serverDate: runtime.date,
        version: payload.version,
        dataDir: payload.data_dir,
        lastError: runtime.last_error ? fromAppError(runtime.last_error) : get().lastError,
      });
    } catch (error) {
      set({ starting: false, ready: false, lastError: toUiError(error) });
    }
  },

  refresh: async () => {
    await get().initialize();
  },

  applyTick: (tick) => {
    set((state) => ({
      status: tick.status,
      nextEvent: tick.next_event,
      secondsUntil: tick.seconds_until,
      pausedToday: tick.paused,
      serverDate: tick.server_date,
      serverTime: tick.server_time,
      runtime: state.runtime
        ? {
            ...state.runtime,
            date: tick.server_date,
            status: tick.status,
            enabled: tick.enabled,
            paused_date: tick.paused ? tick.server_date : null,
            next_event: tick.next_event,
            timeline: advanceTimelineStatuses(
              state.runtime.timeline,
              tick.server_date,
              tick.server_time,
              tick.status,
            ),
          }
        : state.runtime,
      // S9-a2：仅在开关真的变化时才换 config 引用。每秒 tick 若原样返回新对象，
      // 会让订阅整个 config 的路由/编辑页每秒重渲染，冲掉选择器尚未提交的操作。
      config:
        state.config && state.config.enabled !== tick.enabled
          ? { ...state.config, enabled: tick.enabled }
          : state.config,
    }));
  },

  applyTimeline: (payload) => {
    set((state) => ({
      runtime: state.runtime
        ? { ...state.runtime, date: payload.date, timeline: payload.events }
        : state.runtime,
      config: state.config ? { ...state.config, active_mode: payload.mode } : state.config,
    }));
  },

  applyConfig: (config) => {
    set({ config });
  },

  applyConfigChanged: (payload) => {
    set({ config: payload.config });
  },

  applyRuntime: (snapshot) => {
    set({
      runtime: snapshot,
      status: snapshot.status,
      nextEvent: snapshot.next_event,
      secondsUntil: snapshot.next_event?.seconds_until ?? null,
      pausedToday: snapshot.paused_date === snapshot.date,
      serverDate: snapshot.date,
      lastError: snapshot.last_error ? fromAppError(snapshot.last_error) : get().lastError,
    });
  },

  applyAppError: (payload) => {
    set({ lastError: fromAppError(payload) });
  },

  applyRinging: (payload) => {
    set({ lastRinging: payload });
  },

  applyOverlayDismissed: (payload) => {
    set({ lastOverlayDismissed: payload });
  },

  setEnabled: async (enabled) => {
    const config = await ipc.setEnabled(enabled);
    set({ config });
    return config;
  },

  setPausedToday: async (paused) => {
    const snapshot = await ipc.setPausedToday(paused);
    get().applyRuntime(snapshot);
  },

  saveConfig: async (config) => {
    const saved = await ipc.saveConfig(config);
    set({ config: saved });
    return saved;
  },

  setPending: (key, value) => {
    set((state) => ({ pending: { ...state.pending, [key]: value } }));
  },

  reportError: (error) => {
    set({ lastError: toUiError(error) });
  },

  clearError: () => {
    set({ lastError: null });
  },

  showNotice: (message) => {
    set({ notice: message });
  },

  clearNotice: () => {
    set({ notice: null });
  },
}));
