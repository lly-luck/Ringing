//! 托盘常驻菜单（PROJECT_PLAN 5.8）。
//!
//! 菜单结构：
//!
//! ```text
//! 课间铃 · 运行中
//! 下一铃：--
//! ─────────────
//! 打开主界面
//! 暂停今天          [勾选]
//! 打铃总开关        [勾选]
//! ─────────────
//! 退出
//! ```
//!
//! - 左键单击：显示/隐藏主窗口；右键：弹出菜单（Tauri 默认行为）。
//! - 「暂停今天」「打铃总开关」在 S4/S5 接线前只维护本模块内存状态并即时更新勾选。
//!   业务接管入口是 [`TrayActionSink`]：S5 在 `AppState` 初始化后调用
//!   [`set_action_sink`] 注册实现，托盘事件随后走与 IPC 相同的业务函数。
//! - 「退出」只在菜单触发；总开关仍开启时二次确认，文案说明「退出后将不再打铃」。
//! - 托盘文案由调度器通过 [`update_tray_status`] 刷新（契约 6.4）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::config::TrayStatus;
use crate::platform::{window, PlatformError};

const TRAY_ID: &str = "classbell-main";
const ID_STATUS: &str = "tray.status";
const ID_NEXT: &str = "tray.next";
const ID_OPEN: &str = "tray.open";
const ID_PAUSE: &str = "tray.pause-today";
const ID_ENABLED: &str = "tray.enabled";
const ID_QUIT: &str = "tray.quit";

const DEFAULT_STATUS_TEXT: &str = "课间铃 · 运行中";
const PLACEHOLDER_NEXT_TEXT: &str = "下一铃：--";

/// 托盘业务动作接收方。
///
/// S5 的 `AppState` 就绪后实现该 trait 并通过 [`set_action_sink`] 注册，
/// 使托盘勾选与 IPC 命令共用同一业务函数（契约 6.4）。注册前托盘只改内存状态。
pub trait TrayActionSink: Send + Sync {
    /// 用户切换总开关（`enabled` 是新值）。
    fn set_enabled(&self, app: &AppHandle, enabled: bool);
    /// 用户切换「暂停今天」（`paused` 是新值）。
    fn set_paused_today(&self, app: &AppHandle, paused: bool);
}

/// 托盘菜单句柄与内存状态；由 [`setup_tray`] 注册为 Tauri managed state。
struct TrayState {
    status_item: MenuItem<Wry>,
    next_item: MenuItem<Wry>,
    pause_item: CheckMenuItem<Wry>,
    enabled_item: CheckMenuItem<Wry>,
    /// 持有 TrayIcon 防止其被回收（Tauri 在最后一个实例 drop 时移除图标）。
    icon: Mutex<Option<TrayIcon<Wry>>>,
    action_sink: Mutex<Option<Arc<dyn TrayActionSink>>>,
    /// 与 `AppConfig.enabled` 默认值一致；S5 通过 `update_tray_status` 同步。
    enabled: AtomicBool,
    paused_today: AtomicBool,
}

impl TrayState {
    fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    fn is_paused_today(&self) -> bool {
        self.paused_today.load(Ordering::Relaxed)
    }

    fn lock_icon(&self) -> Result<MutexGuard<'_, Option<TrayIcon<Wry>>>, PlatformError> {
        self.icon
            .lock()
            .map_err(|_| PlatformError::Tray("托盘图标锁已中毒".to_owned()))
    }

    fn action_sink(&self) -> Option<Arc<dyn TrayActionSink>> {
        self.action_sink
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }
}

