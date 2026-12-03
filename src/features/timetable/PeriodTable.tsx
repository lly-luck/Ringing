/**
 * 课程表格（S6-a2）。
 *
 * - 始终按开始时间排序（排序在页面状态层完成，避免 Table 内部顺序与保存顺序不一致）；
 * - 行内编辑名称、开始/结束时间、上课铃/下课铃；
 * - 冲突行高亮并给出文字提示，不静默；
 * - 复制放在当天最后一节课之后，避免默认产生重叠。
 */

import { CopyOutlined, DeleteOutlined } from "@ant-design/icons";
import { Button, Input, Select, Space, Table, Tag, Tooltip, Typography } from "antd";
import type { TableColumnsType } from "antd";

import { FormFieldError, TimeInput } from "../../components";
import type { Period } from "../../lib/types";
import {
  DEFAULT_SOUND_VALUE,
  periodIssueFor,
  type SoundChoice,
  type ValidationIssue,
} from "./timetable";

export interface PeriodTableProps {
  periods: readonly Period[];
  issues: readonly ValidationIssue[];
  conflictPeriodIds: ReadonlySet<string>;
  soundChoices: readonly SoundChoice[];
  disabled?: boolean;
  onUpdate: (
    id: string,
    patch: Partial<Pick<Period, "name" | "start" | "end" | "start_sound_id" | "end_sound_id">>,
  ) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
}

export function PeriodTable({
  periods,
  issues,
  conflictPeriodIds,
  soundChoices,
  disabled = false,
  onUpdate,
  onDuplicate,
  onDelete,
}: PeriodTableProps) {
  const soundOptions = soundChoices.map((choice) => ({
    value: choice.value,
    label: choice.label,
    disabled: choice.kind === "missing",
  }));

  const columns: TableColumnsType<Period> = [
    {
      title: "时间",
      key: "time",
      width: 166,
      render: (_, period) => {
        const startError = periodIssueFor(issues, period.id, "start");
        const endError = periodIssueFor(issues, period.id, "end");
        const conflict = conflictPeriodIds.has(period.id);
        return (
          <div className="timetable-time-cell">
            <div className="timetable-time-row">
              <div className="timetable-time-control">
                <TimeInput
                  value={period.start}
                  disabled={disabled}
                  placeholder="开始"
                  minuteStep={5}
                  onChange={(value) => {
                    if (value) {
                      onUpdate(period.id, { start: value });
                    }
                  }}
                />
              </div>
              <span className="timetable-time-dash" aria-hidden>
                –
              </span>
              <div className="timetable-time-control">
                <TimeInput
                  value={period.end}
                  disabled={disabled}
                  placeholder="结束"
                  minuteStep={5}
                  onChange={(value) => {
                    if (value) {
                      onUpdate(period.id, { end: value });
                    }
                  }}
                />
              </div>
            </div>
            <FormFieldError message={startError?.message} />
            <FormFieldError message={endError?.message} />
            {conflict ? (
              <Tag color="error" className="timetable-conflict-tag">
                时间重叠
              </Tag>
            ) : null}
          </div>
        );
      },
    },
    {
      title: "课程名称",
      key: "name",
      width: 112,
      render: (_, period) => {
        const nameError = periodIssueFor(issues, period.id, "name");
        return (
          <div className="timetable-name-cell">
            <Input
              size="small"
              value={period.name}
              maxLength={40}
              disabled={disabled}
              placeholder="课程名称"
              aria-label={`第 ${periods.indexOf(period) + 1} 节课名称`}
              status={nameError ? "error" : undefined}
              onChange={(event) => onUpdate(period.id, { name: event.target.value })}
            />
            <FormFieldError message={nameError?.message} />
          </div>
        );
      },
    },
    {
      title: "铃声（上课 / 下课）",
      key: "sounds",
      width: 150,
      render: (_, period) => (
        <div className="timetable-sound-cell">
          <div className="timetable-sound-row">
            <span className="timetable-sound-label" aria-hidden>
              上课
            </span>
            <Select
              size="small"
              className="timetable-sound-select"
              value={period.start_sound_id ?? DEFAULT_SOUND_VALUE}
              options={soundOptions}
              disabled={disabled}
              showSearch
              optionFilterProp="label"
              popupMatchSelectWidth={false}
              aria-label={`${period.name || "课程"}的上课铃`}
              onChange={(value: string) =>
                onUpdate(period.id, {
                  start_sound_id: value === DEFAULT_SOUND_VALUE ? null : value,
                })
              }
            />
          </div>
          <div className="timetable-sound-row">
            <span className="timetable-sound-label" aria-hidden>
              下课
            </span>
            <Select
              size="small"
              className="timetable-sound-select"
              value={period.end_sound_id ?? DEFAULT_SOUND_VALUE}
              options={soundOptions}
              disabled={disabled}
              showSearch
              optionFilterProp="label"
              popupMatchSelectWidth={false}
              aria-label={`${period.name || "课程"}的下课铃`}
              onChange={(value: string) =>
                onUpdate(period.id, {
                  end_sound_id: value === DEFAULT_SOUND_VALUE ? null : value,
                })
              }
            />
          </div>
        </div>
      ),
    },
    {
      title: "操作",
      key: "actions",
      width: 62,
      render: (_, period) => (
        <Space size={0} className="timetable-row-actions">
          <Tooltip title="复制课程（放到当天最后）">
            <Button
              type="text"
              size="small"
              icon={<CopyOutlined />}
              disabled={disabled}
              aria-label={`复制${period.name || "课程"}`}
              onClick={() => onDuplicate(period.id)}
            />
          </Tooltip>
          <Tooltip title="删除课程">
            <Button
              type="text"
              size="small"
              danger
              icon={<DeleteOutlined />}
              disabled={disabled}
              aria-label={`删除${period.name || "课程"}`}
              onClick={() => onDelete(period.id)}
            />
          </Tooltip>
        </Space>
      ),
    },
  ];

  return (
    <div className="timetable-table-wrap">
      <Table<Period>
        className="timetable-table"
        size="small"
        rowKey="id"
        tableLayout="fixed"
        pagination={false}
        dataSource={[...periods]}
        columns={columns}
        rowClassName={(period) =>
          conflictPeriodIds.has(period.id) ? "timetable-row-conflict" : ""
        }
      />
      <Typography.Text type="secondary" className="timetable-table-hint">
        按开始时间自动排序；首尾相接的课程会合并为一次课间转换。
      </Typography.Text>
    </div>
  );
}

export default PeriodTable;
