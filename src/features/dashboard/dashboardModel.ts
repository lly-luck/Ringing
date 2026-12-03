/**
 * 仪表盘纯函数（S6-a1）。
 *
 * 只做展示推导：不读取全局状态、不发命令、不依赖 Tauri，便于单元测试。
 */

import { WEEKDAY_LABELS, eventKindLabel, formatDateLabel } from "../../lib/format";
import type {
  AppConfig,
  NextEvent,
  RuntimeStatus,
  ScheduleValidity,
  TimelineEvent,
} from "../../lib/types";

/** 内置健康提示；按 30 秒轮换，来自 PROJECT_PLAN 5.6。 */
export const HEALTH_HINTS = [
  "远眺 20 秒，让眼睛离开屏幕。",
  "起身走动一下，活动筋骨。",
  "喝口水，补充水分。",
  "做一组肩颈拉伸，放松肌肉。",
  "深呼吸几次，让大脑放空。",
] as const;

/** `"HH:mm"` / `"HH:mm:ss"` → 当天秒数；非法值返回 null。 */
export function parseClock(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] ? Number(match[3]) : 0;
  if (hours > 23 || minutes > 59 || seconds > 59) {
    return null;
  }
  return hours * 3600 + minutes * 60 + seconds;
}

function parseDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return null;
  }
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 0 = 周一 … 6 = 周日；非法日期返回 null。 */
export function weekdayIndex(date: string | null | undefined): number | null {
  if (!date) {
    return null;
  }
  const parsed = parseDate(date);
  if (!parsed) {
    return null;
  }
  return (parsed.getDay() + 6) % 7;
}

/**
 * 今天为什么“未生效”；有效时返回 null。
 * 顺序：星期 → 跳过日期 → 开始日期 → 结束日期。
 */
export function describeDayReason(
  validity: ScheduleValidity | null | undefined,
  date: string | null | undefined,
): string | null {
  if (!validity || !date) {
    return null;
  }
  const index = weekdayIndex(date);
  if (index !== null && !validity.weekdays[index]) {
    return `今天是${WEEKDAY_LABELS[index]}，不在生效星期内。`;
  }
  if (validity.skip_dates.includes(date)) {
    return "今天在跳过日期中。";
  }
  if (validity.start_date && date < validity.start_date) {
    return `今天早于生效开始日期（${formatDateLabel(validity.start_date)}）。`;
  }
  if (validity.end_date && date > validity.end_date) {
    return `今天晚于生效结束日期（${formatDateLabel(validity.end_date)}）。`;
  }
  return null;
}

/** 当前生效模式的日期规则说明；未生效时返回原因。 */
export function describeInactiveReason(
  config: AppConfig | null,
  date: string | null | undefined,
): string {
  if (!config) {
    return "配置尚未加载。";
  }
  const plan = config.active_mode === "timetable" ? config.timetable : config.interval;
  const reason = describeDayReason(plan.validity, date);
  if (reason) {
    return reason;
  }
  return "今天的时间表没有可触发的事件，请检查配置。";
}

/** 配置是否缺少可调度内容；正常返回 null。 */
export function describeConfigProblem(config: AppConfig | null): string | null {
  if (!config) {
    return "配置尚未加载。";
  }
  if (config.active_mode === "timetable") {
    if (config.timetable.periods.length === 0) {
      return "课表还没有课程。";
    }
    return null;
  }
  const start = parseClock(config.interval.start_time);
  const end = parseClock(config.interval.end_time);
  if (start === null || end === null || end <= start) {
    return "间隔时段的结束时间早于或等于开始时间。";
  }
  if (config.interval.work_min < 1 || config.interval.break_min < 1) {
    return "专注/休息时长必须大于 0 分钟。";
  }
  if (config.interval.work_min * 60 > end - start) {
    return "每日时段不足以容纳一个完整的专注循环。";
  }
  return null;
}

function formatRemaining(seconds: number): string {
  if (seconds <= 0) {
    return "即将结束";
  }
  const minutes = Math.ceil(seconds / 60);
  return `约 ${minutes} 分钟`;
}

export interface CurrentNextInfo {
  /** 当前正在进行的课程/专注/休息；无法判断时为 null。 */
  current: string | null;
  /** 下一节/下一段；无法判断时为 null。 */
  next: string | null;
}

function nextEventText(nextEvent: NextEvent | null, today: string | null): string | null {
  if (!nextEvent) {
    return null;
  }
  const day = today && nextEvent.date !== today ? `${formatDateLabel(nextEvent.date)} ` : "";
  return `下一铃：${eventKindLabel(nextEvent.kind)} · ${nextEvent.label}（${day}${nextEvent.at}）`;
}

