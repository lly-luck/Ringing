/**
 * 设置页的纯数据模型（S6-a5）。
 *
 * - 设置页只编辑 `general` / `notifications` / `overlay` 以及两种时间模式的
 *   `validity`；保存时把这些字段合并回最新配置，避免覆盖其他页面正在修改的
 *   课表课程、铃声库等数据。
 * - 所有函数不修改传入对象，便于在 React 草稿与 store 快照之间安全切换。
 */

import type {
  AppConfig,
  BellEventKind,
  GeneralSettings,
  NotificationSettings,
  OverlaySettings,
  Period,
  ScheduleValidity,
  Weekdays,
} from "../../lib/types";
import { DEFAULT_SOUND_ID } from "../../lib/types";

/** 设置页可编辑的时间表字段。 */
export interface SettingsDraft {
  general: GeneralSettings;
  notifications: NotificationSettings;
  overlay: OverlaySettings;
  timetableValidity: ScheduleValidity;
  intervalValidity: ScheduleValidity;
}

export type SettingsIssueField =
  | "timetable_weekdays"
  | "timetable_range"
  | "interval_weekdays"
  | "interval_range"
  | "overlay_auto_close"
  | "overlay_max_rest";

export interface SettingsIssue {
  field: SettingsIssueField;
  message: string;
}

export interface SettingsValidation {
  valid: boolean;
  issues: SettingsIssue[];
}

/** 设置页通知/全屏共用的 6 种事件类型，顺序与 `BELL_EVENT_KINDS` 一致。 */
export const SETTINGS_EVENT_KINDS: readonly BellEventKind[] = [
  "class_start",
  "class_end",
  "break_start",
  "break_end",
  "focus_start",
  "transition",
];

/** 周一至周五生效；与 Rust `default_weekdays()` 一致。 */
export const DEFAULT_WEEKDAYS: Weekdays = [true, true, true, true, true, false, false];

/** Rust `default_periods()` 的前端副本；用于「恢复默认设置」。 */
export const DEFAULT_PERIODS: Period[] = [
  { id: "period-1", name: "第 1 节", start: "08:00", end: "08:45", start_sound_id: null, end_sound_id: null },
  { id: "period-2", name: "第 2 节", start: "08:55", end: "09:40", start_sound_id: null, end_sound_id: null },
  { id: "period-3", name: "第 3 节", start: "09:50", end: "10:35", start_sound_id: null, end_sound_id: null },
  { id: "period-4", name: "第 4 节", start: "10:45", end: "11:30", start_sound_id: null, end_sound_id: null },
];

export function cloneValidity(validity: ScheduleValidity): ScheduleValidity {
  return {
    weekdays: [...validity.weekdays] as Weekdays,
    start_date: validity.start_date,
    end_date: validity.end_date,
    skip_dates: [...validity.skip_dates],
  };
}

/** 从已保存配置生成页面草稿（深拷贝可变字段）。 */
export function draftFromConfig(config: AppConfig): SettingsDraft {
  return {
    general: { ...config.general },
    notifications: { ...config.notifications },
    overlay: { ...config.overlay },
    timetableValidity: cloneValidity(config.timetable.validity),
    intervalValidity: cloneValidity(config.interval.validity),
  };
}

/**
 * 把草稿合并回最新配置。
 *
 * 只覆盖设置页负责的字段，保留调用方传入配置中的课程、间隔参数、铃声等，
 * 避免保存设置时用旧快照覆盖其他页面的改动。
 */
export function mergeDraft(config: AppConfig, draft: SettingsDraft): AppConfig {
  return {
    ...config,
    general: { ...draft.general },
    notifications: { ...draft.notifications },
    overlay: { ...draft.overlay },
    timetable: { ...config.timetable, validity: cloneValidity(draft.timetableValidity) },
    interval: { ...config.interval, validity: cloneValidity(draft.intervalValidity) },
  };
}

/** 稳定序列化草稿，用于「是否有未保存改动」比较。 */
export function serializeDraft(draft: SettingsDraft): string {
  return JSON.stringify({
    general: {
      autostart: draft.general.autostart,
      start_minimized: draft.general.start_minimized,
      close_to_tray: draft.general.close_to_tray,
      theme: draft.general.theme,
      language: draft.general.language,
    },
    notifications: {
      enabled: draft.notifications.enabled,
      class_start: draft.notifications.class_start,
      class_end: draft.notifications.class_end,
      break_start: draft.notifications.break_start,
      break_end: draft.notifications.break_end,
      focus_start: draft.notifications.focus_start,
      transition: draft.notifications.transition,
    },
    overlay: {
      enabled: draft.overlay.enabled,
      class_start: draft.overlay.class_start,
      class_end: draft.overlay.class_end,
      break_start: draft.overlay.break_start,
      break_end: draft.overlay.break_end,
      focus_start: draft.overlay.focus_start,
      transition: draft.overlay.transition,
      auto_close_sec: draft.overlay.auto_close_sec,
      health_hints: draft.overlay.health_hints,
      max_rest_overlay_min: draft.overlay.max_rest_overlay_min,
      display: draft.overlay.display,
    },
    timetableValidity: {
      weekdays: draft.timetableValidity.weekdays,
      start_date: draft.timetableValidity.start_date,
      end_date: draft.timetableValidity.end_date,
      skip_dates: draft.timetableValidity.skip_dates,
    },
    intervalValidity: {
      weekdays: draft.intervalValidity.weekdays,
      start_date: draft.intervalValidity.start_date,
      end_date: draft.intervalValidity.end_date,
      skip_dates: draft.intervalValidity.skip_dates,
    },
  });
}

