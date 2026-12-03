/**
 * 课表编辑器纯逻辑（S6-a2）。
 *
 * 本文件不依赖 React / Tauri，便于单元测试：
 * - 方案草稿的类型、模板生成、排序与规范化；
 * - zod + 业务校验（结束晚于开始、课程不重叠、日期期限、跳过日期提示）；
 * - 与后端 `scheduler/timeline.rs` 一致的当天时间线预览（含首尾相接合并）；
 * - 铃声选项合并（`getBuiltinSounds()` + 自定义铃声）与失效铃声提示。
 *
 * 契约字段见 `docs/contracts/v0.1-contract.md`；后端校验是最终权威，这里只做前端预检，
 * 保证非法输入在点击保存前就能得到明确提示。
 */

import { z } from "zod";

import { formatDateLabel, WEEKDAY_LABELS } from "../../lib/format";
import { dateSchema, timeSchema, weekdaysSchema } from "../../lib/schemas";
import {
  DEFAULT_SOUND_ID,
  SILENT_SOUND_ID,
  type BellEventKind,
  type Period,
  type ScheduleValidity,
  type SoundMeta,
  type TimetablePlan,
  type Weekdays,
} from "../../lib/types";

/** 与后端 `config/validate.rs` 的 `MAX_PERIODS` 一致。 */
export const MAX_PERIODS = 64;

/**
 * Ant Design Select 的「默认铃声」选项值。
 *
 * 配置里用 `null` 表示默认铃声，但 Select 对 `null` 的显示不稳定，
 * 因此 UI 内部用这个哨兵值，写入配置前再还原成 `null`。
 */
export const DEFAULT_SOUND_VALUE = "__default__";

/** 内置模板标识。 */
export const TIMETABLE_TEMPLATE_IDS = ["student", "work"] as const;
export type TimetableTemplateId = (typeof TIMETABLE_TEMPLATE_IDS)[number];

export type TimetableDraft = TimetablePlan;

// ---------------------------------------------------------------------------
// 基础时间/日期工具
// ---------------------------------------------------------------------------

