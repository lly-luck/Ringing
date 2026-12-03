/**
 * 铃声库纯逻辑测试（S6-a4）。
 *
 * 覆盖：时长/淡出展示、音频设置范围与校验、引用检查、
 * 失效引用检测、导入失败提示、丢失/损坏回退识别。
 */

import { describe, expect, it } from "vitest";

import type { AppConfig, SoundMeta } from "../../lib/types";
import {
  audioSettingsEqual,
  audioSettingsFromConfig,
  audioSettingsIssueFor,
  clampAudioSettings,
  DEFAULT_AUDIO_SETTINGS,
  describeImportFailure,
  fadeMsToSeconds,
  fadeSecondsToMs,
  fallbackNoticeText,
  findInvalidSoundReferences,
  findSoundReferences,
  formatFadeSeconds,
  formatSoundDuration,
  isFallbackError,
  referenceRoutes,
  soundDisplayName,
  validateAudioSettings,
} from "./soundsModel";

function customSound(id: string, name: string, durationMs = 5000): SoundMeta {
  return {
    id,
    name,
    source: { type: "custom", file: `${id.replace("custom:", "")}.mp3` },
    duration_ms: durationMs,
  };
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
          id: "p1",
          name: "数学",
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
      master_volume: 80,
      default_sound_id: "builtin:classic",
      ring_duration_sec: 10,
      fade_out_ms: 500,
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

describe("铃声时长与名称展示", () => {
  it("格式化了毫秒、秒和分钟的时长", () => {
    expect(formatSoundDuration(0)).toBe("时长未知");
    expect(formatSoundDuration(450)).toBe("450 毫秒");
    expect(formatSoundDuration(3000)).toBe("3 秒");
    expect(formatSoundDuration(7053)).toBe("7.1 秒");
    expect(formatSoundDuration(60000)).toBe("1 分");
    expect(formatSoundDuration(65000)).toBe("1 分 5 秒");
  });

  it("名称为空时退回 id", () => {
    expect(soundDisplayName({ id: "builtin:x", name: "  经典 " })).toBe("经典");
    expect(soundDisplayName({ id: "builtin:x", name: "" })).toBe("builtin:x");
  });

  it("淡出秒/毫秒互转并展示一位小数", () => {
    expect(fadeMsToSeconds(1500)).toBe(1.5);
    expect(fadeSecondsToMs(0.3)).toBe(300);
    expect(formatFadeSeconds(1000)).toBe("1.0 秒");
    expect(formatFadeSeconds(0)).toBe("0.0 秒");
  });
});

describe("全局音频设置", () => {
  it("从配置读取默认值与当前值", () => {
    const config = makeConfig();
    expect(audioSettingsFromConfig(config)).toEqual({
      master_volume: 80,
      ring_duration_sec: 10,
      fade_out_ms: 500,
    });
    expect(DEFAULT_AUDIO_SETTINGS).toEqual({
      master_volume: 70,
      ring_duration_sec: 8,
      fade_out_ms: 1000,
    });
  });

  it("收敛越界值与非法值", () => {
    expect(
      clampAudioSettings({ master_volume: -5, ring_duration_sec: 999, fade_out_ms: 5000 }),
    ).toEqual({ master_volume: 0, ring_duration_sec: 120, fade_out_ms: 2000 });
    expect(
      clampAudioSettings({
        master_volume: Number.NaN,
        ring_duration_sec: Number.POSITIVE_INFINITY,
        fade_out_ms: Number.NaN,
      }),
    ).toEqual(DEFAULT_AUDIO_SETTINGS);
    expect(
      clampAudioSettings({ master_volume: 70.4, ring_duration_sec: 7.6, fade_out_ms: 999.6 }),
    ).toEqual({ master_volume: 70, ring_duration_sec: 8, fade_out_ms: 1000 });
  });

  it("校验范围与整数要求", () => {
    expect(validateAudioSettings(DEFAULT_AUDIO_SETTINGS)).toEqual([]);

    const issues = validateAudioSettings({
      master_volume: 101,
      ring_duration_sec: 2,
      fade_out_ms: 2500,
    });
    expect(issues.map((issue) => issue.field)).toEqual([
      "master_volume",
      "ring_duration_sec",
      "fade_out_ms",
    ]);
    expect(audioSettingsIssueFor(issues, "ring_duration_sec")?.message).toContain("3–120");

    const fractional = validateAudioSettings({
      master_volume: 70.5,
      ring_duration_sec: 8,
      fade_out_ms: 1000,
    });
    expect(fractional[0]?.message).toContain("整数");
  });

  it("比较草稿是否一致", () => {
    expect(audioSettingsEqual(DEFAULT_AUDIO_SETTINGS, { ...DEFAULT_AUDIO_SETTINGS })).toBe(true);
    expect(
      audioSettingsEqual(DEFAULT_AUDIO_SETTINGS, { ...DEFAULT_AUDIO_SETTINGS, fade_out_ms: 0 }),
    ).toBe(false);
  });
});

describe("铃声引用检查", () => {
  it("报告默认、课程与间隔三种引用", () => {
    const sound = customSound("custom:a", "上课铃");
    const config = makeConfig({
      sound: {
        master_volume: 70,
        default_sound_id: sound.id,
        ring_duration_sec: 8,
        fade_out_ms: 1000,
        sounds: [sound],
      },
    });
    config.timetable.periods[0].start_sound_id = sound.id;
    config.interval.break_sound_id = sound.id;

    const references = findSoundReferences(config, sound.id);
    expect(references).toHaveLength(3);
    expect(references[0]).toMatchObject({
      scope: "default",
      label: "全局默认铃声",
      route: null,
    });
    expect(references[1]).toMatchObject({
      scope: "timetable",
      label: "课程「数学」上课铃（08:00）",
      route: "/timetable",
      periodId: "p1",
    });
    expect(references[2]).toMatchObject({
      scope: "interval",
      label: "间隔模式 · 休息开始铃声",
      route: "/interval",
    });
    expect(referenceRoutes(references)).toEqual(["/timetable", "/interval"]);
  });

  it("未使用的铃声没有引用", () => {
    const config = makeConfig();
    expect(findSoundReferences(config, "custom:unused")).toEqual([]);
  });

  it("找出配置中失效的默认与课程/间隔引用", () => {
    const config = makeConfig({
      sound: {
        master_volume: 70,
        default_sound_id: "custom:missing-default",
        ring_duration_sec: 8,
        fade_out_ms: 1000,
        sounds: [],
      },
    });
    config.timetable.periods[0].start_sound_id = "custom:missing-period";
    config.timetable.periods[0].end_sound_id = "silent";
    config.interval.resume_sound_id = "custom:missing-interval";

    const known = new Set(["builtin:classic", "silent"]);
    const result = findInvalidSoundReferences(config, known);

    expect(result.defaultInvalid).toBe("custom:missing-default");
    expect(result.references).toHaveLength(2);
    expect(result.references.map((reference) => reference.soundId)).toEqual([
      "custom:missing-period",
      "custom:missing-interval",
    ]);
    expect(result.references.map((reference) => reference.route)).toEqual([
      "/timetable",
      "/interval",
    ]);
    expect(referenceRoutes(result.references)).toEqual(["/timetable", "/interval"]);
  });

  it("已知铃声与静音不会误报失效", () => {
    const config = makeConfig();
    config.timetable.periods[0].start_sound_id = "builtin:classic";
    config.timetable.periods[0].end_sound_id = "silent";
    const result = findInvalidSoundReferences(
      config,
      new Set(["builtin:classic", "silent"]),
    );
    expect(result.defaultInvalid).toBeNull();
    expect(result.references).toEqual([]);
  });
});

describe("导入失败提示", () => {
  it("为格式、大小与解码失败给出可操作建议", () => {
    expect(
      describeImportFailure({ code: "sound_import_invalid", message: "不支持" }).hint,
    ).toContain("mp3 / wav / ogg / flac");
    expect(
      describeImportFailure({ code: "sound_too_large", message: "过大" }).hint,
    ).toContain("20MB");
    expect(
      describeImportFailure({ code: "sound_decode_failed", message: "无法解码" }).hint,
    ).toContain("损坏");
  });

  it("未知错误强调配置未被修改，空 message 用建议兜底", () => {
    const failure = describeImportFailure({ code: "internal", message: "" });
    expect(failure.message).toBe(failure.hint);
    expect(failure.hint).toContain("配置未被修改");
    expect(failure.code).toBe("internal");
  });
});

describe("丢失/损坏回退提示", () => {
  it("识别音频模块的回退事件", () => {
    expect(
      isFallbackError({
        scope: "audio",
        message: "自定义铃声不可用，已回退默认铃声：找不到铃声：custom:missing",
      }),
    ).toBe(true);
    expect(
      isFallbackError({
        scope: "audio",
        message: "自定义铃声损坏，已回退默认铃声：解码失败",
      }),
    ).toBe(true);
  });

  it("忽略非音频范围与无关错误", () => {
    expect(
      isFallbackError({
        scope: "config",
        message: "自定义铃声不可用，已回退默认铃声",
      }),
    ).toBe(false);
    expect(isFallbackError({ scope: "audio", message: "音频设备不可用" })).toBe(false);
    expect(isFallbackError(null)).toBe(false);
  });

  it("优先使用后端 message，缺失时用 details 或兜底文案", () => {
    expect(
      fallbackNoticeText({ message: "已回退默认铃声", details: "custom:x" }),
    ).toBe("已回退默认铃声");
    expect(fallbackNoticeText({ message: "  ", details: "细节" })).toBe("细节");
    expect(fallbackNoticeText({})).toContain("已回退到默认铃声");
  });
});
