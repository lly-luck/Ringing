import { describe, expect, it } from "vitest";

import type { Period, SoundMeta, TimetablePlan } from "../../lib/types";
import {
  addMinutes,
  appendReferencedSoundChoices,
  buildPreviewEvents,
  buildSoundChoices,
  copyPeriodSeed,
  createTemplatePeriods,
  DEFAULT_SOUND_VALUE,
  describeDayStatus,
  draftFromPlan,
  findUnknownSoundIds,
  indicesToWeekdays,
  MAX_PERIODS,
  nextPeriodSeed,
  normalizeDraft,
  parseHhmm,
  periodIssueFor,
  plansEqual,
  resolveSoundLabel,
  serializePlan,
  sortPeriods,
  summarizePreview,
  validateTimetableDraft,
  weekdayIndexFromIso,
  weekdaysToIndices,
  type TimetableDraft,
} from "./timetable";

function period(
  id: string,
  name: string,
  start: string,
  end: string,
  startSound: string | null = null,
  endSound: string | null = null,
): Period {
  return {
    id,
    name,
    start,
    end,
    start_sound_id: startSound,
    end_sound_id: endSound,
  };
}

function draft(periods: Period[] = [period("p1", "数学", "08:00", "08:45")]): TimetableDraft {
  return {
    name: "上学日",
    validity: {
      weekdays: [true, true, true, true, true, false, false],
      start_date: null,
      end_date: null,
      skip_dates: [],
    },
    periods,
  };
}

function sound(id: string, name: string): SoundMeta {
  return {
    id,
    name,
    source: { type: "builtin", key: id },
    duration_ms: 1000,
  };
}

describe("time helpers", () => {
  it("parses and formats minutes", () => {
    expect(parseHhmm("08:05")).toBe(485);
    expect(parseHhmm("8:05")).toBeNull();
    expect(parseHhmm("24:00")).toBeNull();
    expect(addMinutes("08:00", 55)).toBe("08:55");
    expect(addMinutes("23:50", 20)).toBe("23:59");
  });

  it("maps weekday indices consistently", () => {
    expect(weekdayIndexFromIso("2026-12-02")).toBe(2); // 周三
    expect(weekdayIndexFromIso("2026-12-05")).toBe(5); // 周六
    expect(weekdayIndexFromIso("2026-02-30")).toBeNull();
    expect(weekdaysToIndices([true, true, true, true, true, false, false])).toEqual([0, 1, 2, 3, 4]);
    expect(indicesToWeekdays([0, 4, 6])).toEqual([true, false, false, false, true, false, true]);
    expect(indicesToWeekdays([0, 0, 9])).toEqual([true, false, false, false, false, false, false]);
  });
});

describe("templates", () => {
  it("creates the student template: 08:00, 45 min, 10 min break, 4 periods", () => {
    let next = 0;
    const periods = createTemplatePeriods("student", () => `id-${(next += 1)}`);
    expect(periods.map((item) => [item.name, item.start, item.end])).toEqual([
      ["第 1 节", "08:00", "08:45"],
      ["第 2 节", "08:55", "09:40"],
      ["第 3 节", "09:50", "10:35"],
      ["第 4 节", "10:45", "11:30"],
    ]);
    expect(periods.every((item) => item.start_sound_id === null)).toBe(true);
  });

  it("creates the work template with morning and afternoon blocks", () => {
    const periods = createTemplatePeriods("work", () => "id");
    expect(periods.map((item) => [item.name, item.start, item.end])).toEqual([
      ["上午第 1 节", "09:00", "09:50"],
      ["上午第 2 节", "10:00", "10:50"],
      ["下午第 1 节", "14:00", "14:50"],
      ["下午第 2 节", "15:00", "15:50"],
    ]);
  });
});

