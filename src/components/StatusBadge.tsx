/**
 * 状态徽标（S5 共享）。
 *
 * 同时用「图标 + 文字 + 颜色」表达状态，满足「状态不能只靠颜色」的要求。
 * S6 页面展示调度状态/时间线状态时直接复用，不要各自写 Tag。
 */

import {
  CalendarOutlined,
  CheckCircleFilled,
  ClockCircleFilled,
  PauseCircleFilled,
  StopFilled,
  WarningFilled,
} from "@ant-design/icons";
import { Tag } from "antd";
import type { ReactNode } from "react";

import { runtimeStatusLabel, timelineStatusLabel } from "../lib/format";
import type { RuntimeStatus, TimelineEventStatus } from "../lib/types";

interface StatusMeta {
  color: string;
  icon: ReactNode;
}

const RUNTIME_META: Record<RuntimeStatus, StatusMeta> = {
  running: { color: "success", icon: <CheckCircleFilled /> },
  disabled: { color: "default", icon: <StopFilled /> },
  paused_today: { color: "warning", icon: <PauseCircleFilled /> },
  inactive_day: { color: "default", icon: <CalendarOutlined /> },
  onboarding: { color: "processing", icon: <ClockCircleFilled /> },
  error: { color: "error", icon: <WarningFilled /> },
};

const TIMELINE_META: Record<TimelineEventStatus, StatusMeta> = {
  upcoming: { color: "default", icon: <ClockCircleFilled /> },
  fired: { color: "success", icon: <CheckCircleFilled /> },
  missed: { color: "warning", icon: <WarningFilled /> },
};

export interface StatusBadgeProps {
  status: RuntimeStatus;
  className?: string;
}

/** 调度状态徽标。 */
export function StatusBadge({ status, className }: StatusBadgeProps) {
  const meta = RUNTIME_META[status];
  return (
    <Tag
      className={["status-badge", className].filter(Boolean).join(" ")}
      color={meta.color}
      icon={meta.icon}
      aria-label={`调度状态：${runtimeStatusLabel(status)}`}
    >
      {runtimeStatusLabel(status)}
    </Tag>
  );
}

export interface TimelineStatusTagProps {
  status: TimelineEventStatus;
  className?: string;
}

/** 时间线事件状态徽标（未到点/已响铃/已错过）。 */
export function TimelineStatusTag({ status, className }: TimelineStatusTagProps) {
  const meta = TIMELINE_META[status];
  return (
    <Tag
      className={["status-badge", className].filter(Boolean).join(" ")}
      color={meta.color}
      icon={meta.icon}
      aria-label={`事件状态：${timelineStatusLabel(status)}`}
    >
      {timelineStatusLabel(status)}
    </Tag>
  );
}