/** 严格解析 `"HH:mm"`，返回当天分钟数；非法返回 null。 */
export function parseHhmm(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) {
    return null;
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 分钟数 → `"HH:mm"`，超出 23:59 时截断。 */
export function formatMinutes(minutes: number): string {
  const clamped = Math.min(Math.max(0, Math.round(minutes)), 23 * 60 + 59);
  const hour = Math.floor(clamped / 60);
  const minute = clamped % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** `"HH:mm"` 加分钟数；非法输入原样返回。 */
export function addMinutes(time: string, delta: number): string {
  const minutes = parseHhmm(time);
  if (minutes === null) {
    return time;
  }
  return formatMinutes(minutes + delta);
}

/** `"YYYY-MM-DD"` → 0 = 周一 … 6 = 周日；非法日期返回 null。 */
export function weekdayIndexFromIso(isoDate: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return (date.getUTCDay() + 6) % 7;
}

/** 当天是否生效及原因（用于预览区「今日生效」提示）。 */
export interface DayStatus {
  active: boolean;
  reason: string | null;
  weekdayIndex: number | null;
}

export function describeDayStatus(
  validity: ScheduleValidity,
  isoDate: string,
): DayStatus {
  const weekdayIndex = weekdayIndexFromIso(isoDate);
  if (weekdayIndex === null) {
    return { active: false, reason: "无法识别今天日期", weekdayIndex };
  }
  if (!validity.weekdays[weekdayIndex]) {
    return {
      active: false,
      reason: `今天是${WEEKDAY_LABELS[weekdayIndex]}，未选择该星期生效`,
      weekdayIndex,
    };
  }
  if (validity.start_date && isoDate < validity.start_date) {
    return {
      active: false,
      reason: `未到生效开始日期（${formatDateLabel(validity.start_date)}）`,
      weekdayIndex,
    };
  }
  if (validity.end_date && isoDate > validity.end_date) {
    return {
      active: false,
      reason: `日期期限已于 ${formatDateLabel(validity.end_date)} 结束`,
      weekdayIndex,
    };
  }
  if (validity.skip_dates.includes(isoDate)) {
    return { active: false, reason: "今天在跳过日期中", weekdayIndex };
  }
  return { active: true, reason: null, weekdayIndex };
}

// ---------------------------------------------------------------------------
// 星期转换（Checkbox.Group 使用数字索引）
// ---------------------------------------------------------------------------

/** `Weekdays` → 选中索引数组（0 = 周一）。 */
export function weekdaysToIndices(weekdays: Weekdays): number[] {
  return weekdays.reduce<number[]>((indices, enabled, index) => {
    if (enabled) {
      indices.push(index);
    }
    return indices;
  }, []);
}

/** 选中索引数组 → `Weekdays`，去重并忽略越界值。 */
export function indicesToWeekdays(indices: readonly number[]): Weekdays {
  const days = [false, false, false, false, false, false, false];
  for (const index of indices) {
    if (Number.isInteger(index) && index >= 0 && index < 7) {
      days[index] = true;
    }
  }
  return days as Weekdays;
}

// ---------------------------------------------------------------------------
// 草稿克隆、排序与规范化
// ---------------------------------------------------------------------------

/** 按开始时间排序；相同时按结束时间、id，保证顺序稳定。 */
export function sortPeriods(periods: readonly Period[]): Period[] {
  return [...periods].sort((left, right) => {
    if (left.start !== right.start) {
      return left.start < right.start ? -1 : 1;
    }
    if (left.end !== right.end) {
      return left.end < right.end ? -1 : 1;
    }
    if (left.id === right.id) {
      return 0;
    }
    return left.id < right.id ? -1 : 1;
  });
}

/** 保存前规范化：名称去空格、跳过日期去重升序、课程按时间排序。 */
export function normalizeDraft(draft: TimetableDraft): TimetablePlan {
  return {
    name: draft.name.trim(),
    validity: {
      weekdays: [...draft.validity.weekdays] as Weekdays,
      start_date: draft.validity.start_date || null,
      end_date: draft.validity.end_date || null,
      skip_dates: Array.from(new Set(draft.validity.skip_dates)).sort(),
    },
    periods: sortPeriods(draft.periods).map((period) => ({
      ...period,
      name: period.name.trim(),
    })),
  };
}

/** 从配置深拷贝一份可编辑草稿，避免直接修改 store 对象。 */
export function draftFromPlan(plan: TimetablePlan): TimetableDraft {
  return normalizeDraft(plan);
}

/** 用于「是否有未保存改动」比较的稳定序列化。 */
export function serializePlan(plan: TimetablePlan): string {
  return JSON.stringify(normalizeDraft(plan));
}

export function plansEqual(left: TimetablePlan, right: TimetablePlan): boolean {
  return serializePlan(left) === serializePlan(right);
}

/** 课程 id：优先 uuid v4，浏览器不支持时退回时间戳随机串。 */
export function createPeriodId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `period-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const LAST_MINUTE = 23 * 60 + 59;

export interface PeriodSeed {
  name: string;
  start: string;
  end: string;
}

/** 新增课程的默认时间：接在当天最后一节课之后 5 分钟，时长 45 分钟。 */
export function nextPeriodSeed(periods: readonly Period[]): PeriodSeed {
  const latestEnd = periods.reduce((latest, period) => {
    const end = parseHhmm(period.end);
    return end === null ? latest : Math.max(latest, end);
  }, -1);
  const start = latestEnd < 0 ? 8 * 60 : Math.min(latestEnd + 5, 23 * 60);
  const end = Math.min(start + 45, LAST_MINUTE);
  return {
    name: `第 ${periods.length + 1} 节`,
    start: formatMinutes(start),
    end: formatMinutes(Math.max(end, start + 1)),
  };
}

/**
 * 复制课程的落点：放在当天最后一节课之后 5 分钟，保留原时长。
 *
 * 直接复制到原课程下方会立刻造成重叠；放到末尾可以保证默认不冲突。
 * 当天已无足够时间时返回 null，由调用方提示。
 */
export function copyPeriodSeed(
  source: Period,
  periods: readonly Period[],
): PeriodSeed | null {
  const sourceStart = parseHhmm(source.start);
  const sourceEnd = parseHhmm(source.end);
  const duration =
    sourceStart !== null && sourceEnd !== null && sourceEnd > sourceStart
      ? sourceEnd - sourceStart
      : 45;
  const latestEnd = periods.reduce((latest, period) => {
    const end = parseHhmm(period.end);
    return end === null ? latest : Math.max(latest, end);
  }, -1);
  const start = Math.max(sourceEnd ?? 8 * 60, latestEnd + 5);
  if (start >= LAST_MINUTE) {
    return null;
  }
  const end = Math.min(start + duration, LAST_MINUTE);
  if (end <= start) {
    return null;
  }
  return {
    name: `${source.name.trim() || "课程"}（副本）`,
    start: formatMinutes(start),
    end: formatMinutes(end),
  };
}

// ---------------------------------------------------------------------------
// 模板
// ---------------------------------------------------------------------------

export interface TimetableTemplate {
  id: TimetableTemplateId;
  title: string;
  description: string;
}

export const TIMETABLE_TEMPLATES: readonly TimetableTemplate[] = [
  {
    id: "student",
    title: "学生版",
    description: "08:00 开始，45 分钟一节，课间 10 分钟，共 4 节",
  },
  {
    id: "work",
    title: "工作版",
    description: "上午 / 下午两段，50 分钟一节，课间 10 分钟，共 4 节",
  },
];

export function getTemplate(id: TimetableTemplateId): TimetableTemplate {
  const template = TIMETABLE_TEMPLATES.find((item) => item.id === id);
  if (!template) {
    throw new Error(`未知的课表模板：${id}`);
  }
  return template;
}

/**
 * 生成模板课程。
 *
 * - 学生版：08:00 起，45 分钟一节、课间 10 分钟，共 4 节（08:00–11:30）；
 * - 工作版：上午 09:00–10:50、下午 14:00–15:50，各 2 节，50 分钟一节、课间 10 分钟。
 *
 * 生成的课程可继续编辑；`makeId` 便于测试注入稳定 id。
 */
export function createTemplatePeriods(
  id: TimetableTemplateId,
  makeId: () => string = createPeriodId,
): Period[] {
  if (id === "student") {
    return Array.from({ length: 4 }, (_, index) => {
      const start = addMinutes("08:00", index * 55);
      return {
        id: makeId(),
        name: `第 ${index + 1} 节`,
        start,
        end: addMinutes(start, 45),
        start_sound_id: null,
        end_sound_id: null,
      };
    });
  }

  const slots = [
    ["上午第 1 节", "09:00", "09:50"],
    ["上午第 2 节", "10:00", "10:50"],
    ["下午第 1 节", "14:00", "14:50"],
    ["下午第 2 节", "15:00", "15:50"],
  ] as const;

  return slots.map(([name, start, end]) => ({
    id: makeId(),
    name,
    start,
    end,
    start_sound_id: null,
    end_sound_id: null,
  }));
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

const periodDraftSchema = z.object({
  id: z.string().min(1, "课程 id 不能为空"),
  name: z.string().trim().min(1, "请填写课程名称"),
  start: timeSchema,
  end: timeSchema,
  start_sound_id: z.string().nullable(),
  end_sound_id: z.string().nullable(),
});

/**
 * 表单结构校验：字符串格式、星期至少一天、课程数量、日期期限先后。
 * 跨课程的重叠、结束晚于开始等业务规则在 {@link validateTimetableDraft} 中补充。
 */
export const timetableDraftSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "请填写方案名称")
    .max(40, "方案名称不能超过 40 个字符"),
  validity: z
    .object({
      weekdays: weekdaysSchema,
      start_date: dateSchema.nullable(),
      end_date: dateSchema.nullable(),
      skip_dates: z.array(dateSchema),
    })
    .superRefine((validity, ctx) => {
      if (
        validity.start_date &&
        validity.end_date &&
        validity.start_date > validity.end_date
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["end_date"],
          message: "结束日期不能早于开始日期",
        });
      }
    }),
  periods: z
    .array(periodDraftSchema)
    .min(1, "至少添加一节课")
    .max(MAX_PERIODS, `最多 ${MAX_PERIODS} 节课`),
});

export interface ValidationIssue {
  /** 字段键：`name` / `weekdays` / `start_date` / `end_date` / `skip_dates` / `periods` / `period:<id>:<字段>`。 */
  key: string;
  message: string;
  severity: "error" | "warning";
  periodId?: string;
  relatedPeriodId?: string;
}

export interface PeriodConflict {
  first: Period;
  second: Period;
  message: string;
}

export interface TimetableValidation {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  conflicts: PeriodConflict[];
  /** 有冲突的课程 id（用于高亮表格行）。 */
  conflictPeriodIds: string[];
}

function periodLabel(period: Period): string {
  return period.name.trim() || "未命名课程";
}

/**
 * 完整前端校验。
 *
 * 与后端 `validate_timetable` 保持一致：至少一节课、结束晚于开始、排序后不重叠
 * （首尾相接允许）。跳过日期格式非法会报错；跳过日期不在生效范围内只给警告，
 * 因为后端允许保存且不会产生事件，避免阻断用户先填日期再调整星期的流程。
 */
export function validateTimetableDraft(draft: TimetableDraft): TimetableValidation {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const seen = new Set<string>();

  const pushError = (issue: Omit<ValidationIssue, "severity">) => {
    const signature = `${issue.key}|${issue.message}`;
    if (seen.has(signature)) {
      return;
    }
    seen.add(signature);
    errors.push({ ...issue, severity: "error" });
  };

  const parsed = timetableDraftSchema.safeParse(draft);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path;
      let key = "form";
      let periodId: string | undefined;

      if (path[0] === "validity" && typeof path[1] === "string") {
        key = path[1];
      } else if (path[0] === "periods") {
        if (path.length === 1 || typeof path[1] !== "number") {
          key = "periods";
        } else {
          const period = draft.periods[path[1]];
          const field = typeof path[2] === "string" ? path[2] : "time";
          if (period) {
            periodId = period.id;
            key = `period:${period.id}:${field}`;
          } else {
            key = "periods";
          }
        }
      } else if (typeof path[0] === "string") {
        key = path[0];
      }

      pushError({ key, message: issue.message, periodId });
    }
  }

  const sorted = sortPeriods(draft.periods);

  for (const period of sorted) {
    const start = parseHhmm(period.start);
    const end = parseHhmm(period.end);
    if (start !== null && end !== null && end <= start) {
      pushError({
        key: `period:${period.id}:end`,
        message: "结束时间必须晚于开始时间（v0.1 不支持跨午夜）",
        periodId: period.id,
      });
    }
  }

  const conflicts: PeriodConflict[] = [];
  const conflictIds = new Set<string>();
  for (let left = 0; left < sorted.length; left += 1) {
    for (let right = left + 1; right < sorted.length; right += 1) {
      const first = sorted[left];
      const second = sorted[right];
      const firstStart = parseHhmm(first.start);
      const firstEnd = parseHhmm(first.end);
      const secondStart = parseHhmm(second.start);
      const secondEnd = parseHhmm(second.end);
      if (
        firstStart === null ||
        firstEnd === null ||
        secondStart === null ||
        secondEnd === null
      ) {
        continue;
      }
      // 首尾相接（first.end == second.start）允许并会在时间线中合并。
      if (firstStart < secondEnd && secondStart < firstEnd) {
        conflictIds.add(first.id);
        conflictIds.add(second.id);
        conflicts.push({
          first,
          second,
          message: `「${periodLabel(first)}」${first.start}–${first.end} 与「${periodLabel(second)}」${second.start}–${second.end} 时间重叠`,
        });
      }
    }
  }
  for (const conflict of conflicts) {
    pushError({
      key: "periods:overlap",
      message: conflict.message,
      periodId: conflict.first.id,
      relatedPeriodId: conflict.second.id,
    });
  }

  // 跳过日期不在有效期：允许保存（后端不拒绝），但明确告知不会生效。
  const { weekdays, start_date, end_date, skip_dates } = draft.validity;
  if (
    skip_dates.length > 0 &&
    weekdays.some(Boolean) &&
    (!start_date || !end_date || start_date <= end_date)
  ) {
    const ineffective = skip_dates.filter((date) => {
      const weekdayIndex = weekdayIndexFromIso(date);
      if (weekdayIndex !== null && !weekdays[weekdayIndex]) {
        return true;
      }
      if (start_date && date < start_date) {
        return true;
      }
      if (end_date && date > end_date) {
        return true;
      }
      return false;
    });
    if (ineffective.length > 0) {
      warnings.push({
        key: "skip_dates",
        message: `有 ${ineffective.length} 个跳过日期不在生效范围内，不会产生额外影响：${Array.from(new Set(ineffective)).join("、")}`,
        severity: "warning",
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    conflicts,
    conflictPeriodIds: Array.from(conflictIds),
  };
}

/** 取某字段的第一条错误。 */
export function issueFor(
  issues: readonly ValidationIssue[],
  key: string,
): ValidationIssue | undefined {
  return issues.find((issue) => issue.key === key);
}

/** 取某节课某字段的错误。 */
export function periodIssueFor(
  issues: readonly ValidationIssue[],
  periodId: string,
  field: "name" | "start" | "end" | "time",
): ValidationIssue | undefined {
  return issueFor(issues, `period:${periodId}:${field}`);
}

// ---------------------------------------------------------------------------
// 当天时间线预览（与后端 scheduler/timeline.rs 对齐）
// ---------------------------------------------------------------------------

export interface PreviewEvent {
  id: string;
  kind: BellEventKind;
  /** `"HH:mm"` */
  at: string;
  label: string;
  /** null = 默认铃声；"silent" = 静音 */
  soundId: string | null;
  periodId: string;
  relatedPeriodId?: string;
}

const KIND_PRIORITY: Record<string, number> = {
  class_start: 0,
  class_end: 1,
  transition: 2,
};

/**
 * 生成某天的课表时间线（纯前端，不保存即可预览）。
 *
 * 规则与后端一致：
 * - 按开始时间排序；每节生成上课事件，最后一节生成下课事件；
 * - 相邻课程首尾相接时只生成一个 `transition`，label 为「课间 · A → B」，
 *   铃声取上一节的下课铃；
 * - 同一分钟多个事件按 `class_start > class_end > transition` 保留一个。
 */
export function buildPreviewEvents(periods: readonly Period[]): PreviewEvent[] {
  const sorted = sortPeriods(periods);
  const raw: Array<PreviewEvent & { minute: number }> = [];

  sorted.forEach((period, index) => {
    const start = parseHhmm(period.start);
    const end = parseHhmm(period.end);
    const previous = sorted[index - 1];
    const next = sorted[index + 1];
    const mergedWithPrevious = previous !== undefined && previous.end === period.start;

    if (!mergedWithPrevious && start !== null) {
      raw.push({
        id: `preview:${period.id}:start`,
        kind: "class_start",
        at: period.start,
        label: period.name.trim() || "上课",
        soundId: period.start_sound_id,
        periodId: period.id,
        minute: start,
      });
    }

    if (end === null) {
      return;
    }

    if (next !== undefined && next.start === period.end) {
      raw.push({
        id: `preview:${period.id}:transition`,
        kind: "transition",
        at: period.end,
        label: `课间 · ${periodLabel(period)} → ${periodLabel(next)}`,
        // 契约 1.3：合并事件取「上一节」的下课铃。
        soundId: period.end_sound_id,
        periodId: period.id,
        relatedPeriodId: next.id,
        minute: end,
      });
    } else {
      raw.push({
        id: `preview:${period.id}:end`,
        kind: "class_end",
        at: period.end,
        label: period.name.trim() || "下课",
        soundId: period.end_sound_id,
        periodId: period.id,
        minute: end,
      });
    }
  });

  raw.sort(
    (left, right) =>
      left.minute - right.minute ||
      (KIND_PRIORITY[left.kind] ?? 9) - (KIND_PRIORITY[right.kind] ?? 9),
  );

  const deduped: Array<PreviewEvent & { minute: number }> = [];
  for (const event of raw) {
    const previous = deduped[deduped.length - 1];
    if (previous && previous.minute === event.minute) {
      continue;
    }
    deduped.push(event);
  }

  return deduped.map((event) => ({
    id: event.id,
    kind: event.kind,
    at: event.at,
    label: event.label,
    soundId: event.soundId,
    periodId: event.periodId,
    ...(event.relatedPeriodId ? { relatedPeriodId: event.relatedPeriodId } : {}),
  }));
}

export interface PreviewSummary {
  periodCount: number;
  eventCount: number;
  transitionCount: number;
}

export function summarizePreview(
  periods: readonly Period[],
  events: readonly PreviewEvent[],
): PreviewSummary {
  return {
    periodCount: periods.length,
    eventCount: events.length,
    transitionCount: events.filter((event) => event.kind === "transition").length,
  };
}

// ---------------------------------------------------------------------------
// 铃声选项
// ---------------------------------------------------------------------------

export interface SoundChoice {
  /** Select 值；默认铃声用 {@link DEFAULT_SOUND_VALUE}。 */
  value: string;
  label: string;
  kind: "default" | "silent" | "builtin" | "custom" | "missing";
}

/**
 * 合并内置铃声与自定义铃声，并加上「默认」「静音」。
 *
 * 不要硬编码内置铃声数量或名称：内置列表来自 `ipc.getBuiltinSounds()`，
 * 自定义列表来自 `config.sound.sounds`。
 */
export function buildSoundChoices(
  builtins: readonly SoundMeta[],
  customs: readonly SoundMeta[],
  defaultSoundId: string = DEFAULT_SOUND_ID,
): SoundChoice[] {
  const all = [...builtins, ...customs];
  const defaultSound = all.find((sound) => sound.id === defaultSoundId);
  const choices: SoundChoice[] = [
    {
      value: DEFAULT_SOUND_VALUE,
      label: defaultSound ? `默认（${defaultSound.name || defaultSound.id}）` : "默认",
      kind: "default",
    },
    { value: SILENT_SOUND_ID, label: "静音", kind: "silent" },
  ];
  const seen = new Set([DEFAULT_SOUND_VALUE, SILENT_SOUND_ID]);

  for (const sound of builtins) {
    if (seen.has(sound.id)) {
      continue;
    }
    seen.add(sound.id);
    choices.push({
      value: sound.id,
      label: sound.name || sound.id,
      kind: "builtin",
    });
  }
  for (const sound of customs) {
    if (seen.has(sound.id)) {
      continue;
    }
    seen.add(sound.id);
    choices.push({
      value: sound.id,
      label: `${sound.name || sound.id}（自定义）`,
      kind: "custom",
    });
  }
  return choices;
}

/**
 * 为配置中已引用、但当前铃声库里不存在的 id 补充选项，
 * 让 Select 能显示「已失效铃声」而不是空白；保存时保留原值，
 * 后端播放会自动回退默认铃声。
 */
export function appendReferencedSoundChoices(
  choices: readonly SoundChoice[],
  periods: readonly Period[],
): SoundChoice[] {
  const known = new Set(choices.map((choice) => choice.value));
  const missing: SoundChoice[] = [];
  for (const period of periods) {
    for (const soundId of [period.start_sound_id, period.end_sound_id]) {
      if (!soundId || soundId === SILENT_SOUND_ID || known.has(soundId)) {
        continue;
      }
      known.add(soundId);
      missing.push({
        value: soundId,
        label: `已失效铃声（${soundId}）`,
        kind: "missing",
      });
    }
  }
  return missing.length > 0 ? [...choices, ...missing] : [...choices];
}

/** 铃声 id → 展示文案；失效铃声返回 missing = true，供预览警示。 */
export function resolveSoundLabel(
  choices: readonly SoundChoice[],
  soundId: string | null,
): { label: string; missing: boolean } {
  if (soundId === null) {
    const fallback = choices.find((choice) => choice.kind === "default");
    return { label: fallback?.label ?? "默认", missing: false };
  }
  if (soundId === SILENT_SOUND_ID) {
    return { label: "静音", missing: false };
  }
  const choice = choices.find((item) => item.value === soundId);
  if (!choice || choice.kind === "missing") {
    return { label: `铃声已失效（${soundId}）`, missing: true };
  }
  return { label: choice.label, missing: false };
}

/** 找出课程引用但铃声库中不存在的 id（不含 `null` 默认与 `silent`）。 */
export function findUnknownSoundIds(
  periods: readonly Period[],
  knownSoundIds: ReadonlySet<string>,
): string[] {
  const unknown = new Set<string>();
  for (const period of periods) {
    for (const soundId of [period.start_sound_id, period.end_sound_id]) {
      if (soundId && soundId !== SILENT_SOUND_ID && !knownSoundIds.has(soundId)) {
        unknown.add(soundId);
      }
    }
  }
  return Array.from(unknown).sort();
}
