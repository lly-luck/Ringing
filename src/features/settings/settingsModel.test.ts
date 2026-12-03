/**
 * 设置页纯模型测试（S6-a5）。
 *
 * 覆盖：草稿深拷贝、按字段合并、稳定序列化、生效规则校验、
 * 星期转换、数值夹取、恢复默认配置的保留项。
 */

import { describe, expect, it } from "vitest";

import type { AppConfig, ScheduleValidity, Weekdays } from "../../lib/types";
import {
  buildDefaultConfig,
  clampAutoCloseSec,
  clampMaxRestOverlayMin,
  draftFromConfig,
  indexesToWeekdays,
  issueMessage,
  mergeDraft,
  serializeDraft,
  validateDraft,
  weekdaysToIndexes,
  type SettingsDraft,
} from "./settingsModel";

function validity(overrides: Partial<ScheduleValidity> = {}): ScheduleValidity {
  return {
    weekdays: [true, true, true, true, true, false, false] as Weekdays,
    start_date: null,
    end_date: null,
    skip_dates: [],
    ...overrides,
  };
}

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    schema_version: 1,
    enabled: true,
    active_mode: "timetable",
    first_run_completed: true,
    timetable: {
      name: "我的课表",
      validity: validity({ skip_dates: ["2026-12-25"] }),
      periods: [
        {
          id: "p1",
          name: "数学",
          start: "08:00",
          end: "08:45",
          start_sound_id: "custom:1",
          end_sound_id: null,
        },
      ],
    },
    interval: {
      validity: validity({ weekdays: [false, true, false, true, false, true, false] as Weekdays }),
      work_min: 25,
      break_min: 5,
      start_time: "09:00",
      end_time: "12:00",
      start_sound_id: null,
      break_sound_id: "silent",
      resume_sound_id: null,
    },
    sound: {
      master_volume: 55,
      default_sound_id: "builtin:chime",
      ring_duration_sec: 12,
      fade_out_ms: 700,
      sounds: [
        {
          id: "custom:1",
          name: "我的铃声",
          source: { type: "custom", file: "mine.mp3" },
          duration_ms: 3000,
        },
      ],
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
      auto_close_sec: 20,
      health_hints: true,
      max_rest_overlay_min: 60,
      display: "primary_only",
    },
    general: {
      autostart: false,
      start_minimized: false,
      close_to_tray: true,
      theme: "light",
      language: "zh-CN",
    },
    ...overrides,
  };
}

describe("draftFromConfig / mergeDraft", () => {
  it("深拷贝可变的生效规则，修改草稿不影响原配置", () => {
    const source = config();
    const draft = draftFromConfig(source);

    draft.timetableValidity.weekdays[0] = false;
    draft.timetableValidity.skip_dates.push("2026-12-31");
    draft.general.theme = "dark";

    expect(source.timetable.validity.weekdays[0]).toBe(true);
    expect(source.timetable.validity.skip_dates).toEqual(["2026-12-25"]);
    expect(source.general.theme).toBe("light");
  });

  it("只合并设置页负责的字段，保留最新的课程/铃声/总开关", () => {
    const source = config();
    const draft = draftFromConfig(source);
    draft.general.theme = "dark";
    draft.notifications.enabled = false;
    draft.overlay.enabled = true;
    draft.overlay.auto_close_sec = 0;
    draft.timetableValidity.start_date = "2026-12-01";
    draft.intervalValidity.end_date = "2026-12-31";

    // 模拟其他页面在此期间更新了配置。
    const latest = config({
      enabled: false,
      active_mode: "interval",
      timetable: {
        ...source.timetable,
        periods: [
          ...source.timetable.periods,
          {
            id: "p2",
            name: "语文",
            start: "09:00",
            end: "09:45",
            start_sound_id: null,
            end_sound_id: null,
          },
        ],
      },
      sound: { ...source.sound, master_volume: 90 },
    });

    const merged = mergeDraft(latest, draft);

    expect(merged.general.theme).toBe("dark");
    expect(merged.notifications.enabled).toBe(false);
    expect(merged.overlay.enabled).toBe(true);
    expect(merged.overlay.auto_close_sec).toBe(0);
    expect(merged.timetable.validity.start_date).toBe("2026-12-01");
    expect(merged.interval.validity.end_date).toBe("2026-12-31");

    // 其他字段以最新配置为准。
    expect(merged.enabled).toBe(false);
    expect(merged.active_mode).toBe("interval");
    expect(merged.timetable.periods).toHaveLength(2);
    expect(merged.sound.master_volume).toBe(90);
  });
});

