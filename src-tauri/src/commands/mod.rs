//! IPC 命令层与应用状态（S5）。
//!
//! 契约见 `docs/contracts/v0.1-contract.md` 第 4、5、6.7 节：
//!
//! - 全部命令通过同一个 [`AppState`] 入口；命令只做参数转换、调用模块、错误映射，
//!   不复制调度/音频/配置逻辑。
//! - `SchedulerEngine` 已由 `lib.rs` 注册为 managed state，是 `runtime.json` 的唯一
//!   写入方。本模块**不**维护可写的 `RuntimeState` 副本：
//!   读取用 `scheduler.snapshot()` / `scheduler.runtime_snapshot()`，
//!   暂停用 `scheduler.set_paused_today()`，保存配置后 `scheduler.rebuild()`。
//! - 托盘菜单动作通过 [`TraySink`] 调用与 IPC 相同的业务函数，避免两套逻辑。
//! - 错误统一为 [`CommandError`]；前端 `src/lib/ipc.ts` 按 `code` 映射中文提示。
//!
//! `AppState.config` 是命令层的配置副本，每次成功落盘后与调度器一起更新；
//! `scheduler` 内部也保存一份配置用于生成时间线，二者在保存流程中同步。

use std::fs;
use std::sync::{Arc, Mutex, RwLock, RwLockWriteGuard};

use chrono::Local;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::audio::{self, AudioEngine, AudioError};
use crate::config::model::{
    AppConfig, AppErrorPayload, BellEventKind, ConfigChangeSource, ConfigChangedPayload, ErrorCode,
    ErrorScope, OverlayDismissReason, OverlayPayload, PlayOptions, SCHEMA_VERSION, SILENT_SOUND_ID,
    SoundMeta, TimelineEvent,
};
use crate::config::validate::validate_config;
use crate::config::{
    self, BootstrapPayload, CommandError, ConfigError, ConfigPaths, RuntimeSnapshot,
};
use crate::platform::notifications::{self, Notifier};
use crate::platform::{autostart, overlay, tray};
use crate::scheduler::SchedulerEngine;

/// 应用的命令层状态。注册为 Tauri managed state，所有命令与托盘动作共用。
pub struct AppState {
    /// 应用句柄：发送事件、打开对话框/资源管理器、控制窗口。
    pub app: AppHandle,
    /// 命令层的配置副本；落盘成功后与调度器同步更新。
    pub config: RwLock<AppConfig>,
    /// 调度引擎（持有 runtime 的唯一写入权）。
    pub scheduler: SchedulerEngine,
    /// 与调度器同寿命的音频引擎；试听/导入/删除复用，不重复创建。
    pub audio: Arc<AudioEngine>,
    /// 通知器（调度器使用；`test_notification` 走固定示例入口）。
    pub notifier: Arc<dyn Notifier>,
    /// 数据目录与全部固定路径。
    pub paths: ConfigPaths,
    /// 应用版本，写入 `bootstrap.version`。
    pub version: String,
    /// 启动时配置加载/回退错误，`bootstrap` 会并入 `runtime.last_error`。
    pub load_error: Mutex<Option<AppErrorPayload>>,
    /// 串行化配置写入，避免并发命令互相覆盖。
    config_write: Mutex<()>,
}

impl AppState {
    /// 在调度器创建后构造命令层状态。
    ///
    /// `audio` / `notifier` 从调度器取出，保证与调度器使用同一实例。
    pub fn new(
        app: AppHandle,
        config: AppConfig,
        load_error: Option<ConfigError>,
        paths: ConfigPaths,
        scheduler: SchedulerEngine,
    ) -> Self {
        let audio = scheduler.audio();
        let notifier = scheduler.notifier();
        let load_error = load_error.map(|error| AppErrorPayload {
            code: error.code(),
            message: format!("配置加载失败：{error}"),
            scope: ErrorScope::Config,
            at: format_timestamp(),
            event_key: None,
        });

        Self {
            app,
            config: RwLock::new(config),
            scheduler,
            audio,
            notifier,
            paths,
            version: env!("CARGO_PKG_VERSION").to_owned(),
            load_error: Mutex::new(load_error),
            config_write: Mutex::new(()),
        }
    }
}

