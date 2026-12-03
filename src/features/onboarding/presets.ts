/**
 * 首次向导预设（S6-a1）。
 *
 * 参数严格按 `PROJECT_PLAN.md` 5.9 节：
 * - 学生课表：固定课表，08:00–11:30，45/10，4 节；
 * - 工作节奏：固定课表，上午/下午两段，50/10；
 * - 番茄专注：间隔模式，25/5，09:00–12:00；
 * - 自定义：保留当前课表/间隔配置。
 *
 * 所有构造都返回新的对象，不修改传入的 `base` 配置。
 */

import type {
  ActiveMode,
  AppConfig,
  IntervalPlan,
  Period,
  ScheduleValidity,
  TimetablePlan,
  Weekdays,
} from "../../lib/types";

export const PRESET_KEYS = ["student", "work", "pomodoro", "custom"] as const;
export type PresetKey = (typeof PRESET_KEYS)[number];

/** 周一至周五生效；与 Rust `default_weekdays()` 一致。 */
const MON_FRI: Weekdays = [true, true, true, true, true, false, false];

function defaultValidity(): ScheduleValidity {
  return {
    weekdays: [...MON_FRI] as Weekdays,
    start_date: null,
    end_date: null,
    skip_dates: [],
  };
}

function clonePeriod(period: Period): Period {
  return { ...period };
}

/** 学生课表：08:00–11:30，4 节，45 分钟上课 / 10 分钟课间。 */
export const STUDENT_PERIODS: Period[] = [
  {
    id: "period-1",
    name: "第 1 节",
    start: "08:00",
    end: "08:45",
    start_sound_id: null,
    end_sound_id: null,
  },
  {
    id: "period-2",
    name: "第 2 节",
    start: "08:55",
    end: "09:40",
    start_sound_id: null,
    end_sound_id: null,
  },
  {
    id: "period-3",
    name: "第 3 节",
    start: "09:50",
    end: "10:35",
    start_sound_id: null,
    end_sound_id: null,
  },
  {
    id: "period-4",
    name: "第 4 节",
    start: "10:45",
    end: "11:30",
    start_sound_id: null,
    end_sound_id: null,
  },
];

/**
 * 工作节奏：上午 09:00–11:50、下午 14:00–16:50。
 *
 * PROJECT_PLAN 只规定“上午/下午两段、50/10”，未冻结具体起止；这里各排 3 节，
 * 保持与课间铃一致的 50 分钟工作 + 10 分钟休息节奏。
 */
export const WORK_PERIODS: Period[] = [
  {
    id: "work-am-1",
    name: "上午专注 1",
    start: "09:00",
    end: "09:50",
    start_sound_id: null,
    end_sound_id: null,
  },
  {
    id: "work-am-2",
    name: "上午专注 2",
    start: "10:00",
    end: "10:50",
    start_sound_id: null,
    end_sound_id: null,
  },
  {
    id: "work-am-3",
    name: "上午专注 3",
    start: "11:00",
    end: "11:50",
    start_sound_id: null,
    end_sound_id: null,
  },
  {
    id: "work-pm-1",
    name: "下午专注 1",
    start: "14:00",
    end: "14:50",
    start_sound_id: null,
    end_sound_id: null,
  },
  {
    id: "work-pm-2",
    name: "下午专注 2",
    start: "15:00",
    end: "15:50",
    start_sound_id: null,
    end_sound_id: null,
  },
  {
    id: "work-pm-3",
    name: "下午专注 3",
    start: "16:00",
    end: "16:50",
    start_sound_id: null,
    end_sound_id: null,
  },
];

/** 番茄专注：间隔模式 25/5，09:00–12:00。 */
const POMODORO_INTERVAL: IntervalPlan = {
  validity: defaultValidity(),
  work_min: 25,
  break_min: 5,
  start_time: "09:00",
  end_time: "12:00",
  start_sound_id: null,
  break_sound_id: null,
  resume_sound_id: null,
};

export interface PresetOption {
  key: PresetKey;
  title: string;
  mode: ActiveMode;
  description: string;
  /** 完成设置后仪表盘会使用的摘要，便于用户确认。 */
  summary: string;
}

