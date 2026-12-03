//! 课间铃 ClassBell 的 Tauri 后端入口。
//!
//! S1 只完成契约所需的模块注册与插件接线；调度、音频、托盘、通知、overlay 的
//! 业务实现分别在 S2-a1–S2-a6 / S4 / S5 中接入。跨模块接口见
//! `docs/contracts/v0.1-contract.md`。

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{Emitter, Manager};

pub mod audio;
pub mod commands;
pub mod config;
pub mod platform;
pub mod scheduler;

/// 应用数据目录名 = bundle identifier（与 `tauri.conf.json` 一致）。
const APP_IDENTIFIER: &str = "com.classbell.app";

/// 日志目录：`%APPDATA%\com.classbell.app\logs`。
///
/// 与 `tauri-plugin-log` 默认的 `%LOCALAPPDATA%` 不同，这里按 PROJECT_PLAN 7.7
/// 统一放在 Roaming 数据目录下。S2-a2 实现 `ConfigPaths` 时应复用同一路径规则。
fn log_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join(APP_IDENTIFIER).join("logs")
}

/// 初始化并启动 1 秒 tick 调度器与 IPC 命令层。
///
/// 配置、运行时存储、音频、通知器与引擎都在这里创建：
/// - [`scheduler::SchedulerEngine`] 注册为 managed state，并在 `RunEvent::Exit` 停止；
/// - [`commands::AppState`] 注册为命令层入口，复用同一个引擎/音频/通知器；
/// - 托盘 `TrayActionSink` 在 `AppState` 就绪后注册，后续托盘动作与 IPC 共用业务函数。
///
/// 调度器初始化失败不阻断应用启动（用户仍可打开界面查看错误），但不会响铃。
/// 返回启动时使用的配置，供窗口可见性（`start_minimized`）判断。
fn start_backend(app: &tauri::AppHandle) -> Result<config::AppConfig, Box<dyn std::error::Error>> {
    let paths = config::ConfigPaths::new(app.path().app_data_dir()?);
    paths.ensure_dirs()?;

    let now = chrono::Local::now();
    let loaded = config::load_config(&paths);
    if let Some(error) = &loaded.error {
        // `bootstrap` 会把配置加载错误并入 `runtime.last_error` 展示给用户。
        log::warn!("配置加载降级（{:?}）：{error}", loaded.origin);
    }
    let startup_config = loaded.config.clone();
    let load_error = loaded.error.clone();

    let store = config::RuntimeStore::load(&paths, now);
    if let Some(error) = store.load_error() {
        log::warn!("runtime.json 加载失败，使用空状态：{error}");
    }

    let audio = Arc::new(audio::AudioEngine::new(paths.sounds.clone())?);
    let error_app = app.clone();
    audio.set_error_reporter(Arc::new(move |payload| {
        if let Err(error) = error_app.emit("app://error", payload) {
            log::warn!("发送音频 app://error 失败：{error}");
        }
    }));

    let focus_app = app.clone();
    let notifier: Arc<dyn platform::notifications::Notifier> =
        match platform::notifications::WindowsNotifier::new(
            platform::notifications::app_id_for_build(),
            Box::new(move || platform::window::show_main_window(&focus_app)),
        ) {
            Ok(notifier) => Arc::new(notifier),
            Err(error) => {
                log::warn!("系统通知初始化失败，调度继续但只响铃：{error}");
                Arc::new(scheduler::NoopNotifier)
            }
        };

    let engine =
        scheduler::SchedulerEngine::with_store(app.clone(), loaded.config, store, audio, notifier);
    app.manage(engine.clone());
    engine.start();

    // S5：命令层入口。音频/通知器从引擎取出，保证与调度器同实例。
    let state = commands::AppState::new(
        app.clone(),
        startup_config.clone(),
        load_error,
        paths,
        engine,
    );
    app.manage(state);

    // 托盘动作与 IPC 共用业务函数（契约 6.4）。
    if let Err(error) =
        platform::tray::set_action_sink(app, Arc::new(commands::TraySink))
    {
        log::warn!("注册托盘动作接收方失败，托盘将只维护内存状态：{error}");
    }

    // 配置声明了自启但注册表条目缺失时补写；自愈路径由 autostart 模块负责。
    if startup_config.general.autostart {
        if let Err(error) = platform::autostart::enable_autostart() {
            log::warn!("按配置启用开机自启失败：{error}");
        }
    }

    Ok(startup_config)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // 单实例必须最先注册：重复启动时聚焦已有主窗口，不创建第二个调度器。
        // 已有实例若以 --minimized 隐藏，这里会重新显示主窗口。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            platform::window::show_main_window(app);
        }))
        .plugin(
            tauri_plugin_log::Builder::new()
                .clear_targets()
                .target(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::Stdout,
                ))
                .target(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::Folder {
                        path: log_dir(),
                        file_name: Some("classbell".to_owned()),
                    },
                ))
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // S5：契约第 4 节的全部 IPC 命令。
        .invoke_handler(tauri::generate_handler![
            commands::bootstrap,
            commands::save_config,
            commands::set_enabled,
            commands::set_paused_today,
            commands::get_today_timeline,
            commands::get_builtin_sounds,
            commands::preview_sound,
            commands::import_sound,
            commands::delete_sound,
            commands::export_config,
            commands::import_config,
            commands::dismiss_overlay,
            commands::open_data_dir,
            commands::open_log_dir,
            commands::test_notification,
            commands::preview_overlay,
        ])
        // S2-a3 系统外壳接线：关闭到托盘、托盘菜单、--minimized、自启自愈。
        .setup(|app| {
            let handle = app.handle();
            platform::window::install_close_handler(handle)?;
            platform::tray::setup_tray(handle)?;
            // S4/S5：配置/运行时/音频/通知/命令层就绪后启动 1 秒 tick 调度。
            let startup_config = match start_backend(handle) {
                Ok(config) => Some(config),
                Err(err) => {
                    log::error!("调度器/命令层启动失败：{err}");
                    None
                }
            };
            platform::window::apply_startup_visibility(handle);
            // 配置声明「启动最小化」时，普通启动也直接进托盘。
            if startup_config
                .as_ref()
                .is_some_and(|config| config.general.start_minimized)
            {
                platform::window::hide_main_window(handle);
            }
            if let Err(err) = platform::autostart::heal_if_present() {
                log::warn!("开机自启条目自愈失败：{err}");
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building ClassBell");

    // AUMID 是 Windows Toast 的硬门槛，必须在任何窗口创建之前注册：
    // 窗口由 `App::run` 的 Ready 阶段创建，而日志等插件已在 `build` 中初始化，
    // 所以这里失败可以正常写入日志。AUMID 失败只降级通知，不阻断启动。
    let aumid = platform::notifications::app_id_for_build();
    if let Err(err) = platform::notifications::init_aumid(aumid) {
        log::warn!("注册进程 AUMID 失败（{aumid}）：{err}");
    }

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(engine) = app_handle.try_state::<scheduler::SchedulerEngine>() {
                // 停止 1 秒 tick、停止当前音频并把 runtime.json 落盘。
                engine.stop();
            }
        }
    });
}
