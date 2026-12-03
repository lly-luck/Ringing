/**
 * 课表方案信息：名称、生效星期、日期期限、跳过日期（S6-a2）。
 *
 * 所有字段直接绑定草稿字符串，不在这里做转换；错误由页面统一做 zod + 业务校验后传入。
 */

import { Alert, Card, Checkbox, Input, Typography } from "antd";

import {
  DateListInput,
  DateRangeInput,
  FormFieldError,
} from "../../components";
import { WEEKDAY_LABELS } from "../../lib/format";
import type { ScheduleValidity } from "../../lib/types";
import {
  indicesToWeekdays,
  issueFor,
  weekdaysToIndices,
  type ValidationIssue,
} from "./timetable";

export interface ValidityFormProps {
  name: string;
  validity: ScheduleValidity;
  errors: readonly ValidationIssue[];
  warnings: readonly ValidationIssue[];
  disabled?: boolean;
  onNameChange: (name: string) => void;
  onValidityChange: (patch: Partial<ScheduleValidity>) => void;
}

export function ValidityForm({
  name,
  validity,
  errors,
  warnings,
  disabled = false,
  onNameChange,
  onValidityChange,
}: ValidityFormProps) {
  const skipDateWarning = issueFor(warnings, "skip_dates");

  return (
    <Card title="方案信息" className="timetable-card">
      <div className="timetable-field">
        <label className="timetable-label" htmlFor="timetable-plan-name">
          方案名称
        </label>
        <Input
          id="timetable-plan-name"
          value={name}
          maxLength={40}
          showCount
          disabled={disabled}
          placeholder="如：上学日"
          status={issueFor(errors, "name") ? "error" : undefined}
          onChange={(event) => onNameChange(event.target.value)}
        />
        <FormFieldError message={issueFor(errors, "name")?.message} />
      </div>

      <div className="timetable-field">
        <span className="timetable-label">生效星期</span>
        <Checkbox.Group
          className="timetable-weekdays"
          value={weekdaysToIndices(validity.weekdays)}
          disabled={disabled}
          onChange={(values) =>
            onValidityChange({
              weekdays: indicesToWeekdays(values.map((value) => Number(value))),
            })
          }
          options={WEEKDAY_LABELS.map((label, index) => ({ label, value: index }))}
        />
        <FormFieldError message={issueFor(errors, "weekdays")?.message} />
        <Typography.Text type="secondary" className="timetable-hint">
          只有选中的星期会按此课表打铃。
        </Typography.Text>
      </div>

      <div className="timetable-field">
        <span className="timetable-label">日期期限（可选）</span>
        <DateRangeInput
          value={[validity.start_date, validity.end_date]}
          disabled={disabled}
          onChange={([start, end]) =>
            onValidityChange({ start_date: start, end_date: end })
          }
        />
        <FormFieldError message={issueFor(errors, "start_date")?.message} />
        <FormFieldError message={issueFor(errors, "end_date")?.message} />
        <Typography.Text type="secondary" className="timetable-hint">
          包含起止当天；留空表示长期有效。
        </Typography.Text>
      </div>

      <div className="timetable-field">
        <span className="timetable-label">跳过日期（可选）</span>
        <DateListInput
          value={validity.skip_dates}
          disabled={disabled}
          placeholder="选择跳过打铃的日期，如节假日、临时请假"
          onChange={(dates) => onValidityChange({ skip_dates: dates })}
        />
        <FormFieldError message={issueFor(errors, "skip_dates")?.message} />
        {skipDateWarning ? (
          <Alert
            type="warning"
            showIcon
            className="timetable-inline-alert"
            message={skipDateWarning.message}
          />
        ) : null}
        <Typography.Text type="secondary" className="timetable-hint">
          这些日期不会响铃；可多选。
        </Typography.Text>
      </div>
    </Card>
  );
}

export default ValidityForm;
