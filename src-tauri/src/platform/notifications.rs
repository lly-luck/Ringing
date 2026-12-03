//! Windows 系统通知（静音 Toast）与进程 AUMID。
//!
//! 设计要点（PROJECT_PLAN 5.5 / 7.5，契约 6.5）：
//! - v0.1 Windows 通知始终静音（`Toast::sound(None)`），避免与应用铃声叠音；
//! - release 使用应用 identifier `com.classbell.app`，debug 退回 PowerShell AUMID
//!   以便未安装的开发版本也能弹 Toast；
//! - Toast 点击通过 `on_activated` 聚焦主窗口，但该行为不是关键路径：
//!   聚焦失败只记录日志，不影响打铃；
//! - 通知不可用（AUMID 未注册、系统/用户禁用、组策略、Toast 发送失败）返回
//!   [`NotificationError`]，调用方只把它当作“通知失败”，音频与全屏继续工作。
//!
//! AUMID 是 Windows Toast 的硬门槛。安装器（Tauri 默认 NSIS 模板）会创建带
//! `System.AppUserModel.ID` 的开始菜单快捷方式；进程侧必须在创建任何窗口前调用
//! `SetCurrentProcessExplicitAppUserModelID`（见 [`init_aumid`]，由 `lib.rs` 在
//! `App::run` 之前调用）。

use std::sync::Arc;

use thiserror::Error;

use crate::config::{BellEventKind, CommandError, ErrorCode, NotificationPayload};

/// release 构建使用的应用 identifier，与 `tauri.conf.json` / NSIS `BUNDLEID` 一致。
pub const RELEASE_APP_ID: &str = "com.classbell.app";

/// 通知模块的结构化错误。
#[derive(Debug, Error)]
pub enum NotificationError {
    /// 系统/用户/组策略禁用了该应用的通知（Toast 会被静默丢弃）。
    #[error("系统通知已被禁用：{reason}")]
    Suppressed {
        /// 面向用户的原因，如「系统设置关闭了通知」。
        reason: String,
    },
    /// 通知能力不可用（AUMID 未注册、平台不支持、WinRT 初始化失败等）。
    #[error("系统通知不可用：{0}")]
    Unavailable(String),
    /// Toast 发送失败（WinRT / Shell 返回错误）。
    #[error("系统通知发送失败：{0}")]
    Winrt(String),
    /// 通知相关文件/资源 I/O 失败。
    #[error("系统通知 I/O 错误：{0}")]
    Io(String),
}

impl NotificationError {
    /// 映射到契约中的稳定错误码。
    pub const fn code(&self) -> ErrorCode {
        match self {
            Self::Io(_) => ErrorCode::IoError,
            Self::Suppressed { .. } | Self::Unavailable(_) | Self::Winrt(_) => {
                ErrorCode::NotificationUnavailable
            }
        }
    }
}

impl From<NotificationError> for CommandError {
    fn from(value: NotificationError) -> Self {
        Self::new(value.code(), value.to_string())
    }
}

/// 通知发送抽象。未来 macOS / 移动端替换为官方插件实现。
pub trait Notifier: Send + Sync {
    /// 发送一条系统通知。失败时调用方应只降级通知，不影响音频与全屏。
    fn notify(&self, payload: &NotificationPayload) -> Result<(), NotificationError>;
}

/// 当前构建应使用的 AUMID。
///
/// - release：`com.classbell.app`，与安装器写入快捷方式的值一致；
/// - debug：PowerShell AUMID 兜底，让 `tauri dev` 在未安装时也能看到 Toast
///   （来源会显示为 Windows PowerShell，这是开发期预期行为）。
pub fn app_id_for_build() -> &'static str {
    #[cfg(windows)]
    {
        if cfg!(debug_assertions) {
            tauri_winrt_notification::Toast::POWERSHELL_APP_ID
        } else {
            RELEASE_APP_ID
        }
    }
    #[cfg(not(windows))]
    {
        RELEASE_APP_ID
    }
}