/**
 * 推导“当前/下一节”。后端 `runtime://tick` 提供服务器时间，避免使用浏览器本地时钟。
 * 时间不可用时退化为只显示下一铃。
 */
export function describeCurrentNext(
  config: AppConfig | null,
  serverDate: string | null,
  serverTime: string | null,
  nextEvent: NextEvent | null,
): CurrentNextInfo {
  const fallbackNext = nextEventText(nextEvent, serverDate);
  const now = parseClock(serverTime);
  if (!config || now === null) {
    return { current: null, next: fallbackNext };
  }

  if (config.active_mode === "timetable") {
    const periods = [...config.timetable.periods]
      .map((period) => ({
        ...period,
        startSeconds: parseClock(period.start),
        endSeconds: parseClock(period.end),
      }))
      .filter(
        (period): period is typeof period & { startSeconds: number; endSeconds: number } =>
          period.startSeconds !== null && period.endSeconds !== null,
      )
      .sort((a, b) => a.startSeconds - b.startSeconds);

    if (periods.length === 0) {
      return { current: null, next: fallbackNext };
    }

    const active = periods.find(
      (period) => now >= period.startSeconds && now < period.endSeconds,
    );
    const upcoming = periods.find((period) => period.startSeconds > now);

    let current: string | null = null;
    if (active) {
      current = `当前：${active.name}（${active.start}–${active.end}）`;
    } else if (now < periods[0].startSeconds) {
      current = `当前：尚未开始（第一节 ${periods[0].start}）`;
    } else if (now >= periods[periods.length - 1].endSeconds) {
      current = "当前：今日课程已结束";
    } else {
      current = "当前：课间休息";
    }

    const next = upcoming
      ? `下一节：${upcoming.name}（${upcoming.start}）`
      : nextEventText(nextEvent, serverDate) ?? "今天课程已结束，明天按课表继续。";

    return { current, next };
  }

  const start = parseClock(config.interval.start_time);
  const end = parseClock(config.interval.end_time);
  if (start === null || end === null || end <= start) {
    return { current: null, next: fallbackNext };
  }

  if (now < start) {
    return {
      current: `当前：间隔时段未开始（${config.interval.start_time} 开始）`,
      next: nextEventText(nextEvent, serverDate) ?? `下一铃：专注开始 ${config.interval.start_time}`,
    };
  }
  if (now >= end) {
    return {
      current: "当前：今日间隔时段已结束",
      next: nextEventText(nextEvent, serverDate) ?? "今天已结束，明天按间隔计划继续。",
    };
  }

  const workSeconds = config.interval.work_min * 60;
  const breakSeconds = config.interval.break_min * 60;
  const cycleSeconds = workSeconds + breakSeconds;
  const elapsed = now - start;
  const round = Math.floor(elapsed / cycleSeconds) + 1;
  const offset = elapsed % cycleSeconds;
  const cycleStart = start + (round - 1) * cycleSeconds;

  let current: string;
  if (offset < workSeconds) {
    const segmentEnd = Math.min(cycleStart + workSeconds, end);
    current = `当前：专注中 · 第 ${round} 轮（剩 ${formatRemaining(segmentEnd - now)}）`;
  } else {
    const segmentEnd = Math.min(cycleStart + cycleSeconds, end);
    current = `当前：休息中（剩 ${formatRemaining(segmentEnd - now)}）`;
  }

  return { current, next: nextEventText(nextEvent, serverDate) };
}

/** 按服务器时间每 30 秒轮换健康提示；时间不可用时取第一条。 */
export function pickHealthHint(serverTime: string | null): string {
  const seconds = parseClock(serverTime);
  if (seconds === null) {
    return HEALTH_HINTS[0];
  }
  return HEALTH_HINTS[Math.floor(seconds / 30) % HEALTH_HINTS.length];
}

/** 时间线状态统计，供标题与空状态使用。 */
export interface TimelineSummary {
  total: number;
  upcoming: number;
  fired: number;
  missed: number;
}

export function summarizeTimeline(timeline: TimelineEvent[]): TimelineSummary {
  return timeline.reduce<TimelineSummary>(
    (summary, event) => {
      summary.total += 1;
      summary[event.status] += 1;
      return summary;
    },
    { total: 0, upcoming: 0, fired: 0, missed: 0 },
  );
}

/** 运行状态是否属于“不会打铃”的受控状态。 */
export function isGatedStatus(status: RuntimeStatus): boolean {
  return status === "disabled" || status === "paused_today" || status === "onboarding";
}
