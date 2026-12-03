/**
 * 课间铃 ClassBell v0.1 zod schema。
 *
 * 与 `src-tauri/src/config/model.rs` / `src/lib/types.ts` 一一对应。
 * 后端 serde 是最终权威；前端用这些 schema 做表单与导入数据的预校验。
 * 修改前先改 `docs/contracts/v0.1-contract.md`，再同步 Rust、types.ts 与本文件。
 */
import { z } from "zod";

import {
  ACTIVE_MODES,
  BELL_EVENT_KINDS,
  CONFIG_CHANGE_SOURCES,
  ERROR_CODES,
  ERROR_SCOPES,
  OVERLAY_DISPLAYS,
  OVERLAY_DISMISS_REASONS,
  RUNTIME_STATUSES,
  THEMES,
  TIMELINE_EVENT_STATUSES,
  type AppConfig,
  type AppErrorPayload,
  type BellEvent,
  type BellRingingPayload,
  type BootstrapPayload,
  type CommandError,
  type ConfigChangedPayload,
  type GeneralSettings,
  type IntervalPlan,
  type NextEvent,
  type NotificationPayload,
  type NotificationSettings,
  type OverlayDismissedPayload,
  type OverlayPayload,
  type OverlaySettings,
  type Period,
  type PlayOptions,
  type RuntimeSnapshot,
  type ScheduleValidity,
  type SoundMeta,
  type SoundSettings,
  type SoundSource,
  type TickPayload,
  type TimelineEvent,
  type TimelinePayload,
  type TimetablePlan,
  type TrayStatus,
  type Weekdays,
} from "./types";

/** `"YYYY-MM-DD"`（Rust `NaiveDate` 的 serde 表示）。 */
export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, {
  message: "日期格式应为 YYYY-MM-DD",
});

/** `"HH:mm"`。 */
export const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, {
  message: "时间格式应为 HH:mm",
});

/** `"HH:mm:ss"`。 */
export const timeSecondsSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/, {
    message: "时间格式应为 HH:mm:ss",
  });

/** Rust `[bool; 7]`。 */
export const weekdaysSchema: z.ZodType<Weekdays> = z
  .tuple([
    z.boolean(),
    z.boolean(),
    z.boolean(),
    z.boolean(),
    z.boolean(),
    z.boolean(),
    z.boolean(),
  ])
  .refine((days) => days.some(Boolean), {
    message: "至少选择一天生效",
  });

/** Rust `SoundSource`（内部标签 `type`）。 */
export const soundSourceSchema: z.ZodType<SoundSource> = z.discriminatedUnion(
  "type",
  [
    z.object({ type: z.literal("builtin"), key: z.string() }),
    z.object({ type: z.literal("custom"), file: z.string() }),
  ],
);

/** Rust `ScheduleValidity`。 */
export const scheduleValiditySchema: z.ZodType<ScheduleValidity> = z.object({
  weekdays: weekdaysSchema,
  start_date: dateSchema.nullable(),
  end_date: dateSchema.nullable(),
  skip_dates: z.array(dateSchema),
});

/** Rust `Period`。 */
export const periodSchema: z.ZodType<Period> = z.object({
  id: z.string().min(1),
  name: z.string(),
  start: timeSchema,
  end: timeSchema,
  start_sound_id: z.string().nullable(),
  end_sound_id: z.string().nullable(),
});

/** Rust `TimetablePlan`。 */
export const timetablePlanSchema: z.ZodType<TimetablePlan> = z.object({
  name: z.string(),
  validity: scheduleValiditySchema,
  periods: z.array(periodSchema).min(1).max(64),
});

/** Rust `IntervalPlan`。 */
export const intervalPlanSchema: z.ZodType<IntervalPlan> = z.object({
  validity: scheduleValiditySchema,
  work_min: z.number().int().min(1).max(180),
  break_min: z.number().int().min(1).max(60),
  start_time: timeSchema,
  end_time: timeSchema,
  start_sound_id: z.string().nullable(),
  break_sound_id: z.string().nullable(),
  resume_sound_id: z.string().nullable(),
});

