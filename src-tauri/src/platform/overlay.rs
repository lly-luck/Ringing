//! 全屏休息提醒窗口（S2-a6）。
//!
//! 职责边界（PROJECT_PLAN 5.6 / 7.6，契约第 6.6 节）：
//! - 按需创建唯一的 `overlay` 窗口；重复触发复用窗口、更新内容并重置自动关闭计时。
//! - 自动关闭、ESC、「关闭」「跳过」最终都由 Rust 执行关闭，并统一发送
//!   `overlay://dismissed`；前端只负责展示与发出关闭请求。
//! - 不锁定输入：普通置顶全屏窗口，用户仍可 Alt+Tab 或调用系统快捷键。
//! - 不读取配置：`enabled` / 暂停今天 / 休息时长阈值全部由调度器调用方判断；
//!   本模块只做 payload 防御性规范化（自动关闭秒数夹到 0–60、空文案回退）。
//!
//! 通信方式：
//! - 首次展示：payload 以 JSON 放进 URL query（`overlay.html?payload=...`）。
//! - 重复触发：Rust 向窗口发送 `overlay://update`，前端收到后替换展示内容。
//! - 手动关闭：前端发送 `overlay://dismiss-request`（`user` / `escape`），Rust 关闭窗口。
//! - 关闭完成：Rust 向全应用发送 `overlay://dismissed`（`OverlayDismissedPayload`）。
//!
//! 已知限制（v0.1）：
//! - 只覆盖主显示器；多显示器/DPI 适配留到 P1。
//! - 不检测前台全屏应用；UAC 安全桌面、锁屏、独占全屏游戏/演示可能覆盖不到或抢不到焦点。
//! - 不检测锁屏/休眠；锁屏时窗口可能被系统抑制。
//! - 不锁定输入，这是产品要求，不是缺陷。

use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, Emitter, Listener, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

use crate::config::model::{
    BellEventKind, ErrorCode, OverlayDismissReason, OverlayDismissedPayload, OverlayPayload,
};

/// overlay 窗口 label。
pub const OVERLAY_WINDOW_LABEL: &str = "overlay";

/// overlay 页面（Vite 多页入口）。
const OVERLAY_PAGE: &str = "overlay.html";

/// 重复触发时更新页面内容的事件。
const UPDATE_EVENT: &str = "overlay://update";

/// 前端请求关闭 overlay 的事件。
const DISMISS_REQUEST_EVENT: &str = "overlay://dismiss-request";

/// 关闭后广播给应用的事件。
const DISMISSED_EVENT: &str = "overlay://dismissed";

/// 自动关闭秒数上限（契约 1.9：0–60，0 = 手动）。
const MAX_AUTO_CLOSE_SEC: u16 = 60;

/// 页面加载完成后的兜底显示延迟；避免极端情况下 `on_page_load` 未回调导致窗口一直隐藏。
const SHOW_FALLBACK_DELAY: Duration = Duration::from_secs(3);

/// overlay 窗口不可用（创建/更新失败）。
#[derive(Debug, thiserror::Error)]
pub enum OverlayError {
    /// Tauri 创建或更新窗口失败。
    #[error("全屏提醒窗口不可用：{0}")]
    Unavailable(String),
    /// payload 序列化为 URL query 失败（理论不应发生）。
    #[error("全屏提醒内容序列化失败：{0}")]
    Serialize(String),
}

impl OverlayError {
    /// 映射到契约错误码。
    pub const fn code(&self) -> ErrorCode {
        ErrorCode::OverlayUnavailable
    }
}

impl From<OverlayError> for crate::config::CommandError {
    fn from(value: OverlayError) -> Self {
        Self::new(value.code(), value.to_string())
    }
}

/// 进程内唯一 overlay 状态。
///
/// `generation` 用于让旧计时器/旧页面加载回调失效：每次 show/dismiss/窗口销毁都会递增，
/// 异步任务只在 generation 未变化时执行关闭或显示。
struct OverlayState {
    generation: u64,
    event_key: Option<String>,
    last_payload: Option<OverlayPayload>,
    /// `dismiss_overlay` 已发送 `overlay://dismissed`，`Destroyed` 回调不要重复发送。
    dismissed_emitted: bool,
}

