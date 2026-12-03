/**
 * 课间铃 ClassBell v0.1 前端类型。
 *
 * 与 `src-tauri/src/config/model.rs` 逐字段一一对应，字段名统一 snake_case；
 * 日期一律 `"YYYY-MM-DD"`，时间 `"HH:mm"`（秒级为 `"HH:mm:ss"`）。
 * 唯一权威说明见 `docs/contracts/v0.1-contract.md`。
 *
 * 修改本文件前先改契约，再同步 Rust 与 zod schema。
 */

export const SCHEMA_VERSION = 1;
export const DEFAULT_SOUND_ID = "builtin:classic";
export const SILENT_SOUND_ID = "silent";

/**
 * 内置铃声 id；5 个由生成脚本合成，2 个为用户提供的原始 MP3（S2-a7）。
 * 顺序与 Rust `BUILTIN_SOUND_IDS` / `audio::library::BUILTIN_ASSETS` 一致。
 */
export const BUILTIN_SOUND_IDS = [
  "builtin:classic",
  "builtin:electronic",
  "builtin:chime",
  "builtin:wood",
  "builtin:short",
  "builtin:bell-7054",
  "builtin:festive-chime",
] as const;

/** 枚举字面量集合，供 zod schema 与 UI 选择器复用。 */
export const ACTIVE_MODES = ["timetable", "interval"] as const;
export const BELL_EVENT_KINDS = [
  "class_start",
  "class_end",
  "break_start",
  "break_end",
  "focus_start",
  "transition",
] as const;
export const TIMELINE_EVENT_STATUSES = ["upcoming", "fired", "missed"] as const;
export const RUNTIME_STATUSES = [
  "running",
  "disabled",
  "paused_today",
  "inactive_day",
  "onboarding",
  "error",
] as const;
export const THEMES = ["system", "light", "dark"] as const;
export const OVERLAY_DISPLAYS = ["primary_only"] as const;
export const CONFIG_CHANGE_SOURCES = [
  "ui",
  "tray",
  "import",
  "sound_import",
  "sound_delete",
  "migration",
] as const;
export const OVERLAY_DISMISS_REASONS = [
  "user",
  "escape",
  "auto",
  "programmatic",
] as const;
export const ERROR_SCOPES = [
  "config",
  "scheduler",
  "audio",
  "notification",
  "overlay",
  "platform",
  "command",
] as const;
export const ERROR_CODES = [
  "invalid_argument",
  "config_invalid",
  "config_read_failed",
  "config_write_failed",
  "config_parse_failed",
  "config_migrate_failed",
  "config_schema_unsupported",
  "config_backup_corrupt",
  "schedule_invalid",
  "sound_not_found",
  "sound_import_invalid",
  "sound_too_large",
  "sound_decode_failed",
  "sound_in_use",
  "audio_device_error",
  "notification_unavailable",
  "overlay_unavailable",
  "io_error",
  "not_initialized",
  "internal",
] as const;

export type ActiveMode = (typeof ACTIVE_MODES)[number];
export type BellEventKind = (typeof BELL_EVENT_KINDS)[number];
export type TimelineEventStatus = (typeof TIMELINE_EVENT_STATUSES)[number];
export type RuntimeStatus = (typeof RUNTIME_STATUSES)[number];
export type Theme = (typeof THEMES)[number];
export type OverlayDisplay = (typeof OVERLAY_DISPLAYS)[number];
export type ConfigChangeSource = (typeof CONFIG_CHANGE_SOURCES)[number];
export type OverlayDismissReason = (typeof OVERLAY_DISMISS_REASONS)[number];
export type ErrorScope = (typeof ERROR_SCOPES)[number];
export type ErrorCode = (typeof ERROR_CODES)[number];

/** 索引 0 = 周一 … 6 = 周日，对应 Rust `[bool; 7]`。 */
export type Weekdays = [
  boolean,
  boolean,
  boolean,
  boolean,
  boolean,
  boolean,
  boolean,
];