describe("period ordering and editing seeds", () => {
  it("sorts by start time regardless of input order", () => {
    const sorted = sortPeriods([
      period("late", "第三节", "10:00", "10:45"),
      period("early", "第一节", "08:00", "08:45"),
      period("middle", "第二节", "09:00", "09:45"),
    ]);
    expect(sorted.map((item) => item.id)).toEqual(["early", "middle", "late"]);
  });

  it("adds the next period after the latest end", () => {
    const seed = nextPeriodSeed([period("a", "一", "08:00", "08:45")]);
    expect(seed).toEqual({ name: "第 2 节", start: "08:50", end: "09:35" });
  });

  it("copies after the latest period and refuses when the day is full", () => {
    const source = period("a", "数学", "08:00", "08:45");
    expect(copyPeriodSeed(source, [source])).toEqual({
      name: "数学（副本）",
      start: "08:50",
      end: "09:35",
    });

    const late = period("late", "晚自习", "23:00", "23:59");
    expect(copyPeriodSeed(late, [late])).toBeNull();
  });
});

describe("validation", () => {
  it("accepts the default weekday timetable", () => {
    const result = validateTimetableDraft(draft());
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.conflicts).toEqual([]);
  });

  it("requires at least one period", () => {
    const result = validateTimetableDraft(draft([]));
    expect(result.valid).toBe(false);
    expect(result.errors.map((issue) => issue.key)).toContain("periods");
    expect(result.errors.map((issue) => issue.message)).toContain("至少添加一节课");
  });

  it("enforces the backend period limit", () => {
    const many = Array.from({ length: MAX_PERIODS + 1 }, (_, index) =>
      period(`p${index}`, `课程 ${index}`, "08:00", "08:01"),
    );
    const result = validateTimetableDraft(draft(many));
    expect(result.valid).toBe(false);
    expect(result.errors.some((issue) => issue.key === "periods")).toBe(true);
  });

  it("requires a plan name and period names", () => {
    const emptyName = validateTimetableDraft({ ...draft(), name: "   " });
    expect(emptyName.valid).toBe(false);
    expect(emptyName.errors.some((issue) => issue.key === "name")).toBe(true);

    const emptyPeriodName = validateTimetableDraft(
      draft([period("p1", "   ", "08:00", "08:45")]),
    );
    expect(emptyPeriodName.valid).toBe(false);
    expect(periodIssueFor(emptyPeriodName.errors, "p1", "name")).toBeDefined();
  });

  it("rejects an end time that is not after the start", () => {
    const result = validateTimetableDraft(draft([period("p1", "数学", "09:00", "09:00")]));
    expect(result.valid).toBe(false);
    expect(periodIssueFor(result.errors, "p1", "end")?.message).toContain("晚于开始");
  });

  it("rejects overlapping periods but allows touching ones", () => {
    const overlap = validateTimetableDraft(
      draft([
        period("a", "数学", "08:00", "09:00"),
        period("b", "语文", "08:30", "09:30"),
      ]),
    );
    expect(overlap.valid).toBe(false);
    expect(overlap.conflicts).toHaveLength(1);
    expect(overlap.conflictPeriodIds.sort()).toEqual(["a", "b"]);
    expect(overlap.errors.some((issue) => issue.key === "periods:overlap")).toBe(true);

    const touching = validateTimetableDraft(
      draft([
        period("a", "数学", "08:00", "08:45"),
        period("b", "语文", "08:45", "09:30"),
      ]),
    );
    expect(touching.valid).toBe(true);
    expect(touching.conflicts).toEqual([]);
  });

  it("detects overlaps regardless of input order", () => {
    const result = validateTimetableDraft(
      draft([
        period("late", "后一节", "09:00", "10:00"),
        period("early", "前一节", "08:30", "09:30"),
      ]),
    );
    expect(result.valid).toBe(false);
    expect(result.conflicts[0].first.id).toBe("early");
    expect(result.conflicts[0].second.id).toBe("late");
  });

  it("requires at least one weekday and a sane date range", () => {
    const noWeekdays = validateTimetableDraft({
      ...draft(),
      validity: { ...draft().validity, weekdays: [false, false, false, false, false, false, false] },
    });
    expect(noWeekdays.valid).toBe(false);
    expect(noWeekdays.errors.some((issue) => issue.key === "weekdays")).toBe(true);

    const reversed = validateTimetableDraft({
      ...draft(),
      validity: {
        ...draft().validity,
        start_date: "2026-12-10",
        end_date: "2026-12-01",
      },
    });
    expect(reversed.valid).toBe(false);
    expect(reversed.errors.some((issue) => issue.key === "end_date")).toBe(true);
  });

  it("warns about skip dates outside the effective range without blocking save", () => {
    const result = validateTimetableDraft({
      ...draft(),
      validity: {
        ...draft().validity,
        skip_dates: ["2026-12-05", "2026-12-03"],
      },
    });
    expect(result.valid).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0].key).toBe("skip_dates");
    expect(result.warnings[0].message).toContain("2026-12-05");

    const inside = validateTimetableDraft({
      ...draft(),
      validity: { ...draft().validity, skip_dates: ["2026-12-03"] },
    });
    expect(inside.valid).toBe(true);
    expect(inside.warnings).toEqual([]);
  });
});

