import { describe, expect, it } from "vitest";

import type { AppConfig } from "../../lib/types";
import {
  buildOnboardingConfig,
  buildSafeConfig,
  resolvePreset,
  WORK_PERIODS,
  STUDENT_PERIODS,
} from "./presets";

function baseConfig(): AppConfig {
  return {
    schema_version: 1,
    enabled: false,
    active_mode: "timetable",
    first_run_completed: false,
    timetable: {
      name: "上学日",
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
          start: "08:00",
          end: "08:45",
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
      default_sound_id: "builtin:classic",
      ring_duration_sec: 8,
      fade_out_ms: 1000,
      sounds: [],
    },
    notifications: {
      enabled: false,
      class_start: true,
      class_end: true,
      break_start: true,
      break_end: true,
      focus_start: true,
      transition: true,
    },
    overlay: {
      enabled: true,
      class_start: true,
      class_end: true,
      break_start: true,
      break_end: true,
      focus_start: true,
      transition: true,
      auto_close_sec: 10,
      health_hints: true,
      max_rest_overlay_min: 60,
      display: "primary_only",
    },
    general: {
      autostart: true,
      start_minimized: true,
      close_to_tray: true,
      theme: "system",
      language: "zh-CN",
    },
  };
}

function minutes(start: string, end: string): number {
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  return eh * 60 + em - (sh * 60 + sm);
}

describe("preset plans", () => {
  it("student preset matches 08:00–11:30, 45/10, 4 periods", () => {
    const result = resolvePreset("student", baseConfig());
    expect(result.active_mode).toBe("timetable");
    expect(result.timetable.periods).toHaveLength(4);
    expect(result.timetable.periods[0]).toMatchObject({ start: "08:00", end: "08:45" });
    expect(result.timetable.periods[3]).toMatchObject({ start: "10:45", end: "11:30" });
    for (const period of result.timetable.periods) {
      expect(minutes(period.start, period.end)).toBe(45);
    }
  });

  it("work preset has morning and afternoon 50/10 periods", () => {
    const result = resolvePreset("work", baseConfig());
    expect(result.active_mode).toBe("timetable");
    expect(result.timetable.periods).toHaveLength(WORK_PERIODS.length);
    expect(result.timetable.periods[0]).toMatchObject({ start: "09:00", end: "09:50" });
    expect(result.timetable.periods[2]).toMatchObject({ start: "11:00", end: "11:50" });
    expect(result.timetable.periods[3]).toMatchObject({ start: "14:00", end: "14:50" });
    for (const period of result.timetable.periods) {
      expect(minutes(period.start, period.end)).toBe(50);
    }
    expect(new Set(result.timetable.periods.map((period) => period.id)).size).toBe(
      WORK_PERIODS.length,
    );
  });

  it("pomodoro preset switches to interval 25/5 09:00–12:00", () => {
    const result = resolvePreset("pomodoro", baseConfig());
    expect(result.active_mode).toBe("interval");
    expect(result.interval).toMatchObject({
      work_min: 25,
      break_min: 5,
      start_time: "09:00",
      end_time: "12:00",
    });
  });

  it("custom preset keeps current plans and mode", () => {
    const base = baseConfig();
    base.active_mode = "interval";
    const result = resolvePreset("custom", base);
    expect(result.active_mode).toBe("interval");
    expect(result.timetable.periods[0]).toEqual(base.timetable.periods[0]);
    expect(result.interval).toEqual(base.interval);
  });

  it("does not mutate the base timetable", () => {
    const base = baseConfig();
    const before = JSON.stringify(base.timetable);
    const result = resolvePreset("student", base);
    result.timetable.periods[0].start = "07:00";
    expect(JSON.stringify(base.timetable)).toBe(before);
    expect(STUDENT_PERIODS[0].start).toBe("08:00");
  });
});

describe("onboarding config", () => {
  it("applies choices and marks first run complete", () => {
    const next = buildOnboardingConfig({
      base: baseConfig(),
      preset: "pomodoro",
      soundId: "builtin:electronic",
      volume: 55,
      notificationsEnabled: true,
      overlayEnabled: true,
      autostart: true,
      startMinimized: true,
    });

    expect(next.first_run_completed).toBe(true);
    expect(next.enabled).toBe(true);
    expect(next.active_mode).toBe("interval");
    expect(next.interval.work_min).toBe(25);
    expect(next.interval.break_min).toBe(5);
    expect(next.sound.default_sound_id).toBe("builtin:electronic");
    expect(next.sound.master_volume).toBe(55);
    expect(next.notifications.enabled).toBe(true);
    expect(next.overlay.enabled).toBe(true);
    expect(next.overlay.class_end).toBe(true);
    expect(next.overlay.break_start).toBe(true);
    expect(next.overlay.class_start).toBe(false);
    expect(next.general.autostart).toBe(true);
    expect(next.general.start_minimized).toBe(true);
  });

  it("clamps volume to 0–100", () => {
    const next = buildOnboardingConfig({
      base: baseConfig(),
      preset: "student",
      soundId: "builtin:classic",
      volume: 180,
      notificationsEnabled: false,
      overlayEnabled: false,
      autostart: false,
      startMinimized: false,
    });
    expect(next.sound.master_volume).toBe(100);
  });

  it("safe defaults enable scheduling with sound + notifications only", () => {
    const next = buildSafeConfig(baseConfig());
    expect(next.first_run_completed).toBe(true);
    expect(next.enabled).toBe(true);
    expect(next.notifications.enabled).toBe(true);
    expect(next.overlay.enabled).toBe(false);
    expect(next.overlay.class_end).toBe(false);
    expect(next.overlay.break_start).toBe(false);
    expect(next.general.autostart).toBe(false);
    expect(next.general.start_minimized).toBe(false);
    expect(next.timetable.periods).toHaveLength(1);
  });
});
