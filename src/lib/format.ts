/**
 * 展示用格式化与文案映射（S5 共享）。
 *
 * 状态一律同时提供「文字 + 图标」的映射，避免只靠颜色表达；S6 页面直接复用，
 * 不要再各自硬编码中文。
 */

import type {
  BellEventKind,
  RuntimeStatus,
  TimelineEventStatus,
} from "./types";

/** 周一至周日（索引与 Rust `[bool; 7]` 一致）。 */
export const WEEKDAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;

/** 铃声事件类型的中文名。 */
export function eventKindLabel(kind: BellEventKind): string {
  switch (kind) {
    case "class_start":
      return "上课";
    case "class_end":
      return "下课";
    case "break_start":
      return "休息开始";
    case "break_end":
      return "休息结束";
    case "focus_start":
      return "专注开始";
    case "transition":
      return "课间转换";
  }
}

/** 调度状态的中文名。 */
export function runtimeStatusLabel(status: RuntimeStatus): string {
  switch (status) {
    case "running":
      return "运行中";
    case "disabled":
      return "已关闭";
    case "paused_today":
      return "暂停今天";
    case "inactive_day":
      return "今日未生效";
    case "onboarding":
      return "等待完成设置";
    case "error":
      return "运行异常";
  }
}

/** 调度状态的一句话说明（空状态与提示用）。 */
export function runtimeStatusDescription(status: RuntimeStatus): string {
  switch (status) {
    case "running":
      return "会按当前课表/间隔自动打铃。";
    case "disabled":
      return "打铃总开关已关闭，不会响铃或弹提示。";
    case "paused_today":
      return "今天剩余时间不会打铃，明天自动恢复。";
    case "inactive_day":
      return "今天不在生效星期或日期范围内。";
    case "onboarding":
      return "完成首次向导后才会开始调度。";
    case "error":
      return "调度遇到问题，请检查配置或日志。";
  }
}

/** 时间线事件状态的中文名。 */
export function timelineStatusLabel(status: TimelineEventStatus): string {
  switch (status) {
    case "upcoming":
      return "未到点";
    case "fired":
      return "已响铃";
    case "missed":
      return "已错过";
  }
}

/**
 * 倒计时文本：`1 小时 2 分 3 秒` / `2 分 3 秒` / `3 秒` / `即将` / `暂无`。
 */
export function formatCountdown(secondsUntil: number | null | undefined): string {
  if (secondsUntil === null || secondsUntil === undefined) {
    return "暂无";
  }
  if (secondsUntil <= 0) {
    return "即将";
  }
  const total = Math.floor(secondsUntil);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours} 小时 ${minutes} 分 ${seconds} 秒`;
  }
  if (minutes > 0) {
    return `${minutes} 分 ${seconds} 秒`;
  }
  return `${seconds} 秒`;
}

/**
 * 固定宽度的倒计时：`01:02:03` / `02:03`。仪表盘大号数字使用。
 */
export function formatCountdownClock(secondsUntil: number | null | undefined): string {
  if (secondsUntil === null || secondsUntil === undefined) {
    return "--:--";
  }
  const total = Math.max(0, Math.floor(secondsUntil));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${String(hours).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** `"YYYY-MM-DD"` → `"12 月 2 日"`；无法解析时原样返回。 */
export function formatDateLabel(date: string | null | undefined): string {
  if (!date) {
    return "未设置";
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) {
    return date;
  }
  return `${Number(match[2])} 月 ${Number(match[3])} 日`;
}