describe("preview timeline", () => {
  it("renders starts and ends for classes with gaps", () => {
    const events = buildPreviewEvents([
      period("a", "数学", "08:00", "08:45"),
      period("b", "语文", "09:00", "09:45"),
    ]);
    expect(events.map((event) => [event.at, event.kind])).toEqual([
      ["08:00", "class_start"],
      ["08:45", "class_end"],
      ["09:00", "class_start"],
      ["09:45", "class_end"],
    ]);
  });

  it("merges touching classes into exactly one transition", () => {
    const events = buildPreviewEvents([
      period("a", "数学", "08:00", "08:45", null, "silent"),
      period("b", "语文", "08:45", "09:30", "builtin:chime", null),
    ]);
    expect(events.map((event) => [event.at, event.kind])).toEqual([
      ["08:00", "class_start"],
      ["08:45", "transition"],
      ["09:30", "class_end"],
    ]);
    const transition = events[1];
    expect(transition.label).toBe("课间 · 数学 → 语文");
    expect(transition.soundId).toBe("silent");
    expect(transition.relatedPeriodId).toBe("b");
    expect(events.filter((event) => event.kind === "transition")).toHaveLength(1);
  });

  it("sorts events by time regardless of input order", () => {
    const events = buildPreviewEvents([
      period("late", "第三节", "10:00", "10:45"),
      period("early", "第一节", "08:00", "08:45"),
    ]);
    expect(events.map((event) => event.at)).toEqual(["08:00", "08:45", "10:00", "10:45"]);
  });

  it("dedupes same-minute events for invalid (overlapping) drafts", () => {
    const events = buildPreviewEvents([
      period("a", "数学", "08:00", "09:00"),
      period("b", "语文", "08:30", "09:30"),
    ]);
    expect(events.filter((event) => event.at === "09:00")).toHaveLength(1);
    expect(events.find((event) => event.at === "09:00")?.kind).toBe("class_end");
  });

  it("summarizes periods and transitions", () => {
    const periods = [
      period("a", "数学", "08:00", "08:45"),
      period("b", "语文", "08:45", "09:30"),
    ];
    const summary = summarizePreview(periods, buildPreviewEvents(periods));
    expect(summary).toEqual({ periodCount: 2, eventCount: 3, transitionCount: 1 });
  });
});

describe("day status", () => {
  it("reports active weekday and all inactive reasons", () => {
    const validity = draft().validity;
    expect(describeDayStatus(validity, "2026-12-02")).toMatchObject({ active: true, reason: null });

    expect(describeDayStatus(validity, "2026-12-05")).toMatchObject({ active: false });
    expect(describeDayStatus(validity, "2026-12-05").reason).toContain("周六");

    expect(
      describeDayStatus({ ...validity, start_date: "2026-12-03" }, "2026-12-02"),
    ).toMatchObject({ active: false });
    expect(
      describeDayStatus({ ...validity, end_date: "2026-12-01" }, "2026-12-02"),
    ).toMatchObject({ active: false });
    expect(
      describeDayStatus({ ...validity, skip_dates: ["2026-12-02"] }, "2026-12-02"),
    ).toMatchObject({ active: false, reason: "今天在跳过日期中" });

    // 期限包含起止当天。
    expect(
      describeDayStatus(
        { ...validity, start_date: "2026-12-02", end_date: "2026-12-02" },
        "2026-12-02",
      ).active,
    ).toBe(true);
  });
});