// ---------------------------------------------------------------------------
// 命令：启动与配置
// ---------------------------------------------------------------------------

/// `bootstrap`：启动/重新打开窗口时加载配置与运行时快照。
#[tauri::command]
pub fn bootstrap(state: State<'_, AppState>) -> Result<BootstrapPayload, CommandError> {
    let config = read_config(&state)?;
    let mut runtime = state.scheduler.snapshot();
    if runtime.last_error.is_none() {
        if let Some(payload) = first_load_error(&state) {
            runtime.last_error = Some(payload);
        }
    }
    Ok(BootstrapPayload {
        config,
        runtime,
        version: state.version.clone(),
        data_dir: state.paths.data_dir.to_string_lossy().into_owned(),
    })
}

/// `save_config`：校验后原子保存，重建时间线并发送 `config://changed`。
#[tauri::command]
pub fn save_config(
    state: State<'_, AppState>,
    config: AppConfig,
) -> Result<AppConfig, CommandError> {
    mutate_config(&state, ConfigChangeSource::Ui, |_| Ok(config))
}

/// `set_enabled`：轻量总开关入口；关闭时调度器会立即停止铃声与 overlay。
#[tauri::command]
pub fn set_enabled(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<AppConfig, CommandError> {
    set_enabled_business(&state, enabled, ConfigChangeSource::Ui)
}

/// `set_paused_today`：只写 `runtime.json`，不修改 `config.json`。
#[tauri::command]
pub fn set_paused_today(
    state: State<'_, AppState>,
    paused: bool,
) -> Result<RuntimeSnapshot, CommandError> {
    set_paused_today_business(&state, paused)
}

/// `get_today_timeline`：当天时间线（含 `upcoming/fired/missed`）。
#[tauri::command]
pub fn get_today_timeline(
    state: State<'_, AppState>,
) -> Result<Vec<TimelineEvent>, CommandError> {
    Ok(state.scheduler.snapshot().timeline)
}

/// `get_builtin_sounds`：编译期内置铃声元数据（当前 7 个）。
///
/// 配置里的 `sound.sounds` 只保存自定义铃声；前端把本命令结果与
/// `config.sound.sounds` 合并后渲染铃声选择/铃声库。`silent` 由前端作为
/// 独立选项处理，不在本清单中重复。
#[tauri::command]
pub fn get_builtin_sounds() -> Result<Vec<SoundMeta>, CommandError> {
    Ok(AudioEngine::builtin_sounds().to_vec())
}

/// `export_config`：保存对话框 → 单个 JSON；取消返回 `null`。
#[tauri::command]
pub async fn export_config(app: AppHandle) -> Result<Option<String>, CommandError> {
    let default_name = format!("classbell-{}.json", Local::now().format("%Y%m%d"));
    let dialog = app
        .dialog()
        .file()
        .add_filter("JSON 配置", &["json"])
        .set_file_name(default_name);

    let Some(file) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let path = file
        .into_path()
        .map_err(|error| CommandError::new(ErrorCode::InvalidArgument, format!("无法解析保存路径：{error}")))?;

    let state = app.state::<AppState>();
    let config = read_config(&state)?;
    config::export_to_path(&path, &config, config::APP_VERSION, Local::now())
        .map_err(CommandError::from)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// `import_config`：打开文件对话框 → 解析/迁移/校验/备份/落盘；取消返回 `null`。
#[tauri::command]
pub async fn import_config(app: AppHandle) -> Result<Option<AppConfig>, CommandError> {
    let dialog = app
        .dialog()
        .file()
        .add_filter("JSON 配置", &["json"]);

    let Some(file) = dialog.blocking_pick_file() else {
        return Ok(None);
    };
    let path = file
        .into_path()
        .map_err(|error| CommandError::new(ErrorCode::InvalidArgument, format!("无法解析文件路径：{error}")))?;

    let state = app.state::<AppState>();
    import_config_from_path(&state, &path).map(Some)
}

// ---------------------------------------------------------------------------
// 命令：铃声
// ---------------------------------------------------------------------------

/// `preview_sound`：与正式打铃共用同一播放路径；`silent` 直接成功。
#[tauri::command(rename_all = "snake_case")]
pub fn preview_sound(
    state: State<'_, AppState>,
    sound_id: String,
    volume: u8,
    duration_sec: u8,
) -> Result<(), CommandError> {
    if sound_id.trim().is_empty() {
        return Err(CommandError::new(
            ErrorCode::InvalidArgument,
            "铃声 id 不能为空",
        ));
    }
    if volume > 100 {
        return Err(CommandError::new(
            ErrorCode::InvalidArgument,
            "音量必须在 0–100 之间",
        ));
    }
    if !(3..=120).contains(&duration_sec) {
        return Err(CommandError::new(
            ErrorCode::InvalidArgument,
            "打铃时长必须在 3–120 秒之间",
        ));
    }
    // 静音不是错误：契约要求直接返回成功。
    if sound_id == SILENT_SOUND_ID {
        return Ok(());
    }

    let config = read_config(&state)?;
    let options = PlayOptions {
        sound_id,
        volume,
        duration_sec,
        fade_out_ms: config.sound.fade_out_ms,
    };
    state
        .audio
        .preview_sound(&options)
        .map_err(audio_error_to_command)
}

/// `import_sound`：对话框选文件 → 解码/复制 → 写回配置；取消返回 `null`。
#[tauri::command]
pub async fn import_sound(app: AppHandle) -> Result<Option<SoundMeta>, CommandError> {
    let dialog = app
        .dialog()
        .file()
        .add_filter("音频文件", &["mp3", "wav", "ogg", "flac"]);

    let Some(file) = dialog.blocking_pick_file() else {
        return Ok(None);
    };
    let path = file
        .into_path()
        .map_err(|error| CommandError::new(ErrorCode::InvalidArgument, format!("无法解析文件路径：{error}")))?;

    let state = app.state::<AppState>();
    let sound = state
        .audio
        .import_sound(&path)
        .map_err(audio_error_to_command)?;

    let sound_for_cleanup = sound.clone();
    let result = mutate_config(&state, ConfigChangeSource::SoundImport, |config| {
        let mut next = config.clone();
        // 正常情况下 uuid 不会重复；如果重复，拒绝而不是覆盖旧条目。
        if next.sound.sounds.iter().any(|item| item.id == sound.id) {
            return Err(CommandError::new(
                ErrorCode::InvalidArgument,
                "铃声 id 已存在",
            ));
        }
        next.sound.sounds.push(sound.clone());
        Ok(next)
    });

    match result {
        Ok(_) => Ok(Some(sound)),
        Err(error) => {
            // 配置未落盘时清理已复制的音频文件，避免孤儿文件。
            if let Err(cleanup) = state.audio.delete_sound(&sound_for_cleanup) {
                log::warn!("导入失败后清理音频文件失败：{cleanup}");
            }
            Err(error)
        }
    }
}

/// `delete_sound`：被默认/课程/间隔引用时返回 `sound_in_use`，不静默改配置。
#[tauri::command(rename_all = "snake_case")]
pub fn delete_sound(
    state: State<'_, AppState>,
    sound_id: String,
) -> Result<(), CommandError> {
    delete_sound_business(&state, &sound_id)
}

// ---------------------------------------------------------------------------
// 命令：overlay 与系统外壳
// ---------------------------------------------------------------------------

/// `dismiss_overlay`：关闭当前 overlay；无窗口也返回成功。
#[tauri::command(rename_all = "snake_case")]
pub fn dismiss_overlay(
    state: State<'_, AppState>,
    reason: Option<String>,
) -> Result<(), CommandError> {
    let reason = parse_dismiss_reason(reason.as_deref())?;
    overlay::dismiss_overlay(&state.app, reason).map_err(CommandError::from)
}

/// `open_data_dir`：用系统资源管理器打开数据目录。
#[tauri::command]
pub fn open_data_dir(state: State<'_, AppState>) -> Result<(), CommandError> {
    open_directory(&state.app, &state.paths.data_dir)
}

/// `open_log_dir`：打开日志目录。
#[tauri::command]
pub fn open_log_dir(state: State<'_, AppState>) -> Result<(), CommandError> {
    open_directory(&state.app, &state.paths.logs)
}

/// `test_notification`：固定示例静音通知，供设置页验证安装版 AUMID/勿扰。
#[tauri::command]
pub fn test_notification(state: State<'_, AppState>) -> Result<(), CommandError> {
    notifications::test_notification(&state.app).map_err(CommandError::from)
}

/// `preview_overlay`：固定示例 payload 预览全屏提醒，自动关闭秒数取当前配置。
///
/// 必须是 async 命令：`show_overlay` 内部的 `WebviewWindowBuilder::build()` 会
/// 等待主线程完成窗口创建；同步命令本身就在主线程执行，二者互相等待会死锁
/// （S6-a5 实测：预览命令不返回，后续同步命令也全部阻塞）。改为 async 后命令在
/// 异步线程池执行；窗口创建这个阻塞调用再放到 blocking 线程，不占用异步工作线程。
#[tauri::command]
pub async fn preview_overlay(state: State<'_, AppState>) -> Result<(), CommandError> {
    let config = read_config(&state)?;
    let payload = OverlayPayload {
        kind: BellEventKind::ClassEnd,
        event_key: "preview|overlay|09:45".to_owned(),
        label: "下课啦 · 休息 10 分钟（预览）".to_owned(),
        next_at: Some("09:55".to_owned()),
        next_label: Some("第 4 节 语文".to_owned()),
        health_hint: Some("预览：全屏提醒显示正常".to_owned()),
        auto_close_sec: config.overlay.auto_close_sec,
        skippable: true,
        rest_minutes: Some(10),
    };
    let app = state.app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        overlay::show_overlay(&app, &payload).map_err(CommandError::from)
    })
    .await
    .map_err(|error| CommandError::new(ErrorCode::Internal, format!("全屏预览任务失败：{error}")))?
}

