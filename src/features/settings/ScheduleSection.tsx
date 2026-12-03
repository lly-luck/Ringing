/**
 * 时间表设置（S6-a5）：两种模式的生效星期/日期期限/跳过日期 + 暂停今天。
 *
 * - 生效规则与课表/间隔页共用同一份配置，保存时一起写入；
 * - 「暂停今天」走 store 的 `setPausedToday`，与仪表盘、托盘共用运行时状态，
 *   不写 `config.json`，次日自动恢复。
 */

import { PauseCircleOutlined, PlayCircleOutlined } from "@ant-design/icons";
import { Button, Checkbox, Space, Tag, Typography } from "antd";

import {
  DateListInput,
  DateRangeInput,
  FormFieldError,
  StatusBadge,
} from "../../components";
import { WEEKDAY_LABELS } from "../../lib/format";
import type {
  ActiveMode,
  RuntimeStatus,
  ScheduleValidity,
} from "../../lib/types";
import {
  indexesToWeekdays,
  issueMessage,
  type SettingsValidation,
  weekdaysToIndexes,
} from "./settingsModel";

const WEEKDAY_OPTIONS = WEEKDAY_LABELS.map((label, index) => ({
  label,
  value: index,
}));

export interface ScheduleSectionProps {
  activeMode: ActiveMode;
  status: RuntimeStatus;
  pausedToday: boolean;
  pausePending: boolean;
  timetableValidity: ScheduleValidity;
  intervalValidity: ScheduleValidity;
  validation: SettingsValidation;
  disabled?: boolean;
  onValidityChange: (mode: ActiveMode, next: ScheduleValidity) => void;
  onTogglePause: () => void;
}

interface ValidityEditorProps {
  title: string;
  validity: ScheduleValidity;
  errors: SettingsValidation;
  weekdayField: "timetable_weekdays" | "interval_weekdays";
  rangeField: "timetable_range" | "interval_range";
  active: boolean;
  disabled: boolean;
  onChange: (next: ScheduleValidity) => void;
}

function ValidityEditor({
  title,
  validity,
  errors,
  weekdayField,
  rangeField,
  active,
  disabled,
  onChange,
}: ValidityEditorProps) {
  return (
    <div className="settings-validity-panel">
      <div className="settings-validity-head">
        <span className="settings-row-title">{title}</span>
        {active ? <Tag color="success">当前模式</Tag> : null}
      </div>

      <div className="settings-field">
        <span className="settings-field-label">生效星期</span>
        <Checkbox.Group
          options={WEEKDAY_OPTIONS}
          value={weekdaysToIndexes(validity.weekdays)}
          disabled={disabled}
          onChange={(checked) =>
            onChange({
              ...validity,
              weekdays: indexesToWeekdays(checked.map((value) => Number(value))),
            })
          }
        />
        <FormFieldError message={issueMessage(errors, weekdayField)} />
      </div>

      <div className="settings-field">
        <span className="settings-field-label">日期期限</span>
        <DateRangeInput
          value={[validity.start_date, validity.end_date]}
          disabled={disabled}
          onChange={([start, end]) =>
            onChange({ ...validity, start_date: start, end_date: end })
          }
        />
        <Typography.Text type="secondary" className="settings-row-desc">
          包含起止当天；留空表示不限制。
        </Typography.Text>
        <FormFieldError message={issueMessage(errors, rangeField)} />
      </div>

      <div className="settings-field">
        <span className="settings-field-label">跳过日期</span>
        <DateListInput
          value={validity.skip_dates}
          disabled={disabled}
          onChange={(skip_dates) => onChange({ ...validity, skip_dates })}
        />
        <Typography.Text type="secondary" className="settings-row-desc">
          节假日、请假等不响铃的日期；可多选。
        </Typography.Text>
      </div>
    </div>
  );
}

export function ScheduleSection({
  activeMode,
  status,
  pausedToday,
  pausePending,
  timetableValidity,
  intervalValidity,
  validation,
  disabled = false,
  onValidityChange,
  onTogglePause,
}: ScheduleSectionProps) {
  return (
    <div className="settings-card-body">
      <div className="settings-pause-row">
        <Space wrap size={10}>
          <StatusBadge status={status} />
          <Typography.Text type="secondary">
            {pausedToday
              ? "今天已暂停，剩余时间不会打铃；次日自动恢复。"
              : "今天按时间表正常运行。"}
          </Typography.Text>
          <Button
            icon={pausedToday ? <PlayCircleOutlined /> : <PauseCircleOutlined />}
            loading={pausePending}
            onClick={onTogglePause}
          >
            {pausedToday ? "恢复今天" : "暂停今天"}
          </Button>
        </Space>
        <Typography.Text type="secondary" className="settings-row-desc">
          暂停状态与仪表盘、托盘共用，不会写入配置文件。
        </Typography.Text>
      </div>

      <div className="settings-validity-grid">
        <ValidityEditor
          title="固定课表"
          validity={timetableValidity}
          errors={validation}
          weekdayField="timetable_weekdays"
          rangeField="timetable_range"
          active={activeMode === "timetable"}
          disabled={disabled}
          onChange={(next) => onValidityChange("timetable", next)}
        />
        <ValidityEditor
          title="间隔模式"
          validity={intervalValidity}
          errors={validation}
          weekdayField="interval_weekdays"
          rangeField="interval_range"
          active={activeMode === "interval"}
          disabled={disabled}
          onChange={(next) => onValidityChange("interval", next)}
        />
      </div>

      <Typography.Text type="secondary" className="settings-row-desc">
        这里修改的生效规则会与课表、间隔页面共用；保存后立即重建今天的时间线。
      </Typography.Text>
    </div>
  );
}