/** Rust `SoundMeta`。 */
export const soundMetaSchema: z.ZodType<SoundMeta> = z.object({
  id: z.string().min(1),
  name: z.string(),
  source: soundSourceSchema,
  duration_ms: z.number().int().min(0),
});

/** Rust `SoundSettings`。 */
export const soundSettingsSchema: z.ZodType<SoundSettings> = z.object({
  master_volume: z.number().int().min(0).max(100),
  default_sound_id: z.string().min(1),
  ring_duration_sec: z.number().int().min(3).max(120),
  fade_out_ms: z.number().int().min(0).max(2000),
  sounds: z.array(soundMetaSchema),
});

/** Rust `NotificationSettings`。 */
export const notificationSettingsSchema: z.ZodType<NotificationSettings> =
  z.object({
    enabled: z.boolean(),
    class_start: z.boolean(),
    class_end: z.boolean(),
    break_start: z.boolean(),
    break_end: z.boolean(),
    focus_start: z.boolean(),
    transition: z.boolean(),
  });

/** Rust `OverlaySettings`。 */
export const overlaySettingsSchema: z.ZodType<OverlaySettings> = z.object({
  enabled: z.boolean(),
  class_start: z.boolean(),
  class_end: z.boolean(),
  break_start: z.boolean(),
  break_end: z.boolean(),
  focus_start: z.boolean(),
  transition: z.boolean(),
  auto_close_sec: z.number().int().min(0).max(60),
  health_hints: z.boolean(),
  max_rest_overlay_min: z.number().int().min(1).max(1440),
  display: z.enum(OVERLAY_DISPLAYS),
});

/** Rust `GeneralSettings`。 */
export const generalSettingsSchema: z.ZodType<GeneralSettings> = z.object({
  autostart: z.boolean(),
  start_minimized: z.boolean(),
  close_to_tray: z.boolean(),
  theme: z.enum(THEMES),
  language: z.string().min(1),
});

/** Rust `AppConfig`。 */
export const appConfigSchema: z.ZodType<AppConfig> = z.object({
  schema_version: z.number().int().min(1),
  enabled: z.boolean(),
  active_mode: z.enum(ACTIVE_MODES),
  first_run_completed: z.boolean(),
  timetable: timetablePlanSchema,
  interval: intervalPlanSchema,
  sound: soundSettingsSchema,
  notifications: notificationSettingsSchema,
  overlay: overlaySettingsSchema,
  general: generalSettingsSchema,
});

/** Rust `BellEvent`。 */
export const bellEventSchema: z.ZodType<BellEvent> = z.object({
  id: z.string().min(1),
  kind: z.enum(BELL_EVENT_KINDS),
  date: dateSchema,
  at: timeSchema,
  label: z.string(),
  sound_id: z.string().nullable(),
  notify: z.boolean(),
  overlay: z.boolean(),
});

/** Rust `TimelineEvent`（BellEvent 字段平铺 + status）。 */
export const timelineEventSchema: z.ZodType<TimelineEvent> = z.object({
  id: z.string().min(1),
  kind: z.enum(BELL_EVENT_KINDS),
  date: dateSchema,
  at: timeSchema,
  label: z.string(),
  sound_id: z.string().nullable(),
  notify: z.boolean(),
  overlay: z.boolean(),
  status: z.enum(TIMELINE_EVENT_STATUSES),
});

/** Rust `NextEvent`。 */
export const nextEventSchema: z.ZodType<NextEvent> = z.object({
  key: z.string().min(1),
  kind: z.enum(BELL_EVENT_KINDS),
  label: z.string(),
  date: dateSchema,
  at: timeSchema,
  seconds_until: z.number().int(),
});

/** Rust `TrayStatus`。 */
export const trayStatusSchema: z.ZodType<TrayStatus> = z.object({
  status_text: z.string(),
  tooltip: z.string(),
  enabled: z.boolean(),
  paused_today: z.boolean(),
  mode: z.enum(ACTIVE_MODES),
  next_event: nextEventSchema.nullable(),
});

