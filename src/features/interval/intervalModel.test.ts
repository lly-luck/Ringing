/**
 * 间隔编辑器本地镜像的边界测试（S6-a3）。
 *
 * 断言与后端 `src-tauri/src/scheduler/timeline.rs` 的既有测试一致：
 * - 09:00–12:00 / 45 / 10 → 7 个事件、4 轮；
 * - 1/1 节奏下 09:00–10:39 恰好 100 事件，10:40 超限；
 * - 末尾不足一轮不生成残缺事件；
 * - 跨午夜被拒绝。
 */

import { describe, expect, it } from "vitest";

import type { IntervalPlan, ScheduleValidity, Weekdays } from "../../lib/types";
import {
  buildIntervalPreview,
  countIntervalEvents,
  formatDuration,
  isDateActive,
  MAX_INTERVAL_EVENTS,
  parseHhmm,
  validateIntervalPlan,
} from "./intervalModel";

function validity(overrides: Partial<ScheduleValidity> = {}): ScheduleValidity {
  return {
    weekdays: [true, true, true, true, true, true, true] as Weekdays,
    start_date: null,
    end_date: null,
    skip_dates: [],
    ...overrides,
  };
}

function plan(overrides: Partial<IntervalPlan> = {}): IntervalPlan {
  return {
    validity: validity(),
    work_min: 45,
    break_min: 10,
    start_time: "09:00",
    end_time: "12:00",
    start_sound_id: null,
    break_sound_id: null,
    resume_sound_id: null,
    ...overrides,
  };
}

describe("parseHhmm", () => {
  it("解析合法时间并拒绝非法格式", () => {
    expect(parseHhmm("00:00")).toBe(0);
    expect(parseHhmm("09:45")).toBe(585);
    expect(parseHhmm("23:59")).toBe(1439);
    expect(parseHhmm("24:00")).toBeNull();
    expect(parseHhmm("9:00")).toBeNull();
    expect(parseHhmm("09:60")).toBeNull();
  });
});

describe("countIntervalEvents", () => {
  it("与后端事件上限公式一致", () => {
    expect(countIntervalEvents(540, 720, 45, 10)).toBe(7);
    expect(countIntervalEvents(540, 639, 1, 1)).toBe(100);
    expect(countIntervalEvents(540, 640, 1, 1)).toBe(101);
  });
});

describe("buildIntervalPreview", () => {
  it("默认 45/10、09:00–12:00 生成 4 轮 7 个事件", () => {
    const preview = buildIntervalPreview(plan());
    expect(preview.ok).toBe(true);
    expect(preview.events.map((event) => `${event.at}:${event.kind}`)).toEqual([
      "09:00:focus_start",
      "09:45:break_start",
      "09:55:focus_start",
      "10:40:break_start",
      "10:50:focus_start",
      "11:35:break_start",
      "11:45:focus_start",
    ]);
    expect(preview.rounds).toBe(4);
    expect(preview.focusMinutes).toBe(150);
    expect(preview.breakMinutes).toBe(30);
    expect(preview.eventCount).toBeLessThanOrEqual(MAX_INTERVAL_EVENTS);
  });

  it("休息结束与下一轮专注同分钟时只保留专注开始事件", () => {
    const preview = buildIntervalPreview(plan({ start_time: "09:00", end_time: "09:55" }));
    expect(preview.events.map((event) => `${event.at}:${event.kind}`)).toEqual([
      "09:00:focus_start",
      "09:45:break_start",
      "09:55:focus_start",
    ]);
    expect(preview.events.some((event) => event.kind === "break_end")).toBe(false);
  });

  it("时段末尾按契约截断，不生成残缺事件", () => {
    const preview = buildIntervalPreview(plan({ start_time: "09:00", end_time: "09:50" }));
    expect(preview.events.map((event) => `${event.at}:${event.kind}`)).toEqual([
      "09:00:focus_start",
      "09:45:break_start",
    ]);
    expect(preview.rounds).toBe(1);
    expect(preview.focusMinutes).toBe(45);
    expect(preview.breakMinutes).toBe(5);

    const tooShort = buildIntervalPreview(plan({ start_time: "09:00", end_time: "09:44" }));
    expect(tooShort.events.map((event) => event.kind)).toEqual(["focus_start"]);
    expect(tooShort.focusMinutes).toBe(44);
    expect(tooShort.breakMinutes).toBe(0);
  });

  it("边界节奏 1/180 与 1/60 可用", () => {
    const longWork = buildIntervalPreview(
      plan({ work_min: 180, break_min: 60, start_time: "09:00", end_time: "12:00" }),
    );
    expect(longWork.ok).toBe(true);
    expect(longWork.rounds).toBe(1);
    expect(longWork.focusMinutes).toBe(180);
    expect(longWork.breakMinutes).toBe(0);

    const shortWork = buildIntervalPreview(
      plan({ work_min: 1, break_min: 1, start_time: "09:00", end_time: "09:10" }),
    );
    expect(shortWork.ok).toBe(true);
    expect(shortWork.rounds).toBe(6);
    expect(shortWork.eventCount).toBe(11);
  });

  it("恰好 100 事件可预览，101 事件标记超限", () => {
    const exact = buildIntervalPreview(
      plan({ work_min: 1, break_min: 1, start_time: "09:00", end_time: "10:39" }),
    );
    expect(exact.eventCount).toBe(100);
    expect(exact.exceedsLimit).toBe(false);

    const over = buildIntervalPreview(
      plan({ work_min: 1, break_min: 1, start_time: "09:00", end_time: "10:40" }),
    );
    expect(over.eventCount).toBe(101);
    expect(over.exceedsLimit).toBe(true);
  });

  it("极端全天 1/1 节奏也能完整统计（不因防御上限少算）", () => {
    const preview = buildIntervalPreview(
      plan({ work_min: 1, break_min: 1, start_time: "00:00", end_time: "23:59" }),
    );
    expect(preview.ok).toBe(true);
    expect(preview.rounds).toBe(720);
    expect(preview.eventCount).toBe(1440);
    expect(preview.focusMinutes).toBe(720);
    expect(preview.breakMinutes).toBe(719);
    expect(preview.exceedsLimit).toBe(true);
  });

  it("跨零点、结束等于开始、非法参数都返回明确错误", () => {
    expect(buildIntervalPreview(plan({ start_time: "23:00", end_time: "00:30" })).ok).toBe(false);
    expect(buildIntervalPreview(plan({ start_time: "09:00", end_time: "09:00" })).ok).toBe(false);
    expect(buildIntervalPreview(plan({ work_min: 0 })).ok).toBe(false);
    expect(buildIntervalPreview(plan({ break_min: 61 })).ok).toBe(false);
  });
});