/// 创建窗口前调用，注册进程级 AppUserModelID。
///
/// 必须在 Tauri 创建主窗口之前执行（`lib.rs` 在 `App::run` 前调用）。失败不阻断启动：
/// 应用仍可打铃，只是 Toast 可能显示为错误来源或被系统丢弃。
pub fn init_aumid(app_id: &str) -> Result<(), NotificationError> {
    if app_id.trim().is_empty() {
        return Err(NotificationError::Unavailable("AUMID 不能为空".to_owned()));
    }

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;

        #[link(name = "shell32")]
        unsafe extern "system" {
            /// <https://learn.microsoft.com/windows/win32/api/shobjidl_core/nf-shobjidl_core-setcurrentprocessexplicitappusermodelid>
            fn SetCurrentProcessExplicitAppUserModelID(app_id: *const u16) -> i32;
        }

        let wide: Vec<u16> = std::ffi::OsStr::new(app_id)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // HRESULT >= 0 表示成功。
        let hr = unsafe { SetCurrentProcessExplicitAppUserModelID(wide.as_ptr()) };
        if hr < 0 {
            return Err(NotificationError::Unavailable(format!(
                "SetCurrentProcessExplicitAppUserModelID 失败（HRESULT 0x{:08X}）",
                hr as u32
            )));
        }
        log::info!("进程 AUMID 已设置为 {app_id}");
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = app_id;
        Err(NotificationError::Unavailable(
            "当前平台不支持 Windows Toast 通知".to_owned(),
        ))
    }
}

/// Windows 通知实现（基于 `tauri-winrt-notification` + WinRT Toast API）。
pub struct WindowsNotifier {
    app_id: String,
    on_activate: Arc<dyn Fn() + Send + Sync>,
}

impl WindowsNotifier {
    /// `app_id` 一般传 [`app_id_for_build`]；`on_activate` 在用户点击通知时调用。
    ///
    /// 构造不会访问系统 API，因此可在 `AppState` 初始化时安全调用。
    pub fn new(
        app_id: &str,
        on_activate: Box<dyn Fn() + Send + Sync>,
    ) -> Result<Self, NotificationError> {
        if app_id.trim().is_empty() {
            return Err(NotificationError::Unavailable("AUMID 不能为空".to_owned()));
        }
        Ok(Self {
            app_id: app_id.to_owned(),
            on_activate: Arc::from(on_activate),
        })
    }

    /// 当前实例使用的 AUMID。
    pub fn app_id(&self) -> &str {
        &self.app_id
    }
}

#[cfg(windows)]
impl Notifier for WindowsNotifier {
    fn notify(&self, payload: &NotificationPayload) -> Result<(), NotificationError> {
        use tauri_winrt_notification::{Duration, Toast};

        check_notification_setting(&self.app_id)?;

        let on_activate = Arc::clone(&self.on_activate);
        let toast = Toast::new(&self.app_id)
            .title(&payload.title)
            .text1(&payload.body)
            .duration(Duration::Short)
            // v0.1 恒静音：即使 payload.silent 为 false 也不播放通知音，
            // 避免与铃声叠加（PROJECT_PLAN 5.5 / 7.5）。
            .sound(None)
            .on_activated(move |_action| {
                on_activate();
                Ok(())
            });

        match toast.show() {
            Ok(()) => Ok(()),
            Err(err) => {
                let error = match &err {
                    tauri_winrt_notification::Error::Io(io) => {
                        NotificationError::Io(io.to_string())
                    }
                    _ => NotificationError::Winrt(err.to_string()),
                };
                log::warn!(
                    "Toast 发送失败（aumid={}，event_key={}）：{error}",
                    self.app_id,
                    payload.event_key
                );
                Err(error)
            }
        }
    }
}

