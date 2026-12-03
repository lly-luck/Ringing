/**
 * 间隔模式的前端本地镜像（S6-a3）。
 *
 * 预览与校验必须与后端保持一致，避免「预览好看、保存被拒」：
 * - 事件生成规则镜像 `src-tauri/src/scheduler/timeline.rs::build_interval_events`
 *   与 `sort_and_dedupe`（契约 1.5）；
 * - 事件上限公式镜像 `src-tauri/src/config/validate.rs::interval_event_count`；
 * - 表单校验复用契约的 zod schema，并补充后端同样会拒绝的跨时段/日期期限/100 事件规则。
 *
 * 这里全部是纯函数，不依赖 Tauri，可用 Vitest 直接覆盖边界。
 */

import dayjs from "dayjs";

import { intervalPlanSchema } from "../../lib/schemas";
import type {
  BellEventKind,
  IntervalPlan,
  ScheduleValidity,
} from "../../lib/types";

/** 契约 1.5：单日事件上限。与 Rust `MAX_EVENTS_PER_DAY` 一致。 */
export const MAX_INTERVAL_EVENTS = 100;

/** 预览事件；与后端 `BellEvent` 的间隔模式部分同构，但不需要日期/通知字段。 */
export interface IntervalPreviewEvent {
  id: string;
  kind: BellEventKind;
  /** 当天分钟数，便于排序与比较。 */
  minutes: number;
  /** `"HH:mm"` */
  at: string;
  label: string;
  sound_id: string | null;
}