export const PRESET_OPTIONS: PresetOption[] = [
  {
    key: "student",
    title: "学生课表",
    mode: "timetable",
    description: "08:00–11:30 · 4 节 · 45 分钟上课 / 10 分钟课间",
    summary: "周一至周五 08:00–11:30，共 4 节",
  },
  {
    key: "work",
    title: "工作节奏",
    mode: "timetable",
    description: "上午 09:00–11:50、下午 14:00–16:50 · 50/10",
    summary: "周一至周五上午/下午两段，共 6 节",
  },
  {
    key: "pomodoro",
    title: "番茄专注",
    mode: "interval",
    description: "间隔模式 · 25 分钟专注 / 5 分钟休息 · 09:00–12:00",
    summary: "周一至周五 09:00–12:00 循环专注与休息",
  },
  {
    key: "custom",
    title: "自定义",
    mode: "timetable",
    description: "保留当前课表/间隔，完成后到相应页面调整",
    summary: "使用当前配置，完成后可继续编辑",
  },
];

export interface PresetPlans {
  active_mode: ActiveMode;
  timetable: TimetablePlan;
  interval: IntervalPlan;
}

/** 按预设生成课表/间隔计划；不修改 `base`。 */
export function resolvePreset(key: PresetKey, base: AppConfig): PresetPlans {
  switch (key) {
    case "student":
      return {
        active_mode: "timetable",
        timetable: {
          name: "上学日",
          validity: defaultValidity(),
          periods: STUDENT_PERIODS.map(clonePeriod),
        },
        interval: { ...base.interval },
      };
    case "work":
      return {
        active_mode: "timetable",
        timetable: {
          name: "工作节奏",
          validity: defaultValidity(),
          periods: WORK_PERIODS.map(clonePeriod),
        },
        interval: { ...base.interval },
      };
    case "pomodoro":
      return {
        active_mode: "interval",
        timetable: { ...base.timetable, periods: base.timetable.periods.map(clonePeriod) },
        interval: { ...POMODORO_INTERVAL, validity: defaultValidity() },
      };
    case "custom":
      return {
        active_mode: base.active_mode,
        timetable: { ...base.timetable, periods: base.timetable.periods.map(clonePeriod) },
        interval: { ...base.interval },
      };
  }
}

export interface OnboardingChoices {
  base: AppConfig;
  preset: PresetKey;
  /** 默认铃声 id；必须是内置或自定义铃声，不能是 `silent`。 */
  soundId: string;
  /** 0–100 */
  volume: number;
  notificationsEnabled: boolean;
  /** 全屏提醒默认关闭。 */
  overlayEnabled: boolean;
  autostart: boolean;
  startMinimized: boolean;
}

function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) {
    return 70;
  }
  return Math.min(100, Math.max(0, Math.round(volume)));
}

/**
 * 生成向导完成后的完整配置：应用预设与声音/提醒/启动选项，
 * 并写入 `first_run_completed=true` 让调度器开始工作。
 */
export function buildOnboardingConfig(choices: OnboardingChoices): AppConfig {
  const plans = resolvePreset(choices.preset, choices.base);
  const overlayEvents = choices.overlayEnabled
    ? { class_start: false, class_end: true, break_start: true, break_end: false, focus_start: false, transition: false }
    : { class_start: false, class_end: false, break_start: false, break_end: false, focus_start: false, transition: false };

  return {
    ...choices.base,
    active_mode: plans.active_mode,
    timetable: plans.timetable,
    interval: plans.interval,
    enabled: true,
    first_run_completed: true,
    sound: {
      ...choices.base.sound,
      default_sound_id: choices.soundId,
      master_volume: clampVolume(choices.volume),
    },
    notifications: {
      ...choices.base.notifications,
      enabled: choices.notificationsEnabled,
    },
    overlay: {
      ...choices.base.overlay,
      enabled: choices.overlayEnabled,
      ...overlayEvents,
    },
    general: {
      ...choices.base.general,
      autostart: choices.autostart,
      start_minimized: choices.startMinimized,
    },
  };
}

/**
 * 跳过向导时的安全默认值：总开关开启、仅铃声 + 通知、全屏关闭、自启关闭。
 * 保留当前课表/间隔，不覆盖用户可能已有的配置。
 */
export function buildSafeConfig(base: AppConfig): AppConfig {
  return {
    ...base,
    enabled: true,
    first_run_completed: true,
    notifications: { ...base.notifications, enabled: true },
    overlay: {
      ...base.overlay,
      enabled: false,
      class_start: false,
      class_end: false,
      break_start: false,
      break_end: false,
      focus_start: false,
      transition: false,
    },
    general: {
      ...base.general,
      autostart: false,
      start_minimized: false,
    },
  };
}