// ---------------------------------------------------------------------------
// 托盘动作：与 IPC 共用业务函数
// ---------------------------------------------------------------------------

/// 托盘业务动作接收方。由 `lib.rs` 在 `AppState` 就绪后注册。
pub struct TraySink;

impl tray::TrayActionSink for TraySink {
    fn set_enabled(&self, app: &AppHandle, enabled: bool) {
        let Some(state) = app.try_state::<AppState>() else {
            return;
        };
        if let Err(error) = set_enabled_business(&state, enabled, ConfigChangeSource::Tray) {
            log::warn!("托盘切换总开关失败：{error}");
            emit_app_error(&state, error_payload(error, ErrorScope::Command));
        }
    }

    fn set_paused_today(&self, app: &AppHandle, paused: bool) {
        let Some(state) = app.try_state::<AppState>() else {
            return;
        };
        if let Err(error) = set_paused_today_business(&state, paused) {
            log::warn!("托盘切换暂停今天失败：{error}");
            emit_app_error(&state, error_payload(error, ErrorScope::Command));
        }
    }
}

// ---------------------------------------------------------------------------
// 业务函数（IPC 与托盘共用）
// ---------------------------------------------------------------------------

fn set_enabled_business(
    state: &AppState,
    enabled: bool,
    source: ConfigChangeSource,
) -> Result<AppConfig, CommandError> {
    mutate_config(state, source, |config| {
        let mut next = config.clone();
        next.enabled = enabled;
        Ok(next)
    })
}

