/**
 * 表单字段错误提示（S5 共享）。
 *
 * 使用 `role="alert"`，屏幕阅读器可感知；不要只把输入框标红。
 */

import { WarningOutlined } from "@ant-design/icons";
import type { ReactNode } from "react";

export interface FormFieldErrorProps {
  message?: ReactNode;
  className?: string;
}

export function FormFieldError({ message, className }: FormFieldErrorProps) {
  if (!message) {
    return null;
  }
  return (
    <div
      role="alert"
      className={["form-field-error", className].filter(Boolean).join(" ")}
    >
      <WarningOutlined aria-hidden />
      <span>{message}</span>
    </div>
  );
}