/// 创建托盘菜单与事件；由 `lib.rs` 的 setup 调用一次。
pub fn setup_tray(app: &AppHandle) -> tauri::Result<TrayIcon<Wry>> {
    let status_item = MenuItem::with_id(app, ID_STATUS, DEFAULT_STATUS_TEXT, false, None::<&str>)?;
    let next_item = MenuItem::with_id(app, ID_NEXT, PLACEHOLDER_NEXT_TEXT, false, None::<&str>)?;
    let open_item = MenuItem::with_id(app, ID_OPEN, "打开主界面", true, None::<&str>)?;
    let pause_item =
        CheckMenuItem::with_id(app, ID_PAUSE, "暂停今天", true, false, None::<&str>)?;
    let enabled_item =
        CheckMenuItem::with_id(app, ID_ENABLED, "打铃总开关", true, true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, ID_QUIT, "退出", true, None::<&str>)?;
    let separator_top = PredefinedMenuItem::separator(app)?;
    let separator_bottom = PredefinedMenuItem::separator(app)?;

    let items: [&dyn IsMenuItem<Wry>; 8] = [
        &status_item,
        &next_item,
        &separator_top,
        &open_item,
        &pause_item,
        &enabled_item,
        &separator_bottom,
        &quit_item,
    ];
    let menu = Menu::with_items(app, &items)?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip(DEFAULT_STATUS_TEXT)
        .show_menu_on_left_click(false)
        .on_menu_event(on_menu_event)
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => window::toggle_main_window(tray.app_handle()),
            // Windows 双击会先发两次 Click 再发 DoubleClick；最后一次补偿为显示。
            TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => window::show_main_window(tray.app_handle()),
            _ => {}
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let tray = builder.build(app)?;

    app.manage(TrayState {
        status_item,
        next_item,
        pause_item,
        enabled_item,
        icon: Mutex::new(Some(tray.clone())),
        action_sink: Mutex::new(None),
        enabled: AtomicBool::new(true),
        paused_today: AtomicBool::new(false),
    });

    Ok(tray)
}

/// 调度器/命令层刷新托盘文案与勾选状态（契约 6.4）。
pub fn update_tray_status(app: &AppHandle, status: &TrayStatus) -> Result<(), PlatformError> {
    let state = app
        .try_state::<TrayState>()
        .ok_or_else(|| PlatformError::Tray("托盘尚未初始化".to_owned()))?;

    let status_text = if status.status_text.trim().is_empty() {
        DEFAULT_STATUS_TEXT
    } else {
        status.status_text.trim()
    };
    let tooltip = if status.tooltip.trim().is_empty() {
        status_text
    } else {
        status.tooltip.trim()
    };

    state.status_item.set_text(status_text)?;
    state.next_item.set_text(format_next_line(status))?;
    state.pause_item.set_checked(status.paused_today)?;
    state.enabled_item.set_checked(status.enabled)?;
    state.enabled.store(status.enabled, Ordering::Relaxed);
    state
        .paused_today
        .store(status.paused_today, Ordering::Relaxed);

    if let Some(icon) = state.lock_icon()?.as_ref() {
        icon.set_tooltip(Some(tooltip))?;
    }

    Ok(())
}

/// 注册托盘业务接收方；S5 的 `AppState` 初始化后调用。
///
/// 重复调用会覆盖旧实现。未注册时托盘动作只更新本模块内存状态。
pub fn set_action_sink(
    app: &AppHandle,
    sink: Arc<dyn TrayActionSink>,
) -> Result<(), PlatformError> {
    let state = app
        .try_state::<TrayState>()
        .ok_or_else(|| PlatformError::Tray("托盘尚未初始化".to_owned()))?;
    let mut guard = state
        .action_sink
        .lock()
        .map_err(|_| PlatformError::Tray("托盘动作锁已中毒".to_owned()))?;
    *guard = Some(sink);
    Ok(())
}

fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        ID_OPEN => window::show_main_window(app),
        ID_PAUSE => toggle_pause_today(app),
        ID_ENABLED => toggle_enabled(app),
        ID_QUIT => request_quit(app),
        // 状态行、下一铃行、分隔符不响应。
        _ => {}
    }
}

/// TODO(S5)：AppState 就绪后由 `TrayActionSink` 接管，把这里的开关写入
/// `config.json` 并刷新运行时/调度器；在此之前仅内存状态有效。
fn toggle_pause_today(app: &AppHandle) {
    let Some(state) = app.try_state::<TrayState>() else {
        return;
    };
    let next = !state.is_paused_today();
    state.paused_today.store(next, Ordering::Relaxed);
    let _ = state.pause_item.set_checked(next);

    match state.action_sink() {
        Some(sink) => sink.set_paused_today(app, next),
        None => log::info!(
            "托盘「暂停今天」已切换为 {next}（仅内存状态；TODO(S5) 接入 AppState 后持久化）"
        ),
    }
}