impl OverlayState {
    const fn new() -> Self {
        Self {
            generation: 0,
            event_key: None,
            last_payload: None,
            dismissed_emitted: false,
        }
    }
}

static STATE: Mutex<OverlayState> = Mutex::new(OverlayState::new());

/// 关闭请求监听器只注册一次。
static DISMISS_LISTENER: OnceLock<()> = OnceLock::new();

/// 创建或复用唯一 overlay 窗口；重复调用更新内容并重置自动关闭计时。
///
/// 调用方必须先判断总开关、暂停今天与休息时长阈值；本函数不读取配置。
pub fn show_overlay(app: &AppHandle, payload: &OverlayPayload) -> Result<(), OverlayError> {
    let payload = normalize_payload(payload);

    // 先更新状态：即使窗口正在创建，页面加载回调也能拿到最新内容。
    let generation = {
        let mut state = lock_state();
        state.generation = state.generation.wrapping_add(1);
        state.event_key = Some(payload.event_key.clone());
        state.last_payload = Some(payload.clone());
        state.dismissed_emitted = false;
        state.generation
    };

    ensure_dismiss_listener(app);

    match app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        // 已有窗口：只更新内容，不叠加新窗口。
        Some(window) => {
            let _ = window.emit(UPDATE_EVENT, &payload);
            let _ = window.show();
            let _ = window.set_focus();
            log::info!("overlay 已更新并重置计时：{}", payload.event_key);
        }
        // 按需创建；先隐藏，页面加载完成后再显示，避免白屏闪烁。
        None => {
            if let Err(err) = create_window(app, generation, &payload) {
                reset_state_after_failure();
                return Err(err);
            }
            log::info!("overlay 已创建：{}", payload.event_key);
        }
    }

    arm_auto_close(app, generation, payload.auto_close_sec);
    Ok(())
}

/// 关闭当前 overlay；无窗口时也返回 `Ok`。
///
/// 无论是否真的有窗口，都会发送一次 `overlay://dismissed`，便于调用方统一清理状态。
pub fn dismiss_overlay(app: &AppHandle, reason: OverlayDismissReason) -> Result<(), OverlayError> {
    let window = app.get_webview_window(OVERLAY_WINDOW_LABEL);
    let event_key = {
        let mut state = lock_state();
        state.generation = state.generation.wrapping_add(1);
        state.last_payload = None;
        state.dismissed_emitted = window.is_some();
        state.event_key.take()
    };

    if let Some(window) = window {
        // destroy 立即销毁且不触发 CloseRequested；Destroyed 回调会清理窗口引用。
        if let Err(err) = window.destroy() {
            log::warn!("销毁 overlay 窗口失败：{err}");
        }
    }

    let payload = OverlayDismissedPayload { reason, event_key };
    if let Err(err) = app.emit(DISMISSED_EVENT, &payload) {
        log::warn!("发送 overlay://dismissed 失败：{err}");
    }
    Ok(())
}

/// 当前是否有 overlay 窗口存在。
pub fn is_overlay_open(app: &AppHandle) -> bool {
    app.get_webview_window(OVERLAY_WINDOW_LABEL).is_some()
}

// ---------------------------------------------------------------------------
// 内部实现
// ---------------------------------------------------------------------------

fn lock_state() -> std::sync::MutexGuard<'static, OverlayState> {
    STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn reset_state_after_failure() {
    let mut state = lock_state();
    state.generation = state.generation.wrapping_add(1);
    state.event_key = None;
    state.last_payload = None;
    state.dismissed_emitted = false;
}

fn latest_payload() -> Option<OverlayPayload> {
    lock_state().last_payload.clone()
}

/// payload 防御性规范化；不读取配置。
fn normalize_payload(payload: &OverlayPayload) -> OverlayPayload {
    let mut payload = payload.clone();
    payload.auto_close_sec = payload.auto_close_sec.min(MAX_AUTO_CLOSE_SEC);
    if payload.label.trim().is_empty() {
        payload.label = kind_display_label(payload.kind).to_owned();
    }
    if payload.event_key.trim().is_empty() {
        payload.event_key = format!("overlay:{}", kind_key(payload.kind));
    }
    payload
}