/// 发送前检查系统是否禁用了该应用的通知。
///
/// 只能检测“通知被禁用”（应用/用户/组策略/清单），检测不到专注助手（勿扰）
/// 的静默拦截——那种情况下 Toast API 仍会成功，需要用户在设置页自行排查。
#[cfg(windows)]
fn check_notification_setting(app_id: &str) -> Result<(), NotificationError> {
    use windows::UI::Notifications::{NotificationSetting, ToastNotificationManager};
    use windows::core::HSTRING;

    let notifier = match ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))
    {
        Ok(notifier) => notifier,
        Err(err) => {
            // 开发期 / AUMID 尚未被系统识别时仍尝试发送，避免误判。
            log::debug!("查询 ToastNotifier 失败（继续发送）：{err}");
            return Ok(());
        }
    };

    let setting = match notifier.Setting() {
        Ok(setting) => setting,
        Err(err) => {
            log::debug!("查询通知设置失败（继续发送）：{err}");
            return Ok(());
        }
    };

    if setting == NotificationSetting::Enabled {
        return Ok(());
    }

    let reason = match setting.0 {
        1 => "系统设置关闭了本应用的通知",
        2 => "系统设置关闭了当前用户的通知",
        3 => "组织策略禁用了通知",
        4 => "应用清单禁用了通知",
        _ => "系统通知不可用",
    };
    log::warn!("Toast 被系统设置拦截（aumid={app_id}）：{reason}");
    Err(NotificationError::Suppressed {
        reason: reason.to_owned(),
    })
}

#[cfg(not(windows))]
impl Notifier for WindowsNotifier {
    fn notify(&self, _payload: &NotificationPayload) -> Result<(), NotificationError> {
        Err(NotificationError::Unavailable(
            "当前平台不支持 Windows Toast 通知".to_owned(),
        ))
    }
}

/// 设置页「发送测试通知」使用固定示例内容。
///
/// 由 S5 暴露为 `test_notification` 命令，供 S6-a5 设置页调用。返回错误时前端
/// 应提示「勿扰/安装版限制」，不要影响铃声与全屏功能。
pub fn test_notification(app: &tauri::AppHandle) -> Result<(), NotificationError> {
    let app_for_focus = app.clone();
    let notifier = WindowsNotifier::new(
        app_id_for_build(),
        Box::new(move || crate::platform::window::show_main_window(&app_for_focus)),
    )?;

    let payload = test_payload();
    match notifier.notify(&payload) {
        Ok(()) => {
            log::info!("测试通知已发送（aumid={}）", notifier.app_id());
            Ok(())
        }
        Err(err) => {
            log::warn!("测试通知发送失败：{err}");
            Err(err)
        }
    }
}

/// 固定示例内容，与 PROJECT_PLAN 5.5 的文案一致。
fn test_payload() -> NotificationPayload {
    NotificationPayload {
        kind: BellEventKind::ClassStart,
        event_key: "test|notification|09:00".to_owned(),
        title: "上课铃 · 第 3 节 数学".to_owned(),
        body: "09:00–09:45 · 下一铃 09:55".to_owned(),
        at: "09:00".to_owned(),
        next_at: Some("09:55".to_owned()),
        next_label: Some("第 4 节 语文".to_owned()),
        silent: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_profile_selects_expected_app_id() {
        #[cfg(windows)]
        {
            if cfg!(debug_assertions) {
                assert_eq!(
                    app_id_for_build(),
                    tauri_winrt_notification::Toast::POWERSHELL_APP_ID
                );
            } else {
                assert_eq!(app_id_for_build(), RELEASE_APP_ID);
            }
        }
        #[cfg(not(windows))]
        assert_eq!(app_id_for_build(), RELEASE_APP_ID);
    }

    #[test]
    fn test_payload_is_fixed_and_silent() {
        let payload = test_payload();
        assert_eq!(payload.kind, BellEventKind::ClassStart);
        assert_eq!(payload.title, "上课铃 · 第 3 节 数学");
        assert_eq!(payload.body, "09:00–09:45 · 下一铃 09:55");
        assert_eq!(payload.at, "09:00");
        assert_eq!(payload.next_at.as_deref(), Some("09:55"));
        assert!(payload.silent);
    }

    #[test]
    fn empty_app_id_is_rejected() {
        let result = WindowsNotifier::new("  ", Box::new(|| {}));
        assert!(matches!(result, Err(NotificationError::Unavailable(_))));
        assert!(init_aumid("").is_err());
    }

    #[test]
    fn errors_map_to_contract_codes() {
        assert_eq!(
            NotificationError::Suppressed {
                reason: "x".to_owned()
            }
            .code(),
            ErrorCode::NotificationUnavailable
        );
        assert_eq!(
            NotificationError::Winrt("x".to_owned()).code(),
            ErrorCode::NotificationUnavailable
        );
        assert_eq!(
            NotificationError::Io("x".to_owned()).code(),
            ErrorCode::IoError
        );
    }
}