fn set_paused_today_business(
    state: &AppState,
    paused: bool,
) -> Result<RuntimeSnapshot, CommandError> {
    let today = Local::now().date_naive();
    state
        .scheduler
        .set_paused_today(today, paused)
        .map_err(CommandError::from)?;
    Ok(state.scheduler.snapshot())
}

fn delete_sound_business(state: &AppState, sound_id: &str) -> Result<(), CommandError> {
    let config = read_config(state)?;
    let sound = config
        .sound
        .sounds
        .iter()
        .find(|item| item.id == sound_id)
        .cloned()
        .ok_or_else(|| {
            CommandError::new(
                ErrorCode::SoundNotFound,
                "只能删除已导入的自定义铃声",
            )
            .with_details(sound_id.to_owned())
        })?;

    let usage = audio::find_usage(&config, sound_id);
    if usage.is_used() {
        return Err(CommandError::new(
            ErrorCode::SoundInUse,
            format!("铃声正在使用中：{}", usage.describe()),
        )
        .with_details(sound_id.to_owned()));
    }

    // 先删文件再改配置：删除文件失败时配置保持不变，命令返回 io_error。
    state
        .audio
        .delete_sound(&sound)
        .map_err(audio_error_to_command)?;

    mutate_config(state, ConfigChangeSource::SoundDelete, |config| {
        let mut next = config.clone();
        next.sound.sounds.retain(|item| item.id != sound_id);
        Ok(next)
    })
    .map(|_| ())
}