describe("normalization and dirty detection", () => {
  it("trims names, sorts periods and dedupes skip dates", () => {
    const plan: TimetablePlan = {
      name: "  上学日  ",
      validity: {
        weekdays: [true, true, true, true, true, false, false],
        start_date: null,
        end_date: null,
        skip_dates: ["2026-12-05", "2026-12-02", "2026-12-05"],
      },
      periods: [
        period("b", " 语文 ", "09:00", "09:45"),
        period("a", " 数学 ", "08:00", "08:45"),
      ],
    };
    const normalized = normalizeDraft(plan);
    expect(normalized.name).toBe("上学日");
    expect(normalized.periods.map((item) => item.id)).toEqual(["a", "b"]);
    expect(normalized.periods[0].name).toBe("数学");
    expect(normalized.validity.skip_dates).toEqual(["2026-12-02", "2026-12-05"]);
  });

  it("compares drafts ignoring order and duplicates", () => {
    const left = draft([
      period("a", "数学", "08:00", "08:45"),
      period("b", "语文", "09:00", "09:45"),
    ]);
    const right = draft([
      period("b", "语文", "09:00", "09:45"),
      period("a", "数学", "08:00", "08:45"),
    ]);
    expect(plansEqual(left, right)).toBe(true);
    expect(serializePlan(left)).toBe(serializePlan(right));
    expect(plansEqual(left, { ...right, name: "周末" })).toBe(false);
  });

  it("clones without sharing nested objects", () => {
    const source = draft();
    const cloned = draftFromPlan(source);
    cloned.periods[0].name = "改过的名字";
    cloned.validity.skip_dates.push("2026-12-03");
    expect(source.periods[0].name).toBe("数学");
    expect(source.validity.skip_dates).toEqual([]);
  });
});

describe("sound choices", () => {
  it("puts default and silent first, then builtins and customs", () => {
    const choices = buildSoundChoices(
      [sound("builtin:classic", "经典"), sound("builtin:chime", "风铃")],
      [sound("custom:1", "我的铃声")],
      "builtin:classic",
    );
    expect(choices.map((choice) => [choice.value, choice.kind])).toEqual([
      [DEFAULT_SOUND_VALUE, "default"],
      ["silent", "silent"],
      ["builtin:classic", "builtin"],
      ["builtin:chime", "builtin"],
      ["custom:1", "custom"],
    ]);
    expect(choices[0].label).toBe("默认（经典）");
    expect(choices[4].label).toBe("我的铃声（自定义）");
    expect(resolveSoundLabel(choices, null)).toEqual({ label: "默认（经典）", missing: false });
    expect(resolveSoundLabel(choices, "silent")).toEqual({ label: "静音", missing: false });
    expect(resolveSoundLabel(choices, "builtin:chime")).toEqual({
      label: "风铃",
      missing: false,
    });
  });

  it("adds missing referenced sounds so the select is not blank", () => {
    const base = buildSoundChoices([sound("builtin:classic", "经典")], []);
    const withMissing = appendReferencedSoundChoices(base, [
      period("p1", "数学", "08:00", "08:45", "missing:id", "builtin:classic"),
    ]);
    expect(withMissing[withMissing.length - 1]).toMatchObject({
      value: "missing:id",
      kind: "missing",
    });
    expect(resolveSoundLabel(withMissing, "missing:id").missing).toBe(true);
    expect(findUnknownSoundIds(
      [period("p1", "数学", "08:00", "08:45", "missing:id", "silent")],
      new Set(["builtin:classic"]),
    )).toEqual(["missing:id"]);
  });
});
