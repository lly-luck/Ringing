//! 音频模块：内置铃声库、导入/删除与异步播放。
//!
//! 对外接口严格按 `docs/contracts/v0.1-contract.md` 第 6.3 节：
//! `AudioEngine::{new, play_sound, preview_sound, stop_current, import_sound,
//! delete_sound, builtin_sounds, is_valid_sound_id}` 与 `find_usage`。
//!
//! 设计要点：
//! - 内置铃声用 `include_bytes!` 编译进二进制，配置丢失也不会缺资源；
//! - `AudioEngine` 内部维护一个常驻的专用阻塞线程，输出流和播放都在该线程上，
//!   不占用 Tokio 异步运行时；对外方法只发送命令或做本地文件操作；
//! - 新铃声触发时先停止上一段 `Player`（rodio 0.23 的 `Sink` 对应物），禁止叠音；
//! - 音频模块**不读取全局配置**。删除前的引用检查由调用方调用 [`find_usage`]，
//!   或使用 [`AudioEngine::delete_sound_checked`] 把配置传进来。
//!
//! 设备异常与 `app://error`：音频线程遇到输出流/解码错误时通过
//! [`AudioEngine::set_error_reporter`] 注册的回调上报 `AppErrorPayload`
//! （`scope = audio`），同时写 error 日志并调用系统提示音兜底。S5 在创建引擎后
//! 注册回调，把 payload emit 成 `app://error` 即可。

pub mod library;
pub mod player;

pub use library::{
    BUILTIN_PREFIX, CUSTOM_PREFIX, MAX_IMPORT_BYTES, SILENT_SOUND_ID_KEY, SoundUsage, find_usage,
};
pub use player::{AudioEngine, ErrorReporter};

use crate::config::model::ErrorCode;

/// 音频模块的结构化错误。调用方用 [`AudioError::code`] 映射到契约错误码。
#[derive(Debug, thiserror::Error)]
pub enum AudioError {
    /// 铃声 id 不存在，或自定义文件已丢失。
    #[error("找不到铃声：{0}")]
    SoundNotFound(String),
    /// 扩展名/来源不合法，不能作为铃声导入。
    #[error("不支持的铃声文件：{0}")]
    ImportInvalid(String),
    /// 超过 20MB 上限。
    #[error("铃声文件过大：{size} 字节（上限 {limit} 字节）")]
    TooLarge {
        /// 实际大小。
        size: u64,
        /// 上限。
        limit: u64,
    },
    /// 文件存在但无法解码。
    #[error("铃声解码失败：{0}")]
    DecodeFailed(String),
    /// 铃声仍被默认设置或课程/间隔引用。
    #[error("铃声正在使用中：{}", usage.describe())]
    InUse {
        /// 引用详情。
        usage: SoundUsage,
    },
    /// 音频输出设备不可用（打开/重建输出流失败）。
    #[error("音频设备不可用：{0}")]
    Device(String),
    /// 参数不合法（音量/时长/淡出越界）。
    #[error("参数不合法：{0}")]
    InvalidArgument(String),
    /// 文件/目录 I/O 失败。
    #[error("音频文件读写失败：{0}")]
    Io(#[from] std::io::Error),
}

impl AudioError {
    /// 映射到契约中的稳定错误码。
    pub fn code(&self) -> ErrorCode {
        match self {
            Self::SoundNotFound(_) => ErrorCode::SoundNotFound,
            Self::ImportInvalid(_) => ErrorCode::SoundImportInvalid,
            Self::TooLarge { .. } => ErrorCode::SoundTooLarge,
            Self::DecodeFailed(_) => ErrorCode::SoundDecodeFailed,
            Self::InUse { .. } => ErrorCode::SoundInUse,
            Self::Device(_) => ErrorCode::AudioDeviceError,
            Self::InvalidArgument(_) => ErrorCode::InvalidArgument,
            Self::Io(_) => ErrorCode::IoError,
        }
    }
}
