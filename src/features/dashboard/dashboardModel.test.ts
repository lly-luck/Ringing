import { describe, expect, it } from "vitest";

import type { AppConfig, NextEvent, TimelineEvent } from "../../lib/types";
import {
  describeConfigProblem,
  describeCurrentNext,
  describeDayReason,
  describeInactiveReason,
  HEALTH_HINTS,
  parseClock,
  pickHealthHint,
  summarizeTimeline,
  weekdayIndex,
} from "./dashboardModel";

function baseConfig(): AppConfig {
  return {
    schema_version: 1,
    enabled: true,
    active_mode: "timetable",
    first_run_completed: true,
    timetable: {
      name: "测试课表",
      validity: {
        weekdays: [true, true, true, true, true, false, false],
        start_date: null,
        end_date: null,
        skip_dates: [],
      },
      periods: [
        {
          id: "period-1",
          name: "第 1 节",
          start: "08:55",
          end: "09:40",
          start_sound_id: null,
          end_sound_id: null,
        },
        {
          id: "period-2",
          name: "第 2 节",
          start: "09:50",
          end: "10:35",
          start_sound_id: null,
          end_sound_id: null,
        },
      ],
    },
    interval: {
      validity: {
        weekdays: [true, true, true, true, true, false, false],
        start_date: null,
        end_date: null,
        skip_dates: [],
      },
      work_min: 25,
      break_min: 5,
      start_time: "09:00",
      end_time: "12:00",
      start_sound_id: null,
      break_sound_id: null,
      resume_sound_id: null,
    },
    sound: {
      master_volume: 70,
      default_sound_id: "builtin:classic",
      ring_duration_sec: 8,
      fade_out_ms: 1000,
      sounds: [],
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

function nextEvent(at: string): NextEvent {
  return {
    key: `2026-12-02|id|${at}`,
    kind: "class_start",
    label: "第 2 节",
    date: "2026-12-02",
    at,
    seconds_until: 300,
  };
}

function timelineEvent(status: TimelineEvent["status"]): TimelineEvent {
  return {
    id: "period-1-start",
    kind: "class_start",
    date: "2026-12-02",
    at: "08:55",
    label: "第 1 节",
    sound_id: null,
    notify: true,
    overlay: false,
    status,
  };
}

describe("time helpers", () => {
  it("parses HH:mm and HH:mm:ss", () => {
    expect(parseClock("08:00")).toBe(8 * 3600);
    expect(parseClock("08:00:30")).toBe(8 * 3600 + 30);
    expect(parseClock("24:00")).toBeNull();
    expect(parseClock("bad")).toBeNull();
  });

  it("maps weekdays Monday=0", () => {
    // 2026-12-02 is Wednesday.
    expect(weekdayIndex("2026-12-02")).toBe(2);
  });
});

describe("day validity", () => {
  it("explains weekday, skip date, and date range reasons", () => {
    const validity = baseConfig().timetable.validity;
    expect(describeDayReason(validity, "2026-12-05")).toContain("周六");
    expect(
      describeDayReason({ ...validity, skip_dates: ["2026-12-02"] }, "2026-12-02"),
    ).toContain("跳过日期");
    expect(
      describeDayReason({ ...validity, start_date: "2026-12-10" }, "2026-12-02"),
    ).toContain("早于");
    expect(
      describeDayReason({ ...validity, end_date: "2026-11-30" }, "2026-12-02"),
    ).toContain("晚于");
    expect(describeDayReason(validity, "2026-12-02")).toBeNull();
  });

  it("returns inactive reason for the active plan", () => {
    const config = baseConfig();
    config.timetable.validity.weekdays = [true, true, false, false, false, false, false];
    expect(describeInactiveReason(config, "2026-12-02")).toContain("周三");
  });

  it("detects incomplete configs", () => {
    const config = baseConfig();
    config.timetable.periods = [];
    expect(describeConfigProblem(config)).toContain("课表还没有课程");

    const interval = baseConfig();
    interval.active_mode = "interval";
    interval.interval.end_time = "08:00";
    expect(describeConfigProblem(interval)).toContain("结束时间早于");
    expect(describeConfigProblem(baseConfig())).toBeNull();
  });
});

describe("current / next", () => {
  it("shows the active period and the next period", () => {
    const result = describeCurrentNext(
      baseConfig(),
      "2026-12-02",
      "09:00:00",
      nextEvent("09:50"),
    );
    expect(result.current).toBe("当前：第 1 节（08:55–09:40）");
    expect(result.next).toBe("下一节：第 2 节（09:50）");
  });

  it("shows break between periods and end of day", () => {
    const breakInfo = describeCurrentNext(
      baseConfig(),
      "2026-12-02",
      "09:45:00",
      nextEvent("09:50"),
    );
    expect(breakInfo.current).toBe("当前：课间休息");

    const ended = describeCurrentNext(
      baseConfig(),
      "2026-12-02",
      "11:00:00",
      nextEvent("09:50"),
    );
    expect(ended.current).toBe("当前：今日课程已结束");
  });

  it("derives focus/break state for interval mode", () => {
    const config = baseConfig();
    config.active_mode = "interval";
    const focus = describeCurrentNext(config, "2026-12-02", "09:10:00", nextEvent("09:25"));
    expect(focus.current).toContain("专注中 · 第 1 轮");

    const rest = describeCurrentNext(config, "2026-12-02", "09:27:00", nextEvent("09:30"));
    expect(rest.current).toContain("休息中");
  });

  it("falls back to the next event without server time", () => {
    const result = describeCurrentNext(baseConfig(), null, null, nextEvent("09:50"));
    expect(result.current).toBeNull();
    expect(result.next).toContain("下一铃");
  });
});

describe("health and summary", () => {
  it("rotates hints every 30 seconds and handles missing time", () => {
    expect(pickHealthHint("00:00:00")).toBe(HEALTH_HINTS[0]);
    expect(pickHealthHint("00:00:31")).toBe(HEALTH_HINTS[1]);
    expect(pickHealthHint(null)).toBe(HEALTH_HINTS[0]);
  });

  it("summarizes timeline statuses", () => {
    const summary = summarizeTimeline([
      timelineEvent("upcoming"),
      timelineEvent("fired"),
      timelineEvent("missed"),
      timelineEvent("missed"),
    ]);
    expect(summary).toEqual({ total: 4, upcoming: 1, fired: 1, missed: 2 });
  });
});
