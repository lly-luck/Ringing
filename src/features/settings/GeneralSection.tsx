/**
 * 通用设置（S6-a5）：自启、启动最小化、关闭到托盘、主题、语言。
 *
 * 这些字段保存后由后端接线（S5）：
 * - `autostart` 变化会写/删 HKCU Run，失败通过 `app://error` 顶部提示；
 * - `start_minimized` / `close_to_tray` 在下次启动/关闭窗口时生效；
 * - `theme` 保存后由 `AppThemeProvider` 立即应用。
 */

import { Select, Segmented, Switch, Typography } from "antd";

import type { GeneralSettings, Theme } from "../../lib/types";

const THEME_OPTIONS: { label: string; value: Theme }[] = [
  { label: "跟随系统", value: "system" },
  { label: "浅色", value: "light" },
  { label: "深色", value: "dark" },
];

const LANGUAGE_OPTIONS = [{ label: "简体中文", value: "zh-CN" }];

export interface GeneralSectionProps {
  value: GeneralSettings;
  disabled?: boolean;
  onChange: (next: GeneralSettings) => void;
}

export function GeneralSection({ value, disabled = false, onChange }: GeneralSectionProps) {
  return (
    <div className="settings-card-body">
      <div className="settings-row">
        <div className="settings-row-main">
          <span className="settings-row-title">开机自启</span>
          <Typography.Text type="secondary" className="settings-row-desc">
            登录 Windows 时自动启动课间铃并最小化到托盘。写入当前用户启动项，失败会在顶部提示。
          </Typography.Text>
        </div>
        <Switch
          checked={value.autostart}
          disabled={disabled}
          aria-label="开机自启"
          onChange={(autostart) => onChange({ ...value, autostart })}
        />
      </div>

      <div className="settings-row">
        <div className="settings-row-main">
          <span className="settings-row-title">启动最小化</span>
          <Typography.Text type="secondary" className="settings-row-desc">
            启动后直接隐藏到托盘，打铃仍会按计划进行。
          </Typography.Text>
        </div>
        <Switch
          checked={value.start_minimized}
          disabled={disabled}
          aria-label="启动最小化"
          onChange={(start_minimized) => onChange({ ...value, start_minimized })}
        />
      </div>

      <div className="settings-row">
        <div className="settings-row-main">
          <span className="settings-row-title">关闭到托盘</span>
          <Typography.Text type="secondary" className="settings-row-desc">
            开启：关闭主窗口时隐藏到托盘，打铃继续；关闭：关闭窗口即退出应用。退出只能从托盘菜单。
          </Typography.Text>
        </div>
        <Switch
          checked={value.close_to_tray}
          disabled={disabled}
          aria-label="关闭到托盘"
          onChange={(close_to_tray) => onChange({ ...value, close_to_tray })}
        />
      </div>

      <div className="settings-row">
        <div className="settings-row-main">
          <span className="settings-row-title">主题</span>
          <Typography.Text type="secondary" className="settings-row-desc">
            保存后立即应用；「跟随系统」会随 Windows 浅色/深色设置切换。
          </Typography.Text>
        </div>
        <Segmented
          options={THEME_OPTIONS}
          value={value.theme}
          disabled={disabled}
          aria-label="主题"
          onChange={(theme) => onChange({ ...value, theme: theme as Theme })}
        />
      </div>

      <div className="settings-row">
        <div className="settings-row-main">
          <span className="settings-row-title">语言</span>
          <Typography.Text type="secondary" className="settings-row-desc">
            首版仅提供简体中文；更多语言留待后续版本。
          </Typography.Text>
        </div>
        <Select
          className="settings-language-select"
          options={LANGUAGE_OPTIONS}
          value={value.language}
          disabled
          aria-label="语言"
        />
      </div>
    </div>
  );
}