/** Rust `AppErrorPayload`。 */
export const appErrorPayloadSchema: z.ZodType<AppErrorPayload> = z.object({
  code: z.enum(ERROR_CODES),
  message: z.string(),
  scope: z.enum(ERROR_SCOPES),
  at: z.string().min(1),
  event_key: z.string().nullable(),
});

/** Rust `RuntimeSnapshot`。 */
export const runtimeSnapshotSchema: z.ZodType<RuntimeSnapshot> = z.object({
  date: dateSchema,
  status: z.enum(RUNTIME_STATUSES),
  enabled: z.boolean(),
  paused_date: dateSchema.nullable(),
  next_event: nextEventSchema.nullable(),
  timeline: z.array(timelineEventSchema),
  missed_today: z.array(z.string()),
  last_error: appErrorPayloadSchema.nullable(),
});

/** Rust `PlayOptions`。 */
export const playOptionsSchema: z.ZodType<PlayOptions> = z.object({
  sound_id: z.string().min(1),
  volume: z.number().int().min(0).max(100),
  duration_sec: z.number().int().min(3).max(120),
  fade_out_ms: z.number().int().min(0).max(2000),
});

/** Rust `NotificationPayload`。 */
export const notificationPayloadSchema: z.ZodType<NotificationPayload> =
  z.object({
    kind: z.enum(BELL_EVENT_KINDS),
    event_key: z.string().min(1),
    title: z.string(),
    body: z.string(),
    at: timeSchema,
    next_at: timeSchema.nullable(),
    next_label: z.string().nullable(),
    silent: z.boolean(),
  });

/** Rust `OverlayPayload`。 */
export const overlayPayloadSchema: z.ZodType<OverlayPayload> = z.object({
  kind: z.enum(BELL_EVENT_KINDS),
  event_key: z.string().min(1),
  label: z.string(),
  next_at: timeSchema.nullable(),
  next_label: z.string().nullable(),
  health_hint: z.string().nullable(),
  auto_close_sec: z.number().int().min(0).max(60),
  skippable: z.boolean(),
  rest_minutes: z.number().int().min(0).nullable(),
});

/** Rust `CommandError`；`details` 在 None 时省略。 */
export const commandErrorSchema: z.ZodType<CommandError> = z.object({
  code: z.enum(ERROR_CODES),
  message: z.string(),
  details: z.string().optional(),
});

/** Rust `TickPayload`（runtime://tick）。 */
export const tickPayloadSchema: z.ZodType<TickPayload> = z.object({
  status: z.enum(RUNTIME_STATUSES),
  enabled: z.boolean(),
  paused: z.boolean(),
  next_event: nextEventSchema.nullable(),
  seconds_until: z.number().int().nullable(),
  server_date: dateSchema,
  server_time: timeSecondsSchema,
});

/** Rust `TimelinePayload`（runtime://timeline）。 */
export const timelinePayloadSchema: z.ZodType<TimelinePayload> = z.object({
  date: dateSchema,
  mode: z.enum(ACTIVE_MODES),
  events: z.array(timelineEventSchema),
});

/** Rust `ConfigChangedPayload`（config://changed）。 */
export const configChangedPayloadSchema: z.ZodType<ConfigChangedPayload> =
  z.object({
    config: appConfigSchema,
    source: z.enum(CONFIG_CHANGE_SOURCES),
  });

/** Rust `BellRingingPayload`（bell://ringing）。 */
export const bellRingingPayloadSchema: z.ZodType<BellRingingPayload> = z.object({
  event: bellEventSchema,
  fired_at: timeSecondsSchema,
});

/** Rust `OverlayDismissedPayload`（overlay://dismissed）。 */
export const overlayDismissedPayloadSchema: z.ZodType<OverlayDismissedPayload> =
  z.object({
    reason: z.enum(OVERLAY_DISMISS_REASONS),
    event_key: z.string().nullable(),
  });

/** Rust `BootstrapPayload`（bootstrap 命令返回值）。 */
export const bootstrapPayloadSchema: z.ZodType<BootstrapPayload> = z.object({
  config: appConfigSchema,
  runtime: runtimeSnapshotSchema,
  version: z.string().min(1),
  data_dir: z.string().min(1),
});