fn import_config_from_path(
    state: &AppState,
    path: &std::path::Path,
) -> Result<AppConfig, CommandError> {
    let _write = lock_write_guard(&state.config_write)?;
    let previous = read_config(state)?;

    let imported = config::import_from_path(&state.paths, path, |config| {
        validate_config(config).map_err(|error| ConfigError::Invalid(error.to_string()))
    })
    .map_err(CommandError::from)?;

    *lock_write_config(&state.config)? = imported.clone();
    drop(_write);

    apply_general_side_effects(state, &previous, &imported);
    state.scheduler.rebuild(&imported, Local::now());
    emit_config_changed(state, &imported, ConfigChangeSource::Import);
    Ok(imported)
}

/// 读取 → 修改 → 校验 → 原子保存 → 更新状态 → 重建时间线 → 发送事件。
fn mutate_config<F>(
    state: &AppState,
    source: ConfigChangeSource,
    mutate: F,
) -> Result<AppConfig, CommandError>
where
    F: FnOnce(&AppConfig) -> Result<AppConfig, CommandError>,
{
    let _write = lock_write_guard(&state.config_write)?;
    let previous = read_config(state)?;
    let next = mutate(&previous)?;

    if next.schema_version != SCHEMA_VERSION {
        return Err(CommandError::new(
            ErrorCode::ConfigInvalid,
            format!(
                "配置 schema_version 必须为 {SCHEMA_VERSION}，实际为 {}",
                next.schema_version
            ),
        ));
    }
    validate_config(&next).map_err(CommandError::from)?;
    config::save_validated(&state.paths, &next).map_err(CommandError::from)?;

    *lock_write_config(&state.config)? = next.clone();
    drop(_write);

    apply_general_side_effects(state, &previous, &next);
    state.scheduler.rebuild(&next, Local::now());
    emit_config_changed(state, &next, source);
    Ok(next)
}

fn apply_general_side_effects(state: &AppState, previous: &AppConfig, next: &AppConfig) {
    if previous.general.autostart == next.general.autostart {
        return;
    }
    let result = if next.general.autostart {
        autostart::enable_autostart()
    } else {
        autostart::disable_autostart()
    };
    if let Err(error) = result {
        log::warn!("同步开机自启设置失败：{error}");
        emit_app_error(
            state,
            AppErrorPayload {
                code: ErrorCode::IoError,
                message: format!("开机自启设置失败：{error}"),
                scope: ErrorScope::Platform,
                at: format_timestamp(),
                event_key: None,
            },
        );
    }
}

