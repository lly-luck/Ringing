/**
 * 铃声库纯逻辑（S6-a4）。
 *
 * 本文件不依赖 React / Tauri，便于单元测试：
 * - 全局音频设置（音量/时长/淡出）的取值范围、规范化、比较与校验；
 * - 铃声时长/淡出的中文展示；
 * - 删除前的引用检查（默认铃声、课程、间隔），与后端
 *   `audio::find_usage` 保持同一语义，但提供更适合 UI 的中文位置说明；
 * - 配置中已失效铃声引用的检测；
 * - 导入失败（格式不支持 / 超过 20MB / 解码失败）的可操作提示；
 * - 自定义铃声丢失/损坏时 `app://error` 回退提示的识别。
 *
 * 后端仍是最终权威：本文件只做预检与展示，不修改配置。
 */

import {
  SILENT_SOUND_ID,
  type AppConfig,
  type ErrorCode,
  type IntervalPlan,
  type Period,
  type SoundMeta,
} from "../../lib/types";

// ---------------------------------------------------------------------------
// 全局音频设置
// ---------------------------------------------------------------------------

/** 全局音频设置的可编辑草稿；字段与 `SoundSettings` 对应。 */
export interface AudioSettingsDraft {
  /** 0–100 */
  master_volume: number;
  /** 3–120 秒 */
  ring_duration_sec: number;
  /** 0–2000 毫秒 */
  fade_out_ms: number;
}

/** 契约默认值（PROJECT_PLAN 5.4）。 */
export const DEFAULT_AUDIO_SETTINGS: AudioSettingsDraft = {
  master_volume: 70,
  ring_duration_sec: 8,
  fade_out_ms: 1000,
};

export const AUDIO_SETTING_RANGES = {
  master_volume: { min: 0, max: 100 },
  ring_duration_sec: { min: 3, max: 120 },
  fade_out_ms: { min: 0, max: 2000 },
} as const;

/** 导入文件大小上限（与后端 `MAX_IMPORT_BYTES` 一致）。 */
export const MAX_IMPORT_MB = 20;

export type AudioSettingField = keyof AudioSettingsDraft;

export function audioSettingsFromConfig(config: AppConfig): AudioSettingsDraft {
  return {
    master_volume: config.sound.master_volume,
    ring_duration_sec: config.sound.ring_duration_sec,
    fade_out_ms: config.sound.fade_out_ms,
  };
}

/** 把任意输入收敛到合法整数范围；非数字回退到对应默认值。 */
export function clampAudioSettings(draft: AudioSettingsDraft): AudioSettingsDraft {
  return {
    master_volume: clampInteger(
      draft.master_volume,
      AUDIO_SETTING_RANGES.master_volume.min,
      AUDIO_SETTING_RANGES.master_volume.max,
      DEFAULT_AUDIO_SETTINGS.master_volume,
    ),
    ring_duration_sec: clampInteger(
      draft.ring_duration_sec,
      AUDIO_SETTING_RANGES.ring_duration_sec.min,
      AUDIO_SETTING_RANGES.ring_duration_sec.max,
      DEFAULT_AUDIO_SETTINGS.ring_duration_sec,
    ),
    fade_out_ms: clampInteger(
      draft.fade_out_ms,
      AUDIO_SETTING_RANGES.fade_out_ms.min,
      AUDIO_SETTING_RANGES.fade_out_ms.max,
      DEFAULT_AUDIO_SETTINGS.fade_out_ms,
    ),
  };
}

function clampInteger(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function audioSettingsEqual(
  left: AudioSettingsDraft,
  right: AudioSettingsDraft,
): boolean {
  return (
    left.master_volume === right.master_volume &&
    left.ring_duration_sec === right.ring_duration_sec &&
    left.fade_out_ms === right.fade_out_ms
  );
}

export interface AudioSettingsIssue {
  field: AudioSettingField;
  message: string;
}

/**
 * 校验全局音频设置。
 *
 * 后端只靠类型与播放参数校验兜底；这里在保存前给出明确范围提示，
 * 避免用户输入越界值后才发现保存失败。
 */
export function validateAudioSettings(draft: AudioSettingsDraft): AudioSettingsIssue[] {
  const issues: AudioSettingsIssue[] = [];
  checkInteger(issues, "master_volume", draft.master_volume, "主音量", "0–100");
  checkInteger(issues, "ring_duration_sec", draft.ring_duration_sec, "打铃时长", "3–120 秒");
  checkInteger(
    issues,
    "fade_out_ms",
    draft.fade_out_ms,
    "淡出",
    "0–2000 毫秒（0–2 秒）",
  );
  return issues;
}

function checkInteger(
  issues: AudioSettingsIssue[],
  field: AudioSettingField,
  value: number,
  label: string,
  rangeLabel: string,
): void {
  const { min, max } = AUDIO_SETTING_RANGES[field];
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    issues.push({ field, message: `${label}必须是整数` });
    return;
  }
  if (value < min || value > max) {
    issues.push({ field, message: `${label}必须在 ${rangeLabel} 之间` });
  }
}