fn create_window(
    app: &AppHandle,
    generation: u64,
    payload: &OverlayPayload,
) -> Result<(), OverlayError> {
    let json = serde_json::to_string(payload)
        .map_err(|err| OverlayError::Serialize(err.to_string()))?;
    let url = format!("{OVERLAY_PAGE}?payload={}", percent_encode(&json));

    let builder = WebviewWindowBuilder::new(
        app,
        OVERLAY_WINDOW_LABEL,
        WebviewUrl::App(url.into()),
    )
    .title("课间铃 · 休息提醒")
    // S8：主窗口在 tauri.conf.json 中使用 `--disable-gpu` 降低 WebView2 内存。
    // WebView2 要求共用数据目录的多个 WebView 使用相同 additionalBrowserArgs；
    // overlay 由代码创建，必须显式传入同一参数，否则创建失败（0x8007139F）。
    .additional_browser_args("--disable-gpu")
    // 主显示器左上角为虚拟桌面原点；fullscreen 会在所在显示器上全屏。
    .position(0.0, 0.0)
    .fullscreen(true)
    .always_on_top(true)
    .decorations(false)
    .skip_taskbar(true)
    .resizable(false)
    .visible(false)
    .focused(true)
    .on_page_load(move |window, payload| {
        if payload.event() == PageLoadEvent::Finished {
            // 页面就绪后再显示，避免白屏；同时补发一次最新内容，
            // 覆盖「窗口创建后、页面加载完成前又触发新事件」的情况。
            let _ = window.show();
            let _ = window.set_focus();
            if let Some(current) = latest_payload() {
                let _ = window.emit(UPDATE_EVENT, current);
            }
        }
    });

    let window = builder
        .build()
        .map_err(|err| OverlayError::Unavailable(err.to_string()))?;

    // 外部原因（Alt+F4 等）销毁窗口时，也要清理引用并补发关闭事件。
    let handle = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            on_window_destroyed(&handle);
        }
    });

    // 兜底：若 PageLoad 回调因任何原因没有到达 Finished，3 秒后仍显示窗口。
    let fallback_app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SHOW_FALLBACK_DELAY).await;
        let still_current = lock_state().generation == generation;
        if !still_current {
            return;
        }
        if let Some(window) = fallback_app.get_webview_window(OVERLAY_WINDOW_LABEL) {
            if !window.is_visible().unwrap_or(false) {
                log::warn!("overlay 页面加载回调超时，兜底显示窗口");
                let _ = window.show();
            }
        }
    });

    Ok(())
}

/// `Destroyed` 回调：清理引用；非主动 dismiss 的销毁也要广播关闭事件。
fn on_window_destroyed(app: &AppHandle) {
    let (suppressed, event_key) = {
        let mut state = lock_state();
        let suppressed = state.dismissed_emitted;
        let event_key = state.event_key.take();
        state.last_payload = None;
        state.generation = state.generation.wrapping_add(1);
        state.dismissed_emitted = false;
        (suppressed, event_key)
    };

    if suppressed {
        return;
    }

    // 非 API 主动关闭：按用户关闭处理（例如 Alt+F4）。
    let payload = OverlayDismissedPayload {
        reason: OverlayDismissReason::User,
        event_key,
    };
    if let Err(err) = app.emit(DISMISSED_EVENT, &payload) {
        log::warn!("发送 overlay://dismissed 失败：{err}");
    }
    log::info!("overlay 窗口被外部销毁，已清理并广播关闭事件");
}

fn arm_auto_close(app: &AppHandle, generation: u64, seconds: u16) {
    if seconds == 0 {
        // 0 = 只能手动关闭。
        return;
    }

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(u64::from(seconds))).await;

        // 计时期间被重新触发或已关闭：旧计时器失效。
        let still_current = {
            let state = lock_state();
            state.generation == generation && state.event_key.is_some()
        };
        if !still_current {
            return;
        }

        if let Err(err) = dismiss_overlay(&app, OverlayDismissReason::Auto) {
            log::warn!("overlay 自动关闭失败：{err}");
        }
    });
}