fn emit_config_changed(state: &AppState, config: &AppConfig, source: ConfigChangeSource) {
    let payload = ConfigChangedPayload {
        config: config.clone(),
        source,
    };
    if let Err(error) = state.app.emit("config://changed", &payload) {
        log::warn!("发送 config://changed 失败：{error}");
    }
}

fn emit_app_error(state: &AppState, payload: AppErrorPayload) {
    if let Err(error) = state.app.emit("app://error", &payload) {
        log::warn!("发送 app://error 失败：{error}");
    }
}

fn open_directory(app: &AppHandle, path: &std::path::Path) -> Result<(), CommandError> {
    fs::create_dir_all(path).map_err(|error| {
        CommandError::new(
            ErrorCode::IoError,
            format!("创建目录 {} 失败：{error}", path.display()),
        )
    })?;
    app.opener()
        .open_path(path.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|error| CommandError::new(ErrorCode::IoError, format!("打开目录失败：{error}")))
}

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

fn read_config(state: &AppState) -> Result<AppConfig, CommandError> {
    state
        .config
        .read()
        .map(|guard| guard.clone())
        .map_err(|_| CommandError::new(ErrorCode::Internal, "配置读取锁已中毒"))
}

fn first_load_error(state: &AppState) -> Option<AppErrorPayload> {
    state
        .load_error
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

fn lock_write_config(
    lock: &RwLock<AppConfig>,
) -> Result<RwLockWriteGuard<'_, AppConfig>, CommandError> {
    lock.write()
        .map_err(|_| CommandError::new(ErrorCode::Internal, "配置写入锁已中毒"))
}

fn lock_write_guard(lock: &Mutex<()>) -> Result<std::sync::MutexGuard<'_, ()>, CommandError> {
    lock.lock()
        .map_err(|_| CommandError::new(ErrorCode::Internal, "配置写入锁已中毒"))
}

fn parse_dismiss_reason(reason: Option<&str>) -> Result<OverlayDismissReason, CommandError> {
    match reason {
        None | Some("") | Some("user") => Ok(OverlayDismissReason::User),
        Some("escape") => Ok(OverlayDismissReason::Escape),
        Some(other) => Err(CommandError::new(
            ErrorCode::InvalidArgument,
            format!("不支持的关闭原因：{other}"),
        )),
    }
}

fn audio_error_to_command(error: AudioError) -> CommandError {
    CommandError::new(error.code(), error.to_string())
}

fn error_payload(error: CommandError, scope: ErrorScope) -> AppErrorPayload {
    AppErrorPayload {
        code: error.code,
        message: error.message,
        scope,
        at: format_timestamp(),
        event_key: None,
    }
}

fn format_timestamp() -> String {
    Local::now().format("%Y-%m-%d %H:%M:%S").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dismiss_reason_defaults_and_rejects_unknown() {
        assert_eq!(parse_dismiss_reason(None).unwrap(), OverlayDismissReason::User);
        assert_eq!(
            parse_dismiss_reason(Some("user")).unwrap(),
            OverlayDismissReason::User
        );
        assert_eq!(
            parse_dismiss_reason(Some("escape")).unwrap(),
            OverlayDismissReason::Escape
        );
        let error = parse_dismiss_reason(Some("auto")).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidArgument);
    }

    #[test]
    fn audio_errors_map_to_contract_codes() {
        let not_found = audio_error_to_command(AudioError::SoundNotFound("x".to_owned()));
        assert_eq!(not_found.code, ErrorCode::SoundNotFound);
        let invalid = audio_error_to_command(AudioError::InvalidArgument("x".to_owned()));
        assert_eq!(invalid.code, ErrorCode::InvalidArgument);
    }
}