/** 星期布尔数组 → 选中索引（0 = 周一）。 */
export function weekdaysToIndexes(weekdays: Weekdays): number[] {
  return weekdays
    .map((enabled, index) => (enabled ? index : -1))
    .filter((index) => index >= 0);
}

/** 选中索引 → 星期布尔数组。 */
export function indexesToWeekdays(indexes: readonly number[]): Weekdays {
  const selected = new Set(indexes);
  return [
    selected.has(0),
    selected.has(1),
    selected.has(2),
    selected.has(3),
    selected.has(4),
    selected.has(5),
    selected.has(6),
  ];
}

/** 把输入值夹到整数区间；空值/非法值回退到默认值。 */
export function clampInteger(
  value: number | null | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function clampAutoCloseSec(value: number | null | undefined): number {
  return clampInteger(value, 0, 60, 10);
}

export function clampMaxRestOverlayMin(value: number | null | undefined): number {
  return clampInteger(value, 1, 1440, 60);
}

function isValidRange(validity: ScheduleValidity): boolean {
  if (!validity.start_date || !validity.end_date) {
    return true;
  }
  return validity.start_date <= validity.end_date;
}

function hasWeekday(validity: ScheduleValidity): boolean {
  return validity.weekdays.some(Boolean);
}

/** 保存前的前端校验；错误随字段返回，页面据此展示并禁用保存。 */
export function validateDraft(draft: SettingsDraft): SettingsValidation {
  const issues: SettingsIssue[] = [];

  if (!hasWeekday(draft.timetableValidity)) {
    issues.push({
      field: "timetable_weekdays",
      message: "固定课表：至少选择一个生效星期",
    });
  }
  if (!isValidRange(draft.timetableValidity)) {
    issues.push({
      field: "timetable_range",
      message: "固定课表：开始日期不能晚于结束日期",
    });
  }
  if (!hasWeekday(draft.intervalValidity)) {
    issues.push({
      field: "interval_weekdays",
      message: "间隔模式：至少选择一个生效星期",
    });
  }
  if (!isValidRange(draft.intervalValidity)) {
    issues.push({
      field: "interval_range",
      message: "间隔模式：开始日期不能晚于结束日期",
    });
  }
  if (
    !Number.isInteger(draft.overlay.auto_close_sec) ||
    draft.overlay.auto_close_sec < 0 ||
    draft.overlay.auto_close_sec > 60
  ) {
    issues.push({
      field: "overlay_auto_close",
      message: "自动关闭秒数必须在 0–60 之间",
    });
  }
  if (
    !Number.isInteger(draft.overlay.max_rest_overlay_min) ||
    draft.overlay.max_rest_overlay_min < 1 ||
    draft.overlay.max_rest_overlay_min > 1440
  ) {
    issues.push({
      field: "overlay_max_rest",
      message: "长时间休息阈值必须在 1–1440 分钟之间",
    });
  }

  return { valid: issues.length === 0, issues };
}

/** 取某个字段的错误信息，供 `FormFieldError` 使用。 */
export function issueMessage(
  validation: SettingsValidation,
  field: SettingsIssueField,
): string | undefined {
  return validation.issues.find((issue) => issue.field === field)?.message;
}

/**
 * 恢复默认设置。
 *
 * 与 Rust `Default for AppConfig` 一致，但保留两项用户数据：
 * - `first_run_completed=true`：避免重置后又被送回首次向导；
 * - 自定义铃声条目 `sound.sounds`：音频文件仍在数据目录，保留条目以免孤立文件。
 */
export function buildDefaultConfig(base: AppConfig): AppConfig {
  return {
    schema_version: base.schema_version,
    enabled: true,
    active_mode: "timetable",
    first_run_completed: true,
    timetable: {
      name: "上学日",
      validity: {
        weekdays: [...DEFAULT_WEEKDAYS] as Weekdays,
        start_date: null,
        end_date: null,
        skip_dates: [],
      },
      periods: DEFAULT_PERIODS.map((period) => ({ ...period })),
    },
    interval: {
      validity: {
        weekdays: [...DEFAULT_WEEKDAYS] as Weekdays,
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
      master_volume: 70,
      default_sound_id: DEFAULT_SOUND_ID,
      ring_duration_sec: 8,
      fade_out_ms: 1000,
      sounds: base.sound.sounds.map((sound) => ({
        ...sound,
        source: { ...sound.source },
      })),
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
      auto_close_sec: 10,
      health_hints: true,
      max_rest_overlay_min: 60,
      display: "primary_only",
    },
    general: {
      autostart: false,
      start_minimized: false,
      close_to_tray: true,
      theme: "system",
      language: "zh-CN",
    },
  };
}
