/**
 * 全屏提醒设置（S6-a5）。
 *
 * - 总开关 + 6 种事件类型开关；
 * - 自动关闭秒数 0–60（0 = 手动关闭），健康提示开关；
 * - 长时间休息阈值（超过时只发通知，不弹全屏）；
 * - 「预览全屏」调用 `preview_overlay`，失败时给出可操作提示。
 */

import { DesktopOutlined, EyeOutlined } from "@ant-design/icons";
import { Alert, Button, InputNumber, Switch, Typography } from "antd";

import type { BellEventKind, OverlaySettings } from "../../lib/types";
import { EventToggles } from "./EventToggles";
import { clampAutoCloseSec, clampMaxRestOverlayMin } from "./settingsModel";

export interface OverlaySectionProps {
  value: OverlaySettings;
  disabled?: boolean;
  previewing?: boolean;
  issue: string | null;
  onChange: (next: OverlaySettings) => void;
  onPreview: () => void;
  onDismissIssue: () => void;
}

export function OverlaySection({
  value,
  disabled = false,
  previewing = false,
  issue,
  onChange,
  onPreview,
  onDismissIssue,
}: OverlaySectionProps) {
  const toggleEvent = (kind: BellEventKind, checked: boolean) =>
    onChange({ ...value, [kind]: checked });

  return (
    <div className="settings-card-body">
      <div className="settings-row">
        <div className="settings-row-main">
          <span className="settings-row-title">全屏休息提醒</span>
          <Typography.Text type="secondary" className="settings-row-desc">
            到点时用独立置顶窗口覆盖主显示器；默认关闭，避免突然打断。总开关关闭或暂停今天时不弹。
          </Typography.Text>
        </div>
        <Switch
          checked={value.enabled}
          disabled={disabled}
          aria-label="全屏提醒总开关"
          onChange={(enabled) => onChange({ ...value, enabled })}
        />
      </div>

      <div className="settings-subsection">
        <div className="settings-subsection-title">按事件类型</div>
        <EventToggles
          value={value}
          disabled={disabled || !value.enabled}
          ariaPrefix="全屏提醒"
          onChange={toggleEvent}
        />
        {!value.enabled ? (
          <Typography.Text type="secondary" className="settings-row-desc">
            总开关已关闭，事件类型开关暂不生效。
          </Typography.Text>
        ) : null}
      </div>

      <div className="settings-row">
        <div className="settings-row-main">
          <span className="settings-row-title">自动关闭</span>
          <Typography.Text type="secondary" className="settings-row-desc">
            全屏提醒显示的秒数；0 表示只能手动关闭（ESC 或关闭按钮）。
          </Typography.Text>
        </div>
        <div className="settings-number-field">
          <InputNumber
            min={0}
            max={60}
            precision={0}
            value={value.auto_close_sec}
            disabled={disabled}
            aria-label="自动关闭秒数"
            onChange={(next) =>
              onChange({ ...value, auto_close_sec: clampAutoCloseSec(next) })
            }
          />
          <span className="settings-number-unit">秒</span>
        </div>
      </div>

      <div className="settings-row">
        <div className="settings-row-main">
          <span className="settings-row-title">健康提示</span>
          <Typography.Text type="secondary" className="settings-row-desc">
            在全屏提醒中轮换显示远眺、起身、喝水、拉伸等提示。
          </Typography.Text>
        </div>
        <Switch
          checked={value.health_hints}
          disabled={disabled}
          aria-label="健康提示"
          onChange={(health_hints) => onChange({ ...value, health_hints })}
        />
      </div>

      <div className="settings-row">
        <div className="settings-row-main">
          <span className="settings-row-title">长时间休息阈值</span>
          <Typography.Text type="secondary" className="settings-row-desc">
            休息超过该分钟数（如午休）时只发通知、不弹全屏倒计时。默认 60 分钟。
          </Typography.Text>
        </div>
        <div className="settings-number-field">
          <InputNumber
            min={1}
            max={1440}
            precision={0}
            value={value.max_rest_overlay_min}
            disabled={disabled}
            aria-label="长时间休息阈值"
            onChange={(next) =>
              onChange({
                ...value,
                max_rest_overlay_min: clampMaxRestOverlayMin(next),
              })
            }
          />
          <span className="settings-number-unit">分钟</span>
        </div>
      </div>

      {issue ? (
        <Alert
          type="warning"
          showIcon
          closable
          className="settings-inline-alert"
          message="全屏预览未能显示"
          description={issue}
          onClose={onDismissIssue}
        />
      ) : null}

      <div className="settings-actions">
        <Button
          icon={<EyeOutlined />}
          loading={previewing}
          disabled={disabled}
          onClick={onPreview}
        >
          预览全屏提醒
        </Button>
        <Typography.Text type="secondary" className="settings-row-desc settings-inline-hint">
          <DesktopOutlined /> 预览使用已保存的自动关闭秒数；安全桌面、锁屏或独占全屏游戏下可能无法覆盖。
        </Typography.Text>
      </div>
    </div>
  );
}