/// 注册前端关闭请求监听器；进程内只注册一次。
fn ensure_dismiss_listener(app: &AppHandle) {
    DISMISS_LISTENER.get_or_init(|| {
        let handle = app.clone();
        app.listen(DISMISS_REQUEST_EVENT, move |event| {
            let reason = parse_dismiss_reason(Some(event.payload()));
            if let Err(err) = dismiss_overlay(&handle, reason) {
                log::warn!("处理 overlay 关闭请求失败：{err}");
            }
        });
    });
}

#[derive(serde::Deserialize)]
struct DismissRequest {
    #[serde(default)]
    reason: Option<String>,
}

/// 前端只能请求 `user` / `escape`；其他值按 `user` 处理。
fn parse_dismiss_reason(payload: Option<&str>) -> OverlayDismissReason {
    let requested = payload
        .and_then(|raw| serde_json::from_str::<DismissRequest>(raw).ok())
        .and_then(|request| request.reason);

    match requested.as_deref() {
        Some("escape") => OverlayDismissReason::Escape,
        _ => OverlayDismissReason::User,
    }
}

/// 对 URL query 值做百分号编码（仅保留 RFC 3986 unreserved 字符）。
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(*byte as char);
            }
            other => {
                const HEX: &[u8; 16] = b"0123456789ABCDEF";
                out.push('%');
                out.push(HEX[(other >> 4) as usize] as char);
                out.push(HEX[(other & 0x0f) as usize] as char);
            }
        }
    }
    out
}

fn kind_key(kind: BellEventKind) -> &'static str {
    match kind {
        BellEventKind::ClassStart => "class_start",
        BellEventKind::ClassEnd => "class_end",
        BellEventKind::BreakStart => "break_start",
        BellEventKind::BreakEnd => "break_end",
        BellEventKind::FocusStart => "focus_start",
        BellEventKind::Transition => "transition",
    }
}

fn kind_display_label(kind: BellEventKind) -> &'static str {
    match kind {
        BellEventKind::ClassStart => "上课啦",
        BellEventKind::ClassEnd => "下课啦",
        BellEventKind::BreakStart => "休息一下",
        BellEventKind::BreakEnd => "继续专注",
        BellEventKind::FocusStart => "开始专注",
        BellEventKind::Transition => "课间转换",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_payload() -> OverlayPayload {
        OverlayPayload {
            kind: BellEventKind::ClassEnd,
            event_key: "2026-12-02|timetable:period-1:end|08:45".to_owned(),
            label: "下课啦 · 休息 10 分钟".to_owned(),
            next_at: Some("08:55".to_owned()),
            next_label: Some("第 2 节".to_owned()),
            health_hint: Some("远眺 20 秒".to_owned()),
            auto_close_sec: 10,
            skippable: true,
            rest_minutes: Some(10),
        }
    }

    #[test]
    fn auto_close_is_clamped_to_contract_range() {
        let mut payload = sample_payload();
        payload.auto_close_sec = 120;
        assert_eq!(normalize_payload(&payload).auto_close_sec, 60);

        payload.auto_close_sec = 0;
        assert_eq!(normalize_payload(&payload).auto_close_sec, 0);
    }

    #[test]
    fn empty_label_and_event_key_get_defensive_fallbacks() {
        let mut payload = sample_payload();
        payload.label = "   ".to_owned();
        payload.event_key = String::new();

        let normalized = normalize_payload(&payload);
        assert_eq!(normalized.label, "下课啦");
        assert_eq!(normalized.event_key, "overlay:class_end");
    }

    #[test]
    fn percent_encode_handles_utf8_and_reserved_characters() {
        let encoded = percent_encode("休息 & \"quoted\"");
        assert!(!encoded.contains(' '));
        assert!(!encoded.contains('"'));
        assert!(encoded.contains("%20"));
        assert!(encoded.contains("%E4%BC%91%E6%81%AF"));
    }

    #[test]
    fn dismiss_reason_only_accepts_escape_from_frontend() {
        assert_eq!(
            parse_dismiss_reason(Some(r#"{"reason":"escape"}"#)),
            OverlayDismissReason::Escape
        );
        assert_eq!(
            parse_dismiss_reason(Some(r#"{"reason":"auto"}"#)),
            OverlayDismissReason::User
        );
        assert_eq!(parse_dismiss_reason(None), OverlayDismissReason::User);
        assert_eq!(
            parse_dismiss_reason(Some("not json")),
            OverlayDismissReason::User
        );
    }
}