/** Rust `SoundSource`（serde 内部标签 `type`）。 */
export type SoundSource =
  | { type: "builtin"; key: string }
  | { type: "custom"; file: string };

/** Rust `ScheduleValidity`。 */
export interface ScheduleValidity {
  weekdays: Weekdays;
  /** `"YYYY-MM-DD"`；null = 不限制。 */
  start_date: string | null;
  /** `"YYYY-MM-DD"`；null = 不限制。 */
  end_date: string | null;
  skip_dates: string[];
}

/** Rust `Period`。 */
export interface Period {
  id: string;
  name: string;
  /** `"HH:mm"` */
  start: string;
  /** `"HH:mm"`，必须晚于 start。 */
  end: string;
  start_sound_id: string | null;
  end_sound_id: string | null;
}

/** Rust `TimetablePlan`。 */
export interface TimetablePlan {
  name: string;
  validity: ScheduleValidity;
  periods: Period[];
}

/** Rust `IntervalPlan`。 */
export interface IntervalPlan {
  validity: ScheduleValidity;
  /** 1–180 分钟 */
  work_min: number;
  /** 1–60 分钟 */
  break_min: number;
  /** `"HH:mm"` */
  start_time: string;
  /** `"HH:mm"` */
  end_time: string;
  start_sound_id: string | null;
  break_sound_id: string | null;
  resume_sound_id: string | null;
}

/** Rust `SoundMeta`。 */
export interface SoundMeta {
  id: string;
  name: string;
  source: SoundSource;
  duration_ms: number;
}

/** Rust `SoundSettings`；`sounds` 只包含自定义铃声。 */
export interface SoundSettings {
  /** 0–100 */
  master_volume: number;
  default_sound_id: string;
  /** 3–120 秒 */
  ring_duration_sec: number;
  /** 0–2000 毫秒 */
  fade_out_ms: number;
  sounds: SoundMeta[];
}

/** Rust `NotificationSettings`。 */
export interface NotificationSettings {
  enabled: boolean;
  class_start: boolean;
  class_end: boolean;
  break_start: boolean;
  break_end: boolean;
  focus_start: boolean;
  transition: boolean;
}

/** Rust `OverlaySettings`。 */
export interface OverlaySettings {
  enabled: boolean;
  class_start: boolean;
  class_end: boolean;
  break_start: boolean;
  break_end: boolean;
  focus_start: boolean;
  transition: boolean;
  /** 0–60 秒；0 = 手动关闭 */
  auto_close_sec: number;
  health_hints: boolean;
  /** 1–1440 分钟 */
  max_rest_overlay_min: number;
  display: OverlayDisplay;
}

/** Rust `GeneralSettings`。 */
export interface GeneralSettings {
  autostart: boolean;
  start_minimized: boolean;
  close_to_tray: boolean;
  theme: Theme;
  /** v0.1 仅 "zh-CN" */
  language: string;
}

/** Rust `AppConfig`。注意：暂停状态不在配置里，见 RuntimeSnapshot.paused_date。 */
export interface AppConfig {
  schema_version: number;
  enabled: boolean;
  active_mode: ActiveMode;
  first_run_completed: boolean;
  timetable: TimetablePlan;
  interval: IntervalPlan;
  sound: SoundSettings;
  notifications: NotificationSettings;
  overlay: OverlaySettings;
  general: GeneralSettings;
}

/** Rust `BellEvent`。 */
export interface BellEvent {
  id: string;
  kind: BellEventKind;
  /** `"YYYY-MM-DD"` */
  date: string;
  /** `"HH:mm"` */
  at: string;
  label: string;
  /** null = 默认铃声；"silent" = 静音 */
  sound_id: string | null;
  notify: boolean;
  overlay: boolean;
}

/** Rust `TimelineEvent`（BellEvent 字段平铺 + status）。 */
export interface TimelineEvent extends BellEvent {
  status: TimelineEventStatus;
}

