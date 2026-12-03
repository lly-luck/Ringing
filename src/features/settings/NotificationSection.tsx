/**
 * 通知设置（S6-a5）。
 *
 * - 总开关 + 6 种事件类型开关；
 * - 说明 Windows 通知为静音发送，避免与铃声叠音；
 * - 「发送测试通知」调用 `test_notification`，失败时给出可操作提示。
 */

import { BellOutlined, SendOutlined } from "@ant-design/icons";
import { Alert, Button, Switch, Typography } from "antd";

import type { BellEventKind, NotificationSettings } from "../../lib/types";
import { EventToggles } from "./EventToggles";

export interface NotificationSectionProps {
  value: NotificationSettings;
  disabled?: boolean;
  testing?: boolean;
  /** 测试失败后的可操作提示；成功或关闭后为 null。 */
  issue: string | null;
  onChange: (next: NotificationSettings) => void;
  onTest: () => void;
  onDismissIssue: () => void;
}

export function NotificationSection({
  value,
  disabled = false,
  testing = false,
  issue,
  onChange,
  onTest,
  onDismissIssue,
}: NotificationSectionProps) {
  const toggleEvent = (kind: BellEventKind, checked: boolean) =>
    onChange({ ...value, [kind]: checked });

  return (
    <div className="settings-card-body">
      <div className="settings-row">
        <div className="settings-row-main">
          <span className="settings-row-title">系统通知</span>
          <Typography.Text type="secondary" className="settings-row-desc">
            到点时在 Windows 通知中心弹出提醒；关闭后不影响铃声与全屏提醒。
          </Typography.Text>
        </div>
        <Switch
          checked={value.enabled}
          disabled={disabled}
          aria-label="通知总开关"
          onChange={(enabled) => onChange({ ...value, enabled })}
        />
      </div>

      <div className="settings-subsection">
        <div className="settings-subsection-title">按事件类型</div>
        <EventToggles
          value={value}
          disabled={disabled || !value.enabled}
          ariaPrefix="通知"
          onChange={toggleEvent}
        />
        {!value.enabled ? (
          <Typography.Text type="secondary" className="settings-row-desc">
            总开关已关闭，事件类型开关暂不生效。
          </Typography.Text>
        ) : null}
      </div>

      <Alert
        type="info"
        showIcon
        className="settings-inline-alert"
        message="通知以静音方式发送"
        description={
          <span>
            为避免与铃声叠音，Windows 通知使用静音 Toast。系统「专注助手 / 勿扰」可能拦截横幅，
            但不会影响铃声与全屏提醒。建议在安装版中发送测试通知，确认 AUMID 与通知权限正常。
          </span>
        }
      />

      {issue ? (
        <Alert
          type="warning"
          showIcon
          closable
          className="settings-inline-alert"
          message="测试通知未发送成功"
          description={issue}
          onClose={onDismissIssue}
        />
      ) : null}

      <div className="settings-actions">
        <Button
          icon={<SendOutlined />}
          loading={testing}
          disabled={disabled}
          onClick={onTest}
        >
          发送测试通知
        </Button>
        <Typography.Text type="secondary" className="settings-row-desc settings-inline-hint">
          <BellOutlined /> 开发模式下通知可能显示 PowerShell 名称，验收请使用安装版。
        </Typography.Text>
      </div>
    </div>
  );
}
