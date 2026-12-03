/**
 * 按事件类型的开关网格（通知与全屏共用，S6-a5）。
 *
 * 类型与顺序来自 `SETTINGS_EVENT_KINDS`；事件中文名复用 `eventKindLabel`，
 * 不在页面里重复硬编码。开关带 `aria-label`，便于键盘与自动化测试定位。
 */

import { Switch } from "antd";

import { eventKindLabel } from "../../lib/format";
import type { BellEventKind } from "../../lib/types";
import { SETTINGS_EVENT_KINDS } from "./settingsModel";

export type EventSwitchValues = Record<BellEventKind, boolean>;

export interface EventTogglesProps {
  value: EventSwitchValues;
  disabled?: boolean;
  /** 无障碍前缀，如「通知」「全屏提醒」。 */
  ariaPrefix: string;
  onChange: (kind: BellEventKind, checked: boolean) => void;
}

export function EventToggles({
  value,
  disabled = false,
  ariaPrefix,
  onChange,
}: EventTogglesProps) {
  return (
    <div className="settings-toggle-grid">
      {SETTINGS_EVENT_KINDS.map((kind) => (
        <label key={kind} className="settings-toggle">
          <span className="settings-toggle-label">{eventKindLabel(kind)}</span>
          <Switch
            size="small"
            checked={value[kind]}
            disabled={disabled}
            aria-label={`${ariaPrefix}：${eventKindLabel(kind)}`}
            onChange={(checked) => onChange(kind, checked)}
          />
        </label>
      ))}
    </div>
  );
}