export function audioSettingsIssueFor(
  issues: readonly AudioSettingsIssue[],
  field: AudioSettingField,
): AudioSettingsIssue | undefined {
  return issues.find((issue) => issue.field === field);
}

/** 淡出毫秒 → 秒（展示与滑杆用）。 */
export function fadeMsToSeconds(ms: number): number {
  return Math.round(ms) / 1000;
}

/** 淡出秒 → 毫秒（写入配置用）。 */
export function fadeSecondsToMs(seconds: number): number {
  return Math.round(seconds * 1000);
}

/** 淡出的中文展示：`1.0 秒`。 */
export function formatFadeSeconds(ms: number): string {
  return `${fadeMsToSeconds(ms).toFixed(1)} 秒`;
}

/** 铃声时长的中文展示：`7.1 秒` / `1 分 5 秒` / `时长未知`。 */
export function formatSoundDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return "时长未知";
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)} 毫秒`;
  }
  const totalSeconds = durationMs / 1000;
  if (totalSeconds < 60) {
    const rounded = Math.round(totalSeconds * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} 秒`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds - minutes * 60);
  if (seconds === 60) {
    return `${minutes + 1} 分`;
  }
  return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`;
}

/** 铃声显示名：名称为空时退回 id，避免出现空白卡片。 */
export function soundDisplayName(sound: Pick<SoundMeta, "id" | "name">): string {
  const name = sound.name?.trim();
  return name && name.length > 0 ? name : sound.id;
}

// ---------------------------------------------------------------------------
// 引用检查
// ---------------------------------------------------------------------------

export type SoundReferenceScope = "default" | "timetable" | "interval";
export type SoundReferenceRoute = "/timetable" | "/interval";

/** 一处铃声引用；`route` 指向可修改该引用的页面。 */
export interface SoundReference {
  scope: SoundReferenceScope;
  /** 中文位置说明，如「课程「数学」上课铃（08:00）」。 */
  label: string;
  route: SoundReferenceRoute | null;
  periodId?: string;
}

function periodLabel(period: Period): string {
  return period.name.trim() || "未命名课程";
}

function intervalLabel(field: keyof Pick<
  IntervalPlan,
  "start_sound_id" | "break_sound_id" | "resume_sound_id"
>): string {
  switch (field) {
    case "start_sound_id":
      return "间隔模式 · 专注开始铃声";
    case "break_sound_id":
      return "间隔模式 · 休息开始铃声";
    case "resume_sound_id":
      return "间隔模式 · 休息结束（继续）铃声";
  }
}

/**
 * 查找某铃声被引用的全部位置。
 *
 * 与后端 `find_usage` 一致：默认设置、课程上课/下课、间隔三种铃声都会检查，
 * 即使当前模式未启用也检查，避免删除将来可能用到的铃声。
 */
export function findSoundReferences(
  config: AppConfig,
  soundId: string,
): SoundReference[] {
  const references: SoundReference[] = [];

  if (config.sound.default_sound_id === soundId) {
    references.push({
      scope: "default",
      label: "全局默认铃声",
      route: null,
    });
  }

  for (const period of config.timetable.periods) {
    if (period.start_sound_id === soundId) {
      references.push({
        scope: "timetable",
        label: `课程「${periodLabel(period)}」上课铃（${period.start}）`,
        route: "/timetable",
        periodId: period.id,
      });
    }
    if (period.end_sound_id === soundId) {
      references.push({
        scope: "timetable",
        label: `课程「${periodLabel(period)}」下课铃（${period.end}）`,
        route: "/timetable",
        periodId: period.id,
      });
    }
  }

  for (const field of ["start_sound_id", "break_sound_id", "resume_sound_id"] as const) {
    if (config.interval[field] === soundId) {
      references.push({
        scope: "interval",
        label: intervalLabel(field),
        route: "/interval",
      });
    }
  }

  return references;
}

export function hasSoundReferences(
  config: AppConfig,
  soundId: string,
): boolean {
  return findSoundReferences(config, soundId).length > 0;
}

/** 引用涉及的页面（用于「去替换」按钮）。 */
export function referenceRoutes(
  references: readonly { route: SoundReferenceRoute | null }[],
): SoundReferenceRoute[] {
  const routes = new Set<SoundReferenceRoute>();
  for (const reference of references) {
    if (reference.route) {
      routes.add(reference.route);
    }
  }
  return Array.from(routes);
}

/** 一处已失效的铃声引用（id 不在内置/自定义/静音集合中）。 */
export interface InvalidSoundReference {
  soundId: string;
  label: string;
  route: SoundReferenceRoute;
}

export interface InvalidSoundReferences {
  /** 默认铃声 id 失效；null = 正常。 */
  defaultInvalid: string | null;
  references: InvalidSoundReference[];
}

/**
 * 找出配置中引用了铃声库不存在 id 的位置。
 *
 * 后端保存时不校验 sound_id 存在性（S5 交接第 4 条），播放时会回退默认铃声。
 * 铃声页在清单加载完成后给出警示，引导用户到课表/间隔替换。
 */
export function findInvalidSoundReferences(
  config: AppConfig,
  knownSoundIds: ReadonlySet<string>,
): InvalidSoundReferences {
  const isKnown = (id: string | null): boolean =>
    id !== null && (id === SILENT_SOUND_ID || knownSoundIds.has(id));

  const defaultInvalid = isKnown(config.sound.default_sound_id)
    ? null
    : config.sound.default_sound_id;

  const references: InvalidSoundReference[] = [];
  for (const period of config.timetable.periods) {
    if (period.start_sound_id && !isKnown(period.start_sound_id)) {
      references.push({
        soundId: period.start_sound_id,
        label: `课程「${periodLabel(period)}」上课铃（${period.start}）`,
        route: "/timetable",
      });
    }
    if (period.end_sound_id && !isKnown(period.end_sound_id)) {
      references.push({
        soundId: period.end_sound_id,
        label: `课程「${periodLabel(period)}」下课铃（${period.end}）`,
        route: "/timetable",
      });
    }
  }

  for (const field of ["start_sound_id", "break_sound_id", "resume_sound_id"] as const) {
    const soundId = config.interval[field];
    if (soundId && !isKnown(soundId)) {
      references.push({
        soundId,
        label: intervalLabel(field),
        route: "/interval",
      });
    }
  }

  return { defaultInvalid, references };
}

// ---------------------------------------------------------------------------
// 导入失败提示
// ---------------------------------------------------------------------------

export interface ImportFailure {
  code: ErrorCode;
  /** 可直接展示的错误信息（优先使用后端中文 message）。 */
  message: string;
  /** 针对错误码的操作建议。 */
  hint: string;
}

const IMPORT_HINTS: Partial<Record<ErrorCode, string>> = {
  sound_import_invalid: "仅支持 mp3 / wav / ogg / flac 格式，请换一个文件。",
  sound_too_large: `单个音频文件不能超过 ${MAX_IMPORT_MB}MB，请压缩或截短后重试。`,
  sound_decode_failed: "文件无法解码，可能已损坏或编码不受支持，请换一个文件。",
  io_error: "复制文件失败，请检查磁盘空间与文件权限后重试。",
  invalid_argument: "所选文件无法作为铃声导入，请换一个文件。",
};

/**
 * 把命令错误整理成「错误信息 + 可操作建议」。
 *
 * 导入失败时后端不会修改配置；提示中明确这一点，避免用户误以为已导入。
 */
export function describeImportFailure(error: {
  code: ErrorCode;
  message: string;
}): ImportFailure {
  const hint =
    IMPORT_HINTS[error.code] ??
    "导入未完成，配置未被修改；请稍后重试或换一个文件。";
  const message = error.message.trim();
  return {
    code: error.code,
    message: message.length > 0 ? message : hint,
    hint,
  };
}

// ---------------------------------------------------------------------------
// 丢失/损坏回退提示（app://error）
// ---------------------------------------------------------------------------

/** 是否为音频模块的「自定义铃声丢失/损坏，已回退默认铃声」事件。 */
export function isFallbackError(
  error:
    | { scope?: string | null; message?: string | null; details?: string | null }
    | null
    | undefined,
): boolean {
  if (!error) {
    return false;
  }
  if (error.scope && error.scope !== "audio") {
    return false;
  }
  const text = `${error.message ?? ""} ${error.details ?? ""}`;
  return text.includes("回退默认铃声") || text.includes("已回退到默认铃声");
}

export function fallbackNoticeText(error: {
  message?: string | null;
  details?: string | null;
}): string {
  const message = error.message?.trim();
  if (message && message.length > 0) {
    return message;
  }
  const details = error.details?.trim();
  return details && details.length > 0
    ? details
    : "自定义铃声不可用，已回退到默认铃声。";
}