/** Rust `NextEvent`。 */
export interface NextEvent {
  /** 事件键：`日期|事件ID|时间` */
  key: string;
  kind: BellEventKind;
  label: string;
  /** `"YYYY-MM-DD"` */
  date: string;
  /** `"HH:mm"` */
  at: string;
  seconds_until: number;
}

/** Rust `TrayStatus`。 */
export interface TrayStatus {
  status_text: string;
  tooltip: string;
  enabled: boolean;
  paused_today: boolean;
  mode: ActiveMode;
  next_event: NextEvent | null;
}

/** Rust `AppErrorPayload`。 */
export interface AppErrorPayload {
  code: ErrorCode;
  message: string;
  scope: ErrorScope;
  /** `"YYYY-MM-DD HH:mm:ss"` */
  at: string;
  event_key: string | null;
}

/** Rust `RuntimeSnapshot`。 */
export interface RuntimeSnapshot {
  /** `"YYYY-MM-DD"` */
  date: string;
  status: RuntimeStatus;
  enabled: boolean;
  /** `"YYYY-MM-DD"`；null = 未暂停 */
  paused_date: string | null;
  next_event: NextEvent | null;
  timeline: TimelineEvent[];
  missed_today: string[];
  last_error: AppErrorPayload | null;
}

/** Rust `PlayOptions`。 */
export interface PlayOptions {
  sound_id: string;
  /** 0–100 */
  volume: number;
  /** 3–120 秒 */
  duration_sec: number;
  /** 0–2000 毫秒 */
  fade_out_ms: number;
}

/** Rust `NotificationPayload`。 */
export interface NotificationPayload {
  kind: BellEventKind;
  event_key: string;
  title: string;
  body: string;
  /** `"HH:mm"` */
  at: string;
  next_at: string | null;
  next_label: string | null;
  /** v0.1 Windows 恒为 true */
  silent: boolean;
}

/** Rust `OverlayPayload`。 */
export interface OverlayPayload {
  kind: BellEventKind;
  event_key: string;
  label: string;
  next_at: string | null;
  next_label: string | null;
  health_hint: string | null;
  /** 0–60 秒；0 = 手动关闭 */
  auto_close_sec: number;
  skippable: boolean;
  rest_minutes: number | null;
}

/** Rust `CommandError`；Tauri invoke 失败时 reject 该结构。 */
export interface CommandError {
  code: ErrorCode;
  message: string;
  /** Rust `Option<String>` 为 None 时字段省略。 */
  details?: string;
}

/** Rust `TickPayload`（runtime://tick）。 */
export interface TickPayload {
  status: RuntimeStatus;
  enabled: boolean;
  paused: boolean;
  next_event: NextEvent | null;
  seconds_until: number | null;
  /** `"YYYY-MM-DD"` */
  server_date: string;
  /** `"HH:mm:ss"` */
  server_time: string;
}

/** Rust `TimelinePayload`（runtime://timeline）。 */
export interface TimelinePayload {
  /** `"YYYY-MM-DD"` */
  date: string;
  mode: ActiveMode;
  events: TimelineEvent[];
}

/** Rust `ConfigChangedPayload`（config://changed）。 */
export interface ConfigChangedPayload {
  config: AppConfig;
  source: ConfigChangeSource;
}

/** Rust `BellRingingPayload`（bell://ringing）。 */
export interface BellRingingPayload {
  event: BellEvent;
  /** `"HH:mm:ss"` */
  fired_at: string;
}

/** Rust `OverlayDismissedPayload`（overlay://dismissed）。 */
export interface OverlayDismissedPayload {
  reason: OverlayDismissReason;
  event_key: string | null;
}

/** Rust `BootstrapPayload`（bootstrap 命令返回值）。 */
export interface BootstrapPayload {
  config: AppConfig;
  runtime: RuntimeSnapshot;
  /** 应用版本，如 "0.1.0" */
  version: string;
  data_dir: string;
}