/// TODO(S5)：同 [`toggle_pause_today`]，接管后写入 `config.enabled` 并通知调度器。
fn toggle_enabled(app: &AppHandle) {
    let Some(state) = app.try_state::<TrayState>() else {
        return;
    };
    let next = !state.is_enabled();
    state.enabled.store(next, Ordering::Relaxed);
    let _ = state.enabled_item.set_checked(next);

    match state.action_sink() {
        Some(sink) => sink.set_enabled(app, next),
        None => log::info!(
            "托盘「打铃总开关」已切换为 {next}（仅内存状态；TODO(S5) 接入 AppState 后持久化）"
        ),
    }
}

/// 退出流程：只能从托盘菜单进入；总开关仍开启时二次确认。
fn request_quit(app: &AppHandle) {
    let enabled = app
        .try_state::<TrayState>()
        .map(|state| state.is_enabled())
        .unwrap_or(true);

    if !enabled {
        app.exit(0);
        return;
    }

    let handle = app.clone();
    app.dialog()
        .message("打铃总开关仍开启。退出后将不再打铃，确定退出课间铃吗？")
        .title("退出课间铃")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "退出".to_owned(),
            "取消".to_owned(),
        ))
        .show(move |confirmed| {
            if confirmed {
                handle.exit(0);
            }
        });
}

/// 第二行文案：暂停/关闭时优先说明原因，其次展示下一铃与倒计时。
fn format_next_line(status: &TrayStatus) -> String {
    if !status.enabled {
        return "下一铃：打铃已关闭".to_owned();
    }
    if status.paused_today {
        return "下一铃：今天已暂停".to_owned();
    }

    match &status.next_event {
        None => "下一铃：暂无".to_owned(),
        Some(next) => {
            let remaining = format_remaining(next.seconds_until);
            format!("下一铃：{} {}（还有 {remaining}）", next.label, next.at)
        }
    }
}

fn format_remaining(seconds_until: i64) -> String {
    if seconds_until <= 0 {
        return "即将".to_owned();
    }
    if seconds_until < 60 {
        return "不到 1 分钟".to_owned();
    }

    // 向上取整，避免 59.2 秒显示为「0 分钟」。
    let total_minutes = (seconds_until + 59) / 60;
    if total_minutes < 60 {
        return format!("{total_minutes} 分钟");
    }

    let hours = total_minutes / 60;
    let minutes = total_minutes % 60;
    if minutes == 0 {
        format!("{hours} 小时")
    } else {
        format!("{hours} 小时 {minutes} 分钟")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ActiveMode, BellEventKind, NextEvent};
    use chrono::NaiveDate;

    fn next_event(seconds_until: i64) -> NextEvent {
        NextEvent {
            key: "2026-12-02|timetable:period-1:end|10:05".to_owned(),
            kind: BellEventKind::ClassEnd,
            label: "下课 10 分钟".to_owned(),
            date: NaiveDate::from_ymd_opt(2026, 12, 2).unwrap(),
            at: "10:05".to_owned(),
            seconds_until,
        }
    }

    fn status() -> TrayStatus {
        TrayStatus {
            status_text: "课间铃 · 运行中".to_owned(),
            tooltip: "课间铃 · 运行中".to_owned(),
            enabled: true,
            paused_today: false,
            mode: ActiveMode::Timetable,
            next_event: None,
        }
    }

    #[test]
    fn next_line_placeholder_when_no_event() {
        assert_eq!(format_next_line(&status()), "下一铃：暂无");
    }

    #[test]
    fn next_line_shows_event_and_minutes() {
        let mut value = status();
        value.next_event = Some(next_event(12 * 60 + 5));
        assert_eq!(
            format_next_line(&value),
            "下一铃：下课 10 分钟 10:05（还有 13 分钟）"
        );
    }

    #[test]
    fn next_line_handles_imminent_and_hour_scale() {
        assert_eq!(format_remaining(0), "即将");
        assert_eq!(format_remaining(30), "不到 1 分钟");
        assert_eq!(format_remaining(3600), "1 小时");
        assert_eq!(format_remaining(3900), "1 小时 5 分钟");
    }

    #[test]
    fn next_line_explains_disabled_and_paused() {
        let mut value = status();
        value.enabled = false;
        value.next_event = Some(next_event(60));
        assert_eq!(format_next_line(&value), "下一铃：打铃已关闭");

        let mut value = status();
        value.paused_today = true;
        value.next_event = Some(next_event(60));
        assert_eq!(format_next_line(&value), "下一铃：今天已暂停");
    }
}