export interface IntervalPreview {
  /** 时段/参数是否足以生成时间线。 */
  ok: boolean;
  /** 无法生成时的中文原因。 */
  error: string | null;
  events: IntervalPreviewEvent[];
  /** 专注开始事件的数量（最后一轮即使被时段截断也计入）。 */
  rounds: number;
  /** 落在时段内的专注分钟数（末轮按剩余时间截断）。 */
  focusMinutes: number;
  /** 落在时段内的休息分钟数（末段按剩余时间截断）。 */
  breakMinutes: number;
  /** 去重后的最终事件数。 */
  eventCount: number;
  /** 是否超过 100 事件上限。 */
  exceedsLimit: boolean;
}

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 严格解析 `"HH:mm"` 为当天分钟数；非法返回 null。 */
export function parseHhmm(value: string): number | null {
  const match = TIME_PATTERN.exec(value);
  if (!match) {
    return null;
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 分钟数 → `"HH:mm"`。 */
export function formatHhmm(minutes: number): string {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** 与 Rust `interval_event_count` 完全一致的去重后事件数公式。 */
export function countIntervalEvents(
  startMinutes: number,
  endMinutes: number,
  workMin: number,
  breakMin: number,
): number {
  const span = endMinutes - startMinutes;
  const cycle = workMin + breakMin;
  if (span < 0 || cycle <= 0) {
    return 0;
  }
  const focusStarts = Math.floor(span / cycle) + 1;
  const breakStarts = span < workMin ? 0 : Math.floor((span - workMin) / cycle) + 1;
  return focusStarts + breakStarts;
}

/** 事件类型优先级，数值越小越优先（契约 1.3）；同分钟去重时保留高优先级。 */
const KIND_PRIORITY: Record<BellEventKind, number> = {
  class_start: 0,
  class_end: 1,
  transition: 2,
  focus_start: 3,
  break_start: 4,
  break_end: 5,
};

function emptyPreview(error: string | null): IntervalPreview {
  return {
    ok: false,
    error,
    events: [],
    rounds: 0,
    focusMinutes: 0,
    breakMinutes: 0,
    eventCount: 0,
    exceedsLimit: false,
  };
}

/**
 * 生成间隔模式当天时间线（本地镜像）。
 *
 * 规则（契约 1.5 / 后端 S2-a1）：
 * 1. 从 `start_time` 起：focus → break → resume → 下一轮 focus；
 * 2. 只保留时间点 `<= end_time` 的事件；
 * 3. `break_end` 与下一轮 `focus_start` 同分钟时只保留 `focus_start`；
 * 4. 单日去重后事件数 > 100 视为超限。
 */
export function buildIntervalPreview(plan: IntervalPlan): IntervalPreview {
  if (!Number.isInteger(plan.work_min) || plan.work_min < 1 || plan.work_min > 180) {
    return emptyPreview("专注时长需为 1–180 分钟的整数");
  }
  if (!Number.isInteger(plan.break_min) || plan.break_min < 1 || plan.break_min > 60) {
    return emptyPreview("休息时长需为 1–60 分钟的整数");
  }

  const start = parseHhmm(plan.start_time);
  const end = parseHhmm(plan.end_time);
  if (start === null) {
    return emptyPreview("开始时间格式应为 HH:mm");
  }
  if (end === null) {
    return emptyPreview("结束时间格式应为 HH:mm");
  }
  if (end <= start) {
    return emptyPreview("结束时间必须晚于开始时间（v0.1 不支持跨午夜）");
  }

  // 与后端一致的原始事件（未去重）。
  const raw: Array<Omit<IntervalPreviewEvent, "at">> = [];
  let round = 1;
  let current = start;
  // work/break 均 >= 1，cycle >= 2，循环必然推进；单日最多约 1440 个时间点。
  while (current <= end) {
    raw.push({
      id: `interval:focus:${round}`,
      kind: "focus_start",
      minutes: current,
      label: `专注 · 第 ${round} 轮`,
      sound_id: plan.start_sound_id,
    });

    const breakStart = current + plan.work_min;
    if (breakStart > end) {
      break;
    }
    raw.push({
      id: `interval:break:${round}`,
      kind: "break_start",
      minutes: breakStart,
      label: `休息 · 第 ${round} 轮`,
      sound_id: plan.break_sound_id,
    });

    const breakEnd = breakStart + plan.break_min;
    if (breakEnd > end) {
      break;
    }
    raw.push({
      id: `interval:resume:${round}`,
      kind: "break_end",
      minutes: breakEnd,
      label: `继续专注 · 第 ${round} 轮`,
      sound_id: plan.resume_sound_id,
    });

    current = breakEnd;
    round += 1;
  }

  raw.sort((a, b) => a.minutes - b.minutes || KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind]);

  const events: IntervalPreviewEvent[] = [];
  for (const event of raw) {
    const previous = events[events.length - 1];
    if (previous && previous.minutes === event.minutes) {
      continue;
    }
    events.push({ ...event, at: formatHhmm(event.minutes) });
  }

  let focusMinutes = 0;
  let breakMinutes = 0;
  let rounds = 0;
  for (const event of events) {
    const remaining = end - event.minutes;
    if (event.kind === "focus_start") {
      rounds += 1;
      focusMinutes += Math.min(plan.work_min, remaining);
    } else if (event.kind === "break_start") {
      breakMinutes += Math.min(plan.break_min, remaining);
    }
  }

  const eventCount = events.length;
  return {
    ok: true,
    error: null,
    events,
    rounds,
    focusMinutes,
    breakMinutes,
    eventCount,
    exceedsLimit: eventCount > MAX_INTERVAL_EVENTS,
  };
}

/** 表单校验结果的字段键；`_form` 表示无法归到具体字段的问题。 */
export type IntervalFieldKey =
  | "_form"
  | "work_min"
  | "break_min"
  | "start_time"
  | "end_time"
  | "validity.weekdays"
  | "validity.start_date"
  | "validity.end_date"
  | "validity.skip_dates";

export interface IntervalValidationResult {
  ok: boolean;
  fieldErrors: Partial<Record<IntervalFieldKey, string>>;
  /** 去重后的全部错误信息，用于顶部汇总提示。 */
  messages: string[];
}

/** 表单 zod schema：契约 schema + 后端同样会拒绝的跨时段/日期期限/100 事件规则。 */
export const intervalDraftSchema = intervalPlanSchema.superRefine((plan, ctx) => {
  const start = parseHhmm(plan.start_time);
  const end = parseHhmm(plan.end_time);
  const workValid = Number.isInteger(plan.work_min) && plan.work_min >= 1 && plan.work_min <= 180;
  const breakValid =
    Number.isInteger(plan.break_min) && plan.break_min >= 1 && plan.break_min <= 60;

  if (start !== null && end !== null) {
    if (end <= start) {
      ctx.addIssue({
        code: "custom",
        path: ["end_time"],
        message: "结束时间必须晚于开始时间（v0.1 不支持跨午夜）",
      });
    } else if (workValid && breakValid) {
      const count = countIntervalEvents(start, end, plan.work_min, plan.break_min);
      if (count > MAX_INTERVAL_EVENTS) {
        ctx.addIssue({
          code: "custom",
          path: ["end_time"],
          message: `单日事件数 ${count} 超过上限 ${MAX_INTERVAL_EVENTS}，请缩短时段或增大专注/休息时长`,
        });
      }
    }
  }

  const { start_date, end_date } = plan.validity;
  if (start_date && end_date && start_date > end_date) {
    ctx.addIssue({
      code: "custom",
      path: ["validity", "end_date"],
      message: "结束日期不能早于开始日期",
    });
  }
});

/** 校验完整的间隔表单；错误按字段归并，供 `FormFieldError` 展示。 */
export function validateIntervalPlan(plan: IntervalPlan): IntervalValidationResult {
  const result = intervalDraftSchema.safeParse(plan);
  if (result.success) {
    return { ok: true, fieldErrors: {}, messages: [] };
  }

  const fieldErrors: Partial<Record<IntervalFieldKey, string>> = {};
  const messages: string[] = [];
  for (const issue of result.error.issues) {
    const key = (issue.path.join(".") || "_form") as IntervalFieldKey;
    if (!fieldErrors[key]) {
      fieldErrors[key] = issue.message;
    }
    if (!messages.includes(issue.message)) {
      messages.push(issue.message);
    }
  }
  return { ok: false, fieldErrors, messages };
}

/** 某天是否落在生效规则内（星期 + 日期期限 + 跳过日期，含起止当天）。 */
export function isDateActive(validity: ScheduleValidity, date: string): boolean {
  const weekdayIndex = (dayjs(date).day() + 6) % 7;
  if (!validity.weekdays[weekdayIndex]) {
    return false;
  }
  if (validity.start_date && date < validity.start_date) {
    return false;
  }
  if (validity.end_date && date > validity.end_date) {
    return false;
  }
  return !validity.skip_dates.includes(date);
}

/** 分钟数 → `"X 小时 Y 分钟"`；用于预览统计。 */
export function formatDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) {
    return `${rest} 分钟`;
  }
  if (rest === 0) {
    return `${hours} 小时`;
  }
  return `${hours} 小时 ${rest} 分钟`;
}
