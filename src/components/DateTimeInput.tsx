/**
 * 时间/日期输入封装（S5 共享）。
 *
 * 后端契约使用 `"HH:mm"` 与 `"YYYY-MM-DD"` 字符串，前端表单直接绑定这些字符串，
 * 避免每个页面重复做 Dayjs ↔ string 转换。
 *
 * - {@link TimeInput}：`"HH:mm"`
 * - {@link DateInput}：`"YYYY-MM-DD" | null`
 * - {@link DateRangeInput}：起止日期元组
 * - {@link DateListInput}：多个日期（跳过日期）
 */

import { useMemo } from "react";

import { DatePicker, TimePicker, type TimePickerProps } from "antd";
import dayjs, { type Dayjs } from "dayjs";
import customParseFormat from "dayjs/plugin/customParseFormat";

dayjs.extend(customParseFormat);

export function parseTimeValue(value: string | null | undefined): Dayjs | null {
  if (!value) {
    return null;
  }
  const parsed = dayjs(value, "HH:mm", true);
  return parsed.isValid() ? parsed : null;
}

export function parseDateValue(value: string | null | undefined): Dayjs | null {
  if (!value) {
    return null;
  }
  const parsed = dayjs(value, "YYYY-MM-DD", true);
  return parsed.isValid() ? parsed : null;
}

export interface TimeInputProps {
  value?: string | null;
  onChange?: (value: string | null) => void;
  disabled?: boolean;
  placeholder?: string;
  /** 分钟步长，默认 5；课程时间一般用 5。 */
  minuteStep?: TimePickerProps["minuteStep"];
  allowClear?: boolean;
}

/** `"HH:mm"` 时间输入。 */
export function TimeInput({
  value,
  onChange,
  disabled,
  placeholder = "选择时间",
  minuteStep = 5,
  allowClear = false,
}: TimeInputProps) {
  // 稳定引用：内容不变时复用同一个 Dayjs，避免 rc-picker 每秒按新引用同步、
  // 冲掉面板里尚未按 OK 的临时选择。
  const parsed = useMemo(() => parseTimeValue(value), [value]);

  return (
    <TimePicker
      format="HH:mm"
      value={parsed}
      onChange={(date) => onChange?.(date ? date.format("HH:mm") : null)}
      disabled={disabled}
      placeholder={placeholder}
      minuteStep={minuteStep}
      allowClear={allowClear}
      style={{ width: "100%" }}
    />
  );
}

export interface DateInputProps {
  value?: string | null;
  onChange?: (value: string | null) => void;
  disabled?: boolean;
  placeholder?: string;
  allowClear?: boolean;
}

/** `"YYYY-MM-DD"` 日期输入，可清空。 */
export function DateInput({
  value,
  onChange,
  disabled,
  placeholder = "选择日期",
  allowClear = true,
}: DateInputProps) {
  // 稳定引用：避免父级（每秒 tick）重渲染时 rc-picker 重新同步受控值。
  const parsed = useMemo(() => parseDateValue(value), [value]);

  return (
    <DatePicker
      format="YYYY-MM-DD"
      value={parsed}
      onChange={(date) => onChange?.(date ? date.format("YYYY-MM-DD") : null)}
      disabled={disabled}
      placeholder={placeholder}
      allowClear={allowClear}
      style={{ width: "100%" }}
    />
  );
}

export type DateRangeValue = [string | null, string | null];

export interface DateRangeInputProps {
  value?: DateRangeValue;
  onChange?: (value: DateRangeValue) => void;
  disabled?: boolean;
  placeholder?: [string, string];
}

/** 起止日期（含当天），值以 `"YYYY-MM-DD"` 字符串表示。 */
export function DateRangeInput({
  value,
  onChange,
  disabled,
  placeholder = ["开始日期", "结束日期"],
}: DateRangeInputProps) {
  // 稳定引用：只依赖两个字符串内容，避免每秒重渲染重置未完成的起止选择。
  const range = useMemo<[Dayjs | null, Dayjs | null]>(
    () => [parseDateValue(value?.[0]), parseDateValue(value?.[1])],
    [value?.[0], value?.[1]],
  );

  return (
    <DatePicker.RangePicker
      value={range}
      onChange={(dates) =>
        onChange?.([
          dates?.[0]?.format("YYYY-MM-DD") ?? null,
          dates?.[1]?.format("YYYY-MM-DD") ?? null,
        ])
      }
      format="YYYY-MM-DD"
      disabled={disabled}
      placeholder={placeholder}
      allowClear
      style={{ width: "100%" }}
    />
  );
}

export interface DateListInputProps {
  value?: string[];
  onChange?: (value: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
}

/** 多个日期（如跳过日期）；结果去重并升序。 */
export function DateListInput({
  value = [],
  onChange,
  disabled,
  placeholder = "选择要跳过的日期",
}: DateListInputProps) {
  // 默认参数 `[]` 每次渲染都是新数组，不能直接依赖 value；
  // 用内容键判断是否变化，内容不变时复用 Dayjs 数组（稳定引用）。
  const contentKey = value.join("|");
  const dates = useMemo(
    () =>
      value
        .map((item) => parseDateValue(item))
        .filter((item): item is Dayjs => item !== null),
    [contentKey],
  );

  return (
    <DatePicker
      multiple
      value={dates}
      onChange={(selected) => {
        const list = ((selected ?? []) as Dayjs[]).filter(Boolean);
        const next = Array.from(new Set(list.map((item) => item.format("YYYY-MM-DD")))).sort();
        onChange?.(next);
      }}
      format="YYYY-MM-DD"
      disabled={disabled}
      placeholder={placeholder}
      allowClear
      style={{ width: "100%" }}
    />
  );
}