describe("serializeDraft", () => {
  it("相同草稿签名一致，字段变化后签名不同", () => {
    const source = config();
    const first = draftFromConfig(source);
    const second = draftFromConfig(source);
    expect(serializeDraft(first)).toBe(serializeDraft(second));

    second.general.autostart = true;
    expect(serializeDraft(second)).not.toBe(serializeDraft(first));
  });
});

describe("validateDraft", () => {
  it("默认草稿通过校验", () => {
    const result = validateDraft(draftFromConfig(config()));
    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("拒绝没有生效星期的两种模式", () => {
    const draft = draftFromConfig(config());
    draft.timetableValidity.weekdays = [false, false, false, false, false, false, false];
    draft.intervalValidity.weekdays = [false, false, false, false, false, false, false];

    const result = validateDraft(draft);
    expect(result.valid).toBe(false);
    expect(issueMessage(result, "timetable_weekdays")).toContain("固定课表");
    expect(issueMessage(result, "interval_weekdays")).toContain("间隔模式");
  });

  it("拒绝开始日期晚于结束日期", () => {
    const draft = draftFromConfig(config());
    draft.timetableValidity.start_date = "2026-12-31";
    draft.timetableValidity.end_date = "2026-12-01";

    expect(validateDraft(draft).issues).toContainEqual({
      field: "timetable_range",
      message: "固定课表：开始日期不能晚于结束日期",
    });
  });

  it("拒绝越界的全屏数值", () => {
    const draft = draftFromConfig(config());
    draft.overlay.auto_close_sec = 61;
    draft.overlay.max_rest_overlay_min = 0;

    const result = validateDraft(draft);
    expect(issueMessage(result, "overlay_auto_close")).toBeTruthy();
    expect(issueMessage(result, "overlay_max_rest")).toBeTruthy();
  });
});

describe("星期与数值辅助函数", () => {
  it("星期索引与布尔数组可往返", () => {
    const weekdays: Weekdays = [true, false, true, false, true, false, true];
    expect(weekdaysToIndexes(weekdays)).toEqual([0, 2, 4, 6]);
    expect(indexesToWeekdays([0, 2, 4, 6])).toEqual(weekdays);
    expect(indexesToWeekdays([])).toEqual([false, false, false, false, false, false, false]);
  });

  it("全屏数值按有效范围夹取并取整", () => {
    expect(clampAutoCloseSec(-5)).toBe(0);
    expect(clampAutoCloseSec(61)).toBe(60);
    expect(clampAutoCloseSec(9.6)).toBe(10);
    expect(clampAutoCloseSec(null)).toBe(10);
    expect(clampMaxRestOverlayMin(0)).toBe(1);
    expect(clampMaxRestOverlayMin(9999)).toBe(1440);
    expect(clampMaxRestOverlayMin(undefined)).toBe(60);
  });
});

describe("buildDefaultConfig", () => {
  it("重置设置，同时保留自定义铃声与首次完成标记", () => {
    const source = config();
    const defaults = buildDefaultConfig(source);

    expect(defaults.enabled).toBe(true);
    expect(defaults.active_mode).toBe("timetable");
    expect(defaults.first_run_completed).toBe(true);
    expect(defaults.timetable.name).toBe("上学日");
    expect(defaults.timetable.periods).toHaveLength(4);
    expect(defaults.sound.default_sound_id).toBe("builtin:classic");
    expect(defaults.sound.master_volume).toBe(70);
    expect(defaults.notifications.enabled).toBe(true);
    expect(defaults.overlay.enabled).toBe(false);
    expect(defaults.overlay.auto_close_sec).toBe(10);
    expect(defaults.general.theme).toBe("system");
    expect(defaults.general.close_to_tray).toBe(true);

    // 保留用户导入的自定义铃声（深拷贝，不共享引用）。
    expect(defaults.sound.sounds).toHaveLength(1);
    expect(defaults.sound.sounds[0]).toEqual(source.sound.sounds[0]);
    expect(defaults.sound.sounds[0]).not.toBe(source.sound.sounds[0]);
  });

  it("默认配置本身通过设置页校验", () => {
    const defaults = buildDefaultConfig(config());
    const draft: SettingsDraft = draftFromConfig(defaults);
    expect(validateDraft(draft).valid).toBe(true);
  });
});
