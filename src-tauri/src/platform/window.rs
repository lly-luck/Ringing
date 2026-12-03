//! 主窗口生命周期：显示/隐藏、关闭到托盘、`--minimized` 启动。
//!
//! 约定（PROJECT_PLAN 5.8）：
//! - 关闭主窗口 = 隐藏到托盘，不退出进程；
//! - 退出只能从托盘菜单触发；
//! - 自启参数 `--minimized` 启动后直接进托盘。
//!
//! 首次隐藏时发送一次 `tray://hidden` 事件（无 payload），由前端展示
//! 「打铃仍会继续」提示。事件只在每个进程生命周期内发送一次；跨会话持久化
//! 提示状态需要配置层支持，留给 S5 决定是否用 `first_run_completed` 扩展。

use std::ffi::OsStr;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WindowEvent};

/// 主窗口 label，与 `tauri.conf.json` 一致。
pub const MAIN_WINDOW_LABEL: &str = "main";

/// 自启/启动最小化参数。
pub const MINIMIZED_ARG: &str = "--minimized";

/// 首次隐藏提示事件名。
pub const HIDDEN_EVENT: &str = "tray://hidden";

/// 每个进程只发一次托盘提示。
#[derive(Default)]
struct WindowState {
    hidden_hint_sent: AtomicBool,
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(MAIN_WINDOW_LABEL)
}

/// 显示并聚焦主窗口；已最小化时先还原。
pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = main_window(app) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 隐藏主窗口到托盘；不关闭 WebView，前端状态保留。
pub fn hide_main_window(app: &AppHandle) {
    if let Some(window) = main_window(app) {
        let _ = window.hide();
    }
}

/// 托盘左键行为：可见则隐藏，隐藏/最小化则显示。
pub fn toggle_main_window(app: &AppHandle) {
    let Some(window) = main_window(app) else {
        return;
    };
    let visible = window.is_visible().unwrap_or(false);
    let minimized = window.is_minimized().unwrap_or(false);
    if visible && !minimized {
        let _ = window.hide();
    } else {
        show_main_window(app);
    }
}

/// 拦截主窗口关闭请求，改为隐藏到托盘。
///
/// 退出流程不走窗口关闭：托盘菜单确认后直接 `AppHandle::exit`，
/// 因此这里无条件阻止关闭。
pub fn install_close_handler(app: &AppHandle) -> tauri::Result<()> {
    app.manage(WindowState::default());

    if let Some(window) = main_window(app) {
        let handle = app.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // S5：`general.close_to_tray=false` 时关闭窗口即退出应用；
                // 配置尚未加载（启动早期）时默认保持「关闭到托盘」。
                if !close_to_tray(&handle) {
                    handle.exit(0);
                    return;
                }

                api.prevent_close();
                hide_main_window(&handle);

                let state = handle.state::<WindowState>();
                if !state.hidden_hint_sent.swap(true, Ordering::Relaxed) {
                    match handle.emit(HIDDEN_EVENT, ()) {
                        Ok(()) => log::info!("主窗口首次隐藏到托盘，已发送 {HIDDEN_EVENT}"),
                        Err(err) => log::warn!("发送 {HIDDEN_EVENT} 失败：{err}"),
                    }
                }
            }
        });
    }

    Ok(())
}

/// 读取 `general.close_to_tray`；配置或状态不可用时按默认 `true` 处理。
fn close_to_tray(app: &AppHandle) -> bool {
    app.try_state::<crate::commands::AppState>()
        .and_then(|state| state.config.read().ok().map(|config| config.general.close_to_tray))
        .unwrap_or(true)
}

/// 启动参数是否包含 `--minimized`。
pub fn has_minimized_arg<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let flag = OsStr::new(MINIMIZED_ARG);
    args.into_iter().any(|arg| arg.as_ref() == flag)
}

/// 按启动参数决定主窗口初始可见性；由 `lib.rs` 的 setup 调用一次。
///
/// `tauri.conf.json` 把主窗口设为 `visible: false`，避免自启时先闪现窗口再隐藏。
/// - 带 `--minimized`：保持隐藏，只留托盘；
/// - 普通启动：显示并聚焦主窗口。
///
/// 注意：配置项 `general.start_minimized` 的持久化启动最小化由 S5 在加载配置后
/// 决定是否再次调用 [`hide_main_window`]；本函数只处理命令行参数。
pub fn apply_startup_visibility(app: &AppHandle) {
    if has_minimized_arg(std::env::args_os()) {
        hide_main_window(app);
    } else {
        show_main_window(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_minimized_argument() {
        assert!(has_minimized_arg(["ClassBell.exe", "--minimized"]));
        assert!(has_minimized_arg(["--minimized"]));
        assert!(!has_minimized_arg(["ClassBell.exe"]));
        assert!(!has_minimized_arg(["ClassBell.exe", "--minimized=false"]));
        assert!(!has_minimized_arg(["ClassBell.exe", "minimized"]));
    }
}
