/**
 * 当天时间线预览（S6-a2）。
 *
 * 数据来自本地草稿（不保存也能看），算法与后端 `scheduler/timeline.rs` 对齐：
 * 上课 / 下课 / 首尾相接合并后的课间转换。冲突、跳过日期、未知铃声都在这里显式提示。
 */

import { Alert, Card, Empty, Tag, Timeline, Typography } from "antd";

import { eventKindLabel, formatDateLabel, WEEKDAY_LABELS } from "../../lib/format";
import {
  resolveSoundLabel,
  type DayStatus,
  type PreviewEvent,
  type SoundChoice,
} from "./timetable";

export interface TimelinePreviewProps {
  today: string;
  dayStatus: DayStatus;
  events: readonly PreviewEvent[];
  periodCount: number;
  valid: boolean;
  conflictMessages: readonly string[];
  soundChoices: readonly SoundChoice[];
  /** 额外风险提示（如内置铃声清单加载失败）。 */
  warnings?: readonly string[];
}

const KIND_COLORS: Record<string, string> = {
  class_start: "blue",
  class_end: "green",
  transition: "purple",
};

const KIND_TAG_COLORS: Record<string, string> = {
  class_start: "blue",
  class_end: "green",
  transition: "purple",
};

function kindColor(kind: string): string {
  return KIND_COLORS[kind] ?? "gray";
}

function kindTagColor(kind: string): string {
  return KIND_TAG_COLORS[kind] ?? "default";
}

export function TimelinePreview({
  today,
  dayStatus,
  events,
  periodCount,
  valid,
  conflictMessages,
  soundChoices,
  warnings = [],
}: TimelinePreviewProps) {
  const transitionCount = events.filter((event) => event.kind === "transition").length;
  const weekdayLabel =
    dayStatus.weekdayIndex === null ? "" : WEEKDAY_LABELS[dayStatus.weekdayIndex];
  const titleSuffix = `${formatDateLabel(today)} ${weekdayLabel}`.trim();

  return (
    <Card
      className="timetable-preview-card"
      title={
        <div className="timetable-preview-title">
          <span>当天预览</span>
          <Tag color={dayStatus.active ? "success" : "default"}>
            {dayStatus.active ? "今天生效" : "今天不生效"}
          </Tag>
        </div>
      }
      extra={<Typography.Text type="secondary">{titleSuffix}</Typography.Text>}
    >
      {!valid ? (
        <Alert
          type="warning"
          showIcon
          className="timetable-inline-alert"
          message="还有校验问题未修正，预览仅供参考，修复后才能保存。"
        />
      ) : null}

      {conflictMessages.length > 0 ? (
        <Alert
          type="error"
          showIcon
          className="timetable-inline-alert"
          message={`发现 ${conflictMessages.length} 处时间冲突`}
          description={
            <ul className="timetable-issue-list">
              {conflictMessages.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          }
        />
      ) : null}

      {!dayStatus.active && events.length > 0 ? (
        <Alert
          type="info"
          showIcon
          className="timetable-inline-alert"
          message="今天不按此课表打铃"
          description={`${dayStatus.reason ?? "今天不在生效范围内"}。下面是生效日的安排预览。`}
        />
      ) : null}

      {warnings.map((warning) => (
        <Alert
          key={warning}
          type="warning"
          showIcon
          className="timetable-inline-alert"
          message={warning}
        />
      ))}

      {events.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            periodCount === 0 ? "还没有课程，添加后会实时显示时间线" : "当前时间不产生铃声事件"
          }
        />
      ) : (
        <>
          <Timeline
            className="timetable-preview-timeline"
            items={events.map((event) => {
              const sound = resolveSoundLabel(soundChoices, event.soundId);
              return {
                color: kindColor(event.kind),
                children: (
                  <div className="timetable-preview-item">
                    <div className="timetable-preview-head">
                      <span className="timeline-time">{event.at}</span>
                      <Tag color={kindTagColor(event.kind)}>
                        {eventKindLabel(event.kind)}
                      </Tag>
                      <span className="timetable-preview-label">{event.label}</span>
                    </div>
                    <div className="timetable-preview-sound">
                      铃声：{sound.label}
                      {sound.missing ? (
                        <Tag color="warning" className="timetable-sound-fallback">
                          将回退默认铃声
                        </Tag>
                      ) : null}
                    </div>
                  </div>
                ),
              };
            })}
          />
          <Typography.Text type="secondary" className="timetable-preview-summary">
            共 {periodCount} 节课 · {events.length} 个铃声事件 · {transitionCount}{" "}
            次课间转换
          </Typography.Text>
        </>
      )}
    </Card>
  );
}

export default TimelinePreview;
