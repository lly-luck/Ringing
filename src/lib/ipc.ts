/**
 * 统一 IPC 封装（S5）。
 *
 * - 所有命令都通过 `invokeCommand` 调用，失败统一转换为 {@link IpcError}。
 * - 后端已返回中文 `message`；`ERROR_MESSAGES` 只在没有可读信息时兜底，
 *   保证前端任何入口都能得到一致的「错误码 → 中文提示」。
 * - 参数名严格按 `docs/contracts/v0.1-contract.md` 第 4 节（snake_case）。
 *
 * S6 页面应优先使用 `src/stores/app.ts` 的 action；需要直接调用命令时使用
 * `ipc.xxx(...)`，并用 `chineseErrorMessage(error)` 展示错误。
 */

import { invoke } from "@tauri-apps/api/core";

import {
  ERROR_CODES,
  type AppConfig,
  type BootstrapPayload,
  type ErrorCode,
  type RuntimeSnapshot,
  type SoundMeta,
  type TimelineEvent,
} from "./types";

/** 后端 `ErrorCode` 对应的默认中文提示。 */
export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  invalid_argument: "参数不正确",
  config_invalid: "配置有误，请检查",
  config_read_failed: "无法读取配置",
  config_write_failed: "配置保存失败",
  config_parse_failed: "配置文件损坏",
  config_migrate_failed: "配置升级失败",
  config_schema_unsupported: "配置来自更高版本",
  config_backup_corrupt: "配置不可用，已使用默认配置",
  schedule_invalid: "时间表无法生成",
  sound_not_found: "铃声不存在",
  sound_import_invalid: "不支持的音频格式",
  sound_too_large: "音频文件过大",
  sound_decode_failed: "无法解码音频",
  sound_in_use: "铃声正在使用中",
  audio_device_error: "音频设备不可用",
  notification_unavailable: "系统通知不可用",
  overlay_unavailable: "全屏提醒无法显示",
  io_error: "文件操作失败",
  not_initialized: "应用尚未就绪",
  internal: "发生内部错误",
};

/** 错误码对应的中文提示。 */
export function errorCodeMessage(code: ErrorCode): string {
  return ERROR_MESSAGES[code] ?? ERROR_MESSAGES.internal;
}

/** 规范化后的命令错误。 */
export interface NormalizedError {
  code: ErrorCode;
  message: string;
  details?: string;
}

/** 前端抛出的统一命令错误；`code` 与后端契约一致。 */
export class IpcError extends Error {
  readonly code: ErrorCode;
  readonly details?: string;

  constructor(code: ErrorCode, message: string, details?: string) {
    super(message);
    this.name = "IpcError";
    this.code = code;
    this.details = details;
  }
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && (ERROR_CODES as readonly string[]).includes(value);
}

/**
 * 把 Tauri / 网络 / 业务异常统一成 `{ code, message, details? }`，永不抛异常。
 *
 * - 后端 `CommandError`（对象）：保留其中文 `message`；
 * - Tauri 参数反序列化失败（字符串）：归为 `invalid_argument`；
 * - `Error` 或未知值：归为 `internal`，原始信息放进 `details` 便于排查。
 */
export function normalizeError(error: unknown): NormalizedError {
  if (error instanceof IpcError) {
    return { code: error.code, message: error.message, details: error.details };
  }

  if (typeof error === "object" && error !== null) {
    const candidate = error as { code?: unknown; message?: unknown; details?: unknown };
    if (isErrorCode(candidate.code)) {
      const message =
        typeof candidate.message === "string" && candidate.message.trim().length > 0
          ? candidate.message
          : errorCodeMessage(candidate.code);
      return {
        code: candidate.code,
        message,
        details: typeof candidate.details === "string" ? candidate.details : undefined,
      };
    }
  }

  if (typeof error === "string") {
    const text = error.trim();
    if (/invalid args|invalid type|missing required key|failed to deserialize/i.test(text)) {
      return {
        code: "invalid_argument",
        message: errorCodeMessage("invalid_argument"),
        details: text,
      };
    }
    return {
      code: "internal",
      message: errorCodeMessage("internal"),
      details: text.length > 0 ? text : undefined,
    };
  }

  if (error instanceof Error) {
    return {
      code: "internal",
      message: errorCodeMessage("internal"),
      details: error.message,
    };
  }

  return { code: "internal", message: errorCodeMessage("internal") };
}

/** 任意异常 → 可直接展示的中文信息。 */
export function chineseErrorMessage(error: unknown): string {
  return normalizeError(error).message;
}

/** 是否运行在 Tauri 环境（浏览器预览/单元测试时为 false）。 */
export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function invokeCommand<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    const normalized = normalizeError(error);
    throw new IpcError(normalized.code, normalized.message, normalized.details);
  }
}

/** 契约第 4 节的命令集合与 TS 参数形态（4.1 节）。 */
export const ipc = {
  bootstrap: () => invokeCommand<BootstrapPayload>("bootstrap"),

  saveConfig: (config: AppConfig) =>
    invokeCommand<AppConfig>("save_config", { config }),

  setEnabled: (enabled: boolean) =>
    invokeCommand<AppConfig>("set_enabled", { enabled }),

  setPausedToday: (paused: boolean) =>
    invokeCommand<RuntimeSnapshot>("set_paused_today", { paused }),

  getTodayTimeline: () => invokeCommand<TimelineEvent[]>("get_today_timeline"),

  /** 内置铃声清单（当前 7 个）；与 `config.sound.sounds` 合并后用于铃声选择。 */
  getBuiltinSounds: () => invokeCommand<SoundMeta[]>("get_builtin_sounds"),

  previewSound: (args: { sound_id: string; volume: number; duration_sec: number }) =>
    invokeCommand<null>("preview_sound", args),

  importSound: () => invokeCommand<SoundMeta | null>("import_sound"),

  deleteSound: (soundId: string) =>
    invokeCommand<null>("delete_sound", { sound_id: soundId }),

  exportConfig: () => invokeCommand<string | null>("export_config"),

  importConfig: () => invokeCommand<AppConfig | null>("import_config"),

  dismissOverlay: (reason?: "user" | "escape") =>
    invokeCommand<null>("dismiss_overlay", reason ? { reason } : {}),

  openDataDir: () => invokeCommand<null>("open_data_dir"),

  openLogDir: () => invokeCommand<null>("open_log_dir"),

  testNotification: () => invokeCommand<null>("test_notification"),

  previewOverlay: () => invokeCommand<null>("preview_overlay"),
};

export type Ipc = typeof ipc;