describe("validateIntervalPlan", () => {
  it("默认配置通过校验", () => {
    expect(validateIntervalPlan(plan()).ok).toBe(true);
  });

  it("至少选择一个生效星期", () => {
    const result = validateIntervalPlan(
      plan({ validity: validity({ weekdays: [false, false, false, false, false, false, false] }) }),
    );
    expect(result.ok).toBe(false);
    expect(result.fieldErrors["validity.weekdays"]).toContain("至少选择一天");
  });

  it("日期期限结束不能早于开始", () => {
    const result = validateIntervalPlan(
      plan({
        validity: validity({ start_date: "2026-12-10", end_date: "2026-12-01" }),
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.fieldErrors["validity.end_date"]).toContain("不能早于");
  });

  it("专注/休息范围与时间格式", () => {
    expect(validateIntervalPlan(plan({ work_min: 181 })).ok).toBe(false);
    expect(validateIntervalPlan(plan({ break_min: 0 })).ok).toBe(false);
    expect(validateIntervalPlan(plan({ start_time: "9:00" })).ok).toBe(false);
    expect(validateIntervalPlan(plan({ end_time: "24:00" })).ok).toBe(false);
  });

  it("超过 100 事件时给出可读原因", () => {
    const result = validateIntervalPlan(
      plan({ work_min: 1, break_min: 1, start_time: "09:00", end_time: "10:40" }),
    );
    expect(result.ok).toBe(false);
    expect(result.fieldErrors.end_time).toContain("超过上限 100");
  });

  it("边界值 1/180 与 1/60 通过", () => {
    expect(
      validateIntervalPlan(
        plan({ work_min: 180, break_min: 60, start_time: "09:00", end_time: "12:00" }),
      ).ok,
    ).toBe(true);
  });
});

describe("isDateActive", () => {
  // 2026-12-02 是周三（索引 2）。
  it("按星期、日期期限与跳过日期判断", () => {
    expect(isDateActive(validity(), "2026-12-02")).toBe(true);
    expect(
      isDateActive(
        validity({ weekdays: [true, true, false, true, true, true, true] }),
        "2026-12-02",
      ),
    ).toBe(false);
    expect(
      isDateActive(validity({ start_date: "2026-12-03" }), "2026-12-02"),
    ).toBe(false);
    expect(
      isDateActive(validity({ end_date: "2026-12-01" }), "2026-12-02"),
    ).toBe(false);
    expect(
      isDateActive(validity({ start_date: "2026-12-02", end_date: "2026-12-02" }), "2026-12-02"),
    ).toBe(true);
    expect(
      isDateActive(validity({ skip_dates: ["2026-12-02"] }), "2026-12-02"),
    ).toBe(false);
  });
});

describe("formatDuration", () => {
  it("格式化小时与分钟", () => {
    expect(formatDuration(0)).toBe("0 分钟");
    expect(formatDuration(45)).toBe("45 分钟");
    expect(formatDuration(60)).toBe("1 小时");
    expect(formatDuration(195)).toBe("3 小时 15 分钟");
  });
});
