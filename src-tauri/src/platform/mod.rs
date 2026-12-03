//! Windows 平台外壳。
//!
//! - S2-a3：`tray` / `autostart` / `window`
//! - S2-a5：`notifications`
//! - S2-a6：`overlay`
//!
//! 对外接口以 `docs/contracts/v0.1-contract.md` 第 6.4 节为准。

pub mod autostart;
pub mod notifications;
pub mod overlay;
pub mod tray;
pub mod window;

use crate::config::ErrorCode;

/// 平台外壳模块的统一错误。
///
/// 托盘/窗口失败属于 UI 内部错误；自启失败本质是注册表/文件 I/O 错误。
#[derive(Debug, thiserror::Error)]
pub enum PlatformError {
    /// 托盘菜单或托盘图标操作失败。
    #[error("托盘操作失败：{0}")]
    Tray(String),
    /// 开机自启注册表读写失败。
    #[error("开机自启操作失败：{0}")]
    Autostart(String),
    /// Tauri 窗口/菜单 API 返回错误。
    #[error("系统外壳操作失败：{0}")]
    Tauri(#[from] tauri::Error),
}

impl PlatformError {
    /// 映射到契约中的稳定错误码。
    pub const fn code(&self) -> ErrorCode {
        match self {
            Self::Autostart(_) => ErrorCode::IoError,
            Self::Tray(_) | Self::Tauri(_) => ErrorCode::Internal,
        }
    }
}

impl From<PlatformError> for crate::config::CommandError {
    fn from(value: PlatformError) -> Self {
        Self::new(value.code(), value.to_string())
    }
}
