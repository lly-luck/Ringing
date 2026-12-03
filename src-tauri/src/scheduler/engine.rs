//! 1 秒 tick 调度引擎（S4）。
//!
//! 职责：
//! - 用 Tokio interval 每秒采样墙钟与单调时钟，交给 [`SchedulerState`] 判断；
//! - 执行触发副作用的固定顺序：音频 → 通知 → overlay → 托盘/运行时状态；
//! - 发送 `runtime://tick`、`runtime://timeline`、`bell://ringing`、`app://error`；
//! - 捕获循环异常并继续运行，提供 [`SchedulerEngine::stop`] 优雅停止。
//!
//! 状态机与去重规则见 [`super::state`]；本文件只负责「把状态机的结论变成动作」，
//! 并保证任何单个模块失败都不会让调度循环静默死亡。
//!
//! `AudioEngine` 以 `Arc` 持有并与进程同寿命。关闭总开关/暂停今天/退出时调用
//! `audio.stop_current()`；关闭总开关、暂停今天或关闭 overlay 设置时同时
//! `dismiss_overlay(Programmatic)`。

use std::collections::HashMap;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use chrono::{DateTime, Local, NaiveDate, NaiveTime, TimeZone};
use log::{info, warn};
use tauri::{AppHandle, Emitter};

use crate::audio::{AudioEngine, AudioError};
use crate::config::model::{
    AppConfig, AppErrorPayload, BellEvent, BellEventKind, BellRingingPayload, ErrorCode,
    ErrorScope, NextEvent, NotificationPayload, OverlayDismissReason, OverlayPayload, PlayOptions,
    RuntimeSnapshot, RuntimeStatus, SILENT_SOUND_ID, TickPayload, TrayStatus, event_key,
};
use crate::config::{ConfigError, RuntimeState, RuntimeStore};
use crate::platform::notifications::{NotificationError, Notifier};
use crate::platform::overlay;
use crate::platform::tray;
use crate::scheduler::state::{
    Clock, SchedulerState, SystemClock, event_datetime, scheduler_error_payload,
};

/// 调度 tick 间隔。
const TICK_INTERVAL: Duration = Duration::from_secs(1);

/// 同一错误码 + 文案的 `app://error` 去重窗口（契约 5.6）。
const ERROR_DEDUP: Duration = Duration::from_secs(60);

/// 全屏休息提醒轮换的健康提示。
const HEALTH_HINTS: &[&str] = &[
    "远眺 20 秒，放松眼睛",
    "站起来活动一下肩颈",
    "喝口水，补充水分",
    "做 3 次深呼吸",
    "看看窗外的远处",
    "伸展手腕和腰背",
    "离开屏幕走几步",
    "闭目休息一会儿",
];

/// 通知不可用时的空实现；调度仍会响铃与弹全屏。
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopNotifier;

impl Notifier for NoopNotifier {
    fn notify(&self, _payload: &NotificationPayload) -> Result<(), NotificationError> {
        Ok(())
    }
}

/// 调度引擎。内部 `Arc`，可克隆后放入 Tauri managed state。
#[derive(Clone)]
pub struct SchedulerEngine {
    inner: Arc<EngineInner>,
}

struct EngineInner {
    app: AppHandle,
    state: Mutex<SchedulerState>,
    /// 真实应用使用 `RuntimeStore` 持久化；`new` 的内存模式为 `None`。
    store: Option<Mutex<RuntimeStore>>,
    audio: Arc<AudioEngine>,
    notifier: Arc<dyn Notifier>,
    clock: Arc<dyn Clock>,
    stop: AtomicBool,
    started: AtomicBool,
    stop_notify: tokio::sync::Notify,
    reported: Mutex<HashMap<String, Instant>>,
    hint_index: AtomicUsize,
}

impl SchedulerEngine {
    /// 契约 6.2 兼容构造：使用内存中的 [`RuntimeState`]，不落盘。
    ///
    /// 真实应用应使用 [`SchedulerEngine::with_store`]，由引擎通过 `RuntimeStore`
    /// 持久化 fired/missed，保证重启与时钟回拨不重复。
    pub fn new(
        app: AppHandle,
        config: AppConfig,
        runtime: RuntimeState,
        audio: Arc<AudioEngine>,
        notifier: Arc<dyn Notifier>,
    ) -> Self {
        Self::build(
            app,
            config,
            runtime,
            None,
            audio,
            notifier,
            Arc::new(SystemClock),
        )
    }

    /// 真实应用入口：从 `RuntimeStore` 恢复 fired/missed，并在 tick 后同步落盘。
    pub fn with_store(
        app: AppHandle,
        config: AppConfig,
        store: RuntimeStore,
        audio: Arc<AudioEngine>,
        notifier: Arc<dyn Notifier>,
    ) -> Self {
        Self::with_store_and_clock(app, config, store, audio, notifier, Arc::new(SystemClock))
    }

    /// 同 [`SchedulerEngine::with_store`]，但允许注入时钟（测试/诊断）。
    pub fn with_store_and_clock(
        app: AppHandle,
        config: AppConfig,
        store: RuntimeStore,
        audio: Arc<AudioEngine>,
        notifier: Arc<dyn Notifier>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        let runtime = store.snapshot();
        Self::build(
            app,
            config,
            runtime,
            Some(Mutex::new(store)),
            audio,
            notifier,
            clock,
        )
    }

    fn build(
        app: AppHandle,
        config: AppConfig,
        runtime: RuntimeState,
        store: Option<Mutex<RuntimeStore>>,
        audio: Arc<AudioEngine>,
        notifier: Arc<dyn Notifier>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        let now = clock.now_local();
        let state = SchedulerState::new(config, runtime, now);
        Self {
            inner: Arc::new(EngineInner {
                app,
                state: Mutex::new(state),
                store,
                audio,
                notifier,
                clock,
                stop: AtomicBool::new(false),
                started: AtomicBool::new(false),
                stop_notify: tokio::sync::Notify::new(),
                reported: Mutex::new(HashMap::new()),
                hint_index: AtomicUsize::new(0),
            }),
        }
    }

    /// 由内部 `Arc<EngineInner>` 构造，供后台循环复用同一套方法。
    fn from_inner(inner: Arc<EngineInner>) -> Self {
        Self { inner }
    }

    /// 启动 1 秒 tick 循环；重复调用无副作用。
    pub fn start(&self) {
        if self.inner.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let timeline = lock_state(&self.inner.state).timeline_payload();
        self.emit("runtime://timeline", &timeline);

        let inner = Arc::clone(&self.inner);
        tauri::async_runtime::spawn(async move {
            run_loop(inner).await;
        });
        info!("调度循环已启动（1 秒 tick，MissedTickBehavior::Skip）");
    }

    /// 停止循环并落盘运行时状态；退出流程调用。重复调用无副作用。
    pub fn stop(&self) {
        if !self.inner.started.load(Ordering::SeqCst) {
            return;
        }
        self.inner.stop.store(true, Ordering::SeqCst);
        self.inner.stop_notify.notify_one();
        self.inner.audio.stop_current();

        let runtime = lock_state(&self.inner.state).runtime().clone();
        if let Err(error) = self.sync_runtime(&runtime, false) {
            log::error!("退出前同步运行时状态失败：{error}");
        }
        if let Err(error) = self.flush_runtime() {
            log::error!("退出前写入 runtime.json 失败：{error}");
        }
        info!("调度停止请求已发出");
    }

    /// 配置保存/导入后重建当天时间线。
    ///
    /// 当天已过去的事件标记为已处理；未来事件正常。若从运行中切到关闭/暂停，
    /// 立即停止当前铃声并关闭 overlay。
    pub fn rebuild(&self, config: &AppConfig, now: DateTime<Local>) {
        let (outcome, previous_config, snapshot, tick_payload, timeline, runtime) = {
            let mut state = lock_state(&self.inner.state);
            let previous_config = state.config().clone();
            let outcome = state.rebuild(config, now);
            let snapshot = state.snapshot(now);
            let tick_payload = state.tick_payload(now);
            let timeline = state.timeline_payload();
            let runtime = state.runtime().clone();
            (
                outcome,
                previous_config,
                snapshot,
                tick_payload,
                timeline,
                runtime,
            )
        };

        if let Err(error) = self.sync_runtime(&runtime, false) {
            self.report_config_error(&error, now);
        }
        if let Some(payload) = outcome.error {
            self.report_error(payload);
        }

        let leaving_running = outcome.previous_status == RuntimeStatus::Running
            && outcome.status != RuntimeStatus::Running;
        let overlay_turned_off = previous_config.overlay.enabled && !config.overlay.enabled;
        if leaving_running || overlay_turned_off {
            self.inner.audio.stop_current();
            if let Err(error) =
                overlay::dismiss_overlay(&self.inner.app, OverlayDismissReason::Programmatic)
            {
                warn!("关闭全屏提醒失败：{error}");
            }
        }

        self.emit("runtime://timeline", &timeline);
        // 让状态变化（关闭/暂停/恢复）立即反映到前端，不必等下一秒 tick。
        self.emit("runtime://tick", &tick_payload);
        self.update_tray(&tray_status(config, &snapshot));
    }

    /// 当前快照（bootstrap / get_today_timeline）。
    pub fn snapshot(&self) -> RuntimeSnapshot {
        let now = self.inner.clock.now_local();
        lock_state(&self.inner.state).snapshot(now)
    }

    /// 当前运行时状态副本。
    pub fn runtime_snapshot(&self) -> RuntimeState {
        lock_state(&self.inner.state).runtime().clone()
    }

    /// 当前配置副本。
    pub fn config_snapshot(&self) -> AppConfig {
        lock_state(&self.inner.state).config().clone()
    }

    /// 当前日期。
    pub fn date(&self) -> NaiveDate {
        lock_state(&self.inner.state).date()
    }

    /// 与进程同寿命的音频引擎，S5 的试听/导入/删除命令直接复用。
    pub fn audio(&self) -> Arc<AudioEngine> {
        Arc::clone(&self.inner.audio)
    }

    /// 通知器（S5 一般不需要直接调用，调度器已使用）。
    pub fn notifier(&self) -> Arc<dyn Notifier> {
        Arc::clone(&self.inner.notifier)
    }

    /// 设置/清除「暂停今天」。暂停立即停止当前铃声并关闭 overlay，立即落盘。
    pub fn set_paused_today(&self, date: NaiveDate, paused: bool) -> Result<(), ConfigError> {
        let now = self.inner.clock.now_local();
        let (snapshot, tick_payload, config, runtime) = {
            let mut state = lock_state(&self.inner.state);
            state.set_paused_today(date, paused);
            let snapshot = state.snapshot(now);
            let tick_payload = state.tick_payload(now);
            let config = state.config().clone();
            let runtime = state.runtime().clone();
            (snapshot, tick_payload, config, runtime)
        };

        if paused {
            self.inner.audio.stop_current();
            if let Err(error) =
                overlay::dismiss_overlay(&self.inner.app, OverlayDismissReason::Programmatic)
            {
                warn!("暂停时关闭全屏提醒失败：{error}");
            }
        }

        self.sync_runtime(&runtime, true)?;
        self.emit("runtime://tick", &tick_payload);
        self.update_tray(&tray_status(&config, &snapshot));
        Ok(())
    }

    /// 立即写 `runtime.json`（退出/暂停等场景）。
    pub fn flush_runtime(&self) -> Result<(), ConfigError> {
        if let Some(store) = &self.inner.store {
            lock_store(store).flush()?;
        }
        Ok(())
    }

    // -----------------------------------------------------------------------
    // tick 与副作用
    // -----------------------------------------------------------------------

    fn tick_once(&self) {
        let now = self.inner.clock.now_local();
        let mono = self.inner.clock.now_instant();

        let (outcome, config, next_event, tick_payload, timeline, runtime) = {
            let mut state = lock_state(&self.inner.state);
            let outcome = state.tick(now, mono);
            let next_event = state.next_event(now);
            let tick_payload = state.tick_payload(now);
            let timeline = outcome.timeline_changed.then(|| state.timeline_payload());
            let config = state.config().clone();
            let runtime = state.runtime().clone();
            (outcome, config, next_event, tick_payload, timeline, runtime)
        };

        if let Err(error) = self.sync_runtime(&runtime, false) {
            self.report_config_error(&error, now);
        }
        if let Some(payload) = outcome.error {
            self.report_error(payload);
        }
        if let Some(payload) = timeline {
            self.emit("runtime://timeline", &payload);
        }

        for event in &outcome.due {
            self.trigger_event(&config, event, next_event.as_ref(), now);
        }

        self.emit("runtime://tick", &tick_payload);
        self.update_tray(&tray_status_from_tick(&config, &tick_payload));
    }

    /// 固定顺序：`bell://ringing` → 音频 → 通知 → overlay。
    fn trigger_event(
        &self,
        config: &AppConfig,
        event: &BellEvent,
        next_event: Option<&NextEvent>,
        now: DateTime<Local>,
    ) {
        let key = event_key(event);
        let fired_at = now.format("%H:%M:%S").to_string();
        info!("触发铃声事件 {key}（计划 {}，实际 {fired_at}）", event.at);
        self.emit(
            "bell://ringing",
            &BellRingingPayload {
                event: event.clone(),
                fired_at,
            },
        );

        match play_options(config, event) {
            Some(options) => {
                if let Err(error) = self.inner.audio.play_sound(&options) {
                    warn!("播放铃声失败（{key}）：{error}");
                    self.report_error(audio_error_payload(&error, &key, now));
                }
            }
            None => info!("事件 {key} 使用静音，跳过音频"),
        }

        if event.notify {
            let payload = notification_payload(event, next_event);
            if let Err(error) = self.inner.notifier.notify(&payload) {
                warn!("发送系统通知失败（{key}）：{error}");
                self.report_error(AppErrorPayload {
                    code: error.code(),
                    message: format!("系统通知发送失败：{error}"),
                    scope: ErrorScope::Notification,
                    at: format_timestamp(now),
                    event_key: Some(key.clone()),
                });
            }
        }

        if event.overlay {
            let hint = config.overlay.health_hints.then(|| {
                let index = self.inner.hint_index.fetch_add(1, Ordering::Relaxed);
                HEALTH_HINTS[index % HEALTH_HINTS.len()].to_owned()
            });
            if let Some(payload) = overlay_payload(config, event, next_event, hint) {
                if let Err(error) = overlay::show_overlay(&self.inner.app, &payload) {
                    warn!("显示全屏提醒失败（{key}）：{error}");
                    self.report_error(AppErrorPayload {
                        code: error.code(),
                        message: format!("全屏提醒不可用：{error}"),
                        scope: ErrorScope::Overlay,
                        at: format_timestamp(now),
                        event_key: Some(key),
                    });
                }
            }
        }
    }

    fn update_tray(&self, status: &TrayStatus) {
        if let Err(error) = tray::update_tray_status(&self.inner.app, status) {
            warn!("刷新托盘状态失败：{error}");
        }
    }

    /// 把状态机里的 runtime 同步到 `RuntimeStore`；有真实 store 时才写盘。
    fn sync_runtime(&self, runtime: &RuntimeState, flush: bool) -> Result<(), ConfigError> {
        if let Some(store) = &self.inner.store {
            let mut guard = lock_store(store);
            if guard.state() != runtime {
                guard.mutate(|state| *state = runtime.clone());
            }
            if flush {
                guard.flush()?;
            } else {
                guard.maybe_flush()?;
            }
        }
        Ok(())
    }

    fn report_config_error(&self, error: &ConfigError, now: DateTime<Local>) {
        self.report_error(AppErrorPayload {
            code: error.code(),
            message: format!("运行时状态写入失败：{error}"),
            scope: ErrorScope::Scheduler,
            at: format_timestamp(now),
            event_key: None,
        });
    }

    /// 发送 `app://error`；同一 `code + message` 60 秒内最多一次。
    fn report_error(&self, payload: AppErrorPayload) {
        let dedup_key = format!("{}|{}", payload.code.as_str(), payload.message);
        let now = Instant::now();
        {
            let mut reported = lock_map(&self.inner.reported);
            if let Some(previous) = reported.get(&dedup_key) {
                if now.duration_since(*previous) < ERROR_DEDUP {
                    return;
                }
            }
            reported.insert(dedup_key, now);
            if reported.len() > 64 {
                reported.retain(|_, at| now.duration_since(*at) < ERROR_DEDUP * 4);
            }
        }

        log::error!(
            "调度错误（{}，scope={:?}）：{}",
            payload.code,
            payload.scope,
            payload.message
        );
        if let Err(error) = self.inner.app.emit("app://error", &payload) {
            warn!("发送 app://error 失败：{error}");
        }
        lock_state(&self.inner.state).record_error(payload);
    }

    fn emit<S>(&self, event: &str, payload: &S)
    where
        S: serde::Serialize + Clone,
    {
        if let Err(error) = self.inner.app.emit(event, payload) {
            warn!("发送 {event} 失败：{error}");
        }
    }
}

/// 调度循环。外层捕获 panic，保证后台任务不会静默死亡。
async fn run_loop(inner: Arc<EngineInner>) {
    let mut interval = tokio::time::interval(TICK_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        if inner.stop.load(Ordering::SeqCst) {
            break;
        }
        tokio::select! {
            _ = inner.stop_notify.notified() => break,
            _ = interval.tick() => {
                let engine = SchedulerEngine::from_inner(Arc::clone(&inner));
                let result = std::panic::catch_unwind(AssertUnwindSafe(|| engine.tick_once()));
                if result.is_err() {
                    log::error!("调度 tick 发生 panic，已恢复循环");
                    let payload = scheduler_error_payload(
                        "调度循环发生内部异常，已继续运行",
                        ErrorCode::Internal,
                        Local::now(),
                    );
                    engine.report_error(payload);
                }
            }
        }
    }
    info!("调度循环已退出");
}

fn lock_state(state: &Mutex<SchedulerState>) -> MutexGuard<'_, SchedulerState> {
    state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_store(store: &Mutex<RuntimeStore>) -> MutexGuard<'_, RuntimeStore> {
    store
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_map(map: &Mutex<HashMap<String, Instant>>) -> MutexGuard<'_, HashMap<String, Instant>> {
    map.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

// ---------------------------------------------------------------------------
// 纯函数：触发参数组装（便于单元测试）
// ---------------------------------------------------------------------------

/// 从配置与事件组装 `PlayOptions`；`silent` 返回 `None` 表示跳过音频。
pub fn play_options(config: &AppConfig, event: &BellEvent) -> Option<PlayOptions> {
    let sound_id = event
        .sound_id
        .clone()
        .unwrap_or_else(|| config.sound.default_sound_id.clone());
    if sound_id == SILENT_SOUND_ID {
        return None;
    }
    Some(PlayOptions {
        sound_id,
        volume: config.sound.master_volume,
        duration_sec: config.sound.ring_duration_sec,
        fade_out_ms: config.sound.fade_out_ms,
    })
}

/// 构造静音通知 payload。
pub fn notification_payload(event: &BellEvent, next: Option<&NextEvent>) -> NotificationPayload {
    let title = if event.label.trim().is_empty() {
        kind_notification_label(event.kind).to_owned()
    } else {
        format!("{} · {}", kind_notification_label(event.kind), event.label)
    };
    let body = match next {
        Some(next) => format!("{} · 下一铃 {}", event.at, next.at),
        None => format!("{} · 今日最后一铃", event.at),
    };
    NotificationPayload {
        kind: event.kind,
        event_key: event_key(event),
        title,
        body,
        at: event.at.clone(),
        next_at: next.map(|next| next.at.clone()),
        next_label: next.map(|next| next.label.clone()),
        silent: true,
    }
}

/// 构造全屏提醒 payload；不满足显示条件时返回 `None`。
///
/// 调度器负责的判断（契约 6.2 / S2-a6 交接）：
/// - overlay 总开关与事件类型开关（事件上的 `overlay` 已计算）；
/// - 休息超过 `max_rest_overlay_min`；
/// - 休息跨天（例如最后一节课后直接到第二天）。
pub fn overlay_payload(
    config: &AppConfig,
    event: &BellEvent,
    next: Option<&NextEvent>,
    health_hint: Option<String>,
) -> Option<OverlayPayload> {
    if !config.overlay.enabled || !event.overlay {
        return None;
    }

    let rest = rest_minutes(config, event, next);
    if let Some(minutes) = rest {
        if minutes > config.overlay.max_rest_overlay_min {
            return None;
        }
    }

    // 固定课表的下课/课间转换如果没有同一天的下一个事件，说明休息跨天或未知，
    // 不适合弹「休息提醒」全屏。
    if matches!(
        event.kind,
        BellEventKind::ClassEnd | BellEventKind::Transition
    ) {
        match next {
            None => return None,
            Some(next) if next.date != event.date => return None,
            _ => {}
        }
    }

    Some(OverlayPayload {
        kind: event.kind,
        event_key: event_key(event),
        label: overlay_label(event, rest),
        next_at: next.map(|next| next.at.clone()),
        next_label: next.map(|next| next.label.clone()),
        health_hint,
        auto_close_sec: config.overlay.auto_close_sec,
        skippable: rest.map_or(true, |minutes| {
            minutes <= config.overlay.max_rest_overlay_min
        }),
        rest_minutes: rest,
    })
}

/// 托盘状态文案。
pub fn tray_status(config: &AppConfig, snapshot: &RuntimeSnapshot) -> TrayStatus {
    tray_status_from_parts(
        config,
        snapshot.status,
        snapshot.enabled,
        snapshot.paused_date == Some(snapshot.date),
        snapshot.next_event.as_ref(),
    )
}

/// 由 `runtime://tick` payload 构造托盘状态，避免每秒克隆整条时间线。
pub fn tray_status_from_tick(config: &AppConfig, tick: &TickPayload) -> TrayStatus {
    tray_status_from_parts(
        config,
        tick.status,
        tick.enabled,
        tick.paused,
        tick.next_event.as_ref(),
    )
}

fn tray_status_from_parts(
    config: &AppConfig,
    status: RuntimeStatus,
    enabled: bool,
    paused_today: bool,
    next_event: Option<&NextEvent>,
) -> TrayStatus {
    let status_text = match status {
        RuntimeStatus::Running => "课间铃 · 运行中",
        RuntimeStatus::Disabled => "课间铃 · 已关闭",
        RuntimeStatus::PausedToday => "课间铃 · 暂停今天",
        RuntimeStatus::InactiveDay => "课间铃 · 今日未生效",
        RuntimeStatus::Onboarding => "课间铃 · 等待完成设置",
        RuntimeStatus::Error => "课间铃 · 运行异常",
    }
    .to_owned();
    let tooltip = match next_event {
        Some(next) => format!(
            "{status_text}\n下一铃：{} {}（还有 {} 秒）",
            next.label,
            next.at,
            next.seconds_until.max(0)
        ),
        None => format!("{status_text}\n下一铃：暂无"),
    };
    TrayStatus {
        status_text,
        tooltip,
        enabled,
        paused_today,
        mode: config.active_mode,
        next_event: next_event.cloned(),
    }
}

fn rest_minutes(config: &AppConfig, event: &BellEvent, next: Option<&NextEvent>) -> Option<u32> {
    match event.kind {
        BellEventKind::BreakStart => Some(config.interval.break_min),
        BellEventKind::ClassEnd | BellEventKind::Transition => {
            let next = next?;
            if next.date != event.date {
                return None;
            }
            let from = event_datetime(event)?;
            let to = next_datetime(next)?;
            let minutes = to.signed_duration_since(from).num_minutes();
            u32::try_from(minutes).ok()
        }
        _ => None,
    }
}

fn next_datetime(next: &NextEvent) -> Option<DateTime<Local>> {
    let time = NaiveTime::parse_from_str(&next.at, "%H:%M").ok()?;
    let naive = next.date.and_time(time);
    match Local.from_local_datetime(&naive) {
        chrono::LocalResult::Single(value) => Some(value),
        chrono::LocalResult::Ambiguous(earliest, _) => Some(earliest),
        chrono::LocalResult::None => None,
    }
}

fn overlay_label(event: &BellEvent, rest: Option<u32>) -> String {
    let base = kind_overlay_label(event.kind);
    match (event.kind, rest) {
        (BellEventKind::ClassEnd | BellEventKind::BreakStart, Some(minutes)) => {
            format!("{base} · 休息 {minutes} 分钟")
        }
        _ if !event.label.trim().is_empty() => format!("{base} · {}", event.label),
        _ => base.to_owned(),
    }
}

fn kind_notification_label(kind: BellEventKind) -> &'static str {
    match kind {
        BellEventKind::ClassStart => "上课铃",
        BellEventKind::ClassEnd => "下课铃",
        BellEventKind::BreakStart => "休息开始",
        BellEventKind::BreakEnd => "休息结束",
        BellEventKind::FocusStart => "专注开始",
        BellEventKind::Transition => "课间转换",
    }
}

fn kind_overlay_label(kind: BellEventKind) -> &'static str {
    match kind {
        BellEventKind::ClassStart => "上课啦",
        BellEventKind::ClassEnd => "下课啦",
        BellEventKind::BreakStart => "休息一下",
        BellEventKind::BreakEnd => "继续专注",
        BellEventKind::FocusStart => "开始专注",
        BellEventKind::Transition => "课间转换",
    }
}

fn audio_error_payload(error: &AudioError, key: &str, now: DateTime<Local>) -> AppErrorPayload {
    AppErrorPayload {
        code: error.code(),
        message: format!("播放铃声失败：{error}"),
        scope: ErrorScope::Audio,
        at: format_timestamp(now),
        event_key: Some(key.to_owned()),
    }
}

fn format_timestamp(now: DateTime<Local>) -> String {
    now.format("%Y-%m-%d %H:%M:%S").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::config::model::{
        ActiveMode, NextEvent, OverlaySettings, Period, ScheduleValidity, TimetablePlan,
    };

    fn date(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).expect("valid date")
    }

    fn config() -> AppConfig {
        let mut config = AppConfig::default();
        config.first_run_completed = true;
        config.active_mode = ActiveMode::Timetable;
        config.timetable = TimetablePlan {
            name: "测试".to_owned(),
            validity: ScheduleValidity {
                weekdays: [true; 7],
                ..ScheduleValidity::default()
            },
            periods: vec![
                Period {
                    id: "p1".to_owned(),
                    name: "第 1 节".to_owned(),
                    start: "09:00".to_owned(),
                    end: "09:45".to_owned(),
                    start_sound_id: None,
                    end_sound_id: None,
                },
                Period {
                    id: "p2".to_owned(),
                    name: "第 2 节".to_owned(),
                    start: "09:55".to_owned(),
                    end: "10:40".to_owned(),
                    start_sound_id: None,
                    end_sound_id: None,
                },
            ],
        };
        config
    }

    fn event(kind: BellEventKind, at: &str) -> BellEvent {
        BellEvent {
            id: "timetable:p1:start".to_owned(),
            kind,
            date: date(2026, 12, 2),
            at: at.to_owned(),
            label: "第 1 节".to_owned(),
            sound_id: None,
            notify: true,
            overlay: true,
        }
    }

    fn next(at: &str, label: &str) -> NextEvent {
        NextEvent {
            key: format!("2026-12-02|timetable:p1:end|{at}"),
            kind: BellEventKind::ClassEnd,
            label: label.to_owned(),
            date: date(2026, 12, 2),
            at: at.to_owned(),
            seconds_until: 600,
        }
    }

    #[test]
    fn play_options_uses_event_sound_then_default() {
        let mut config = config();
        config.sound.default_sound_id = "builtin:chime".to_owned();
        config.sound.master_volume = 42;
        config.sound.ring_duration_sec = 6;
        config.sound.fade_out_ms = 500;

        let default_event = event(BellEventKind::ClassStart, "09:00");
        let options = play_options(&config, &default_event).unwrap();
        assert_eq!(options.sound_id, "builtin:chime");
        assert_eq!(options.volume, 42);
        assert_eq!(options.duration_sec, 6);
        assert_eq!(options.fade_out_ms, 500);

        let mut custom = default_event;
        custom.sound_id = Some("builtin:wood".to_owned());
        assert_eq!(
            play_options(&config, &custom).unwrap().sound_id,
            "builtin:wood"
        );
    }

    #[test]
    fn play_options_skip_silent_event_or_default() {
        let mut config = config();
        let mut silent_event = event(BellEventKind::ClassStart, "09:00");
        silent_event.sound_id = Some(SILENT_SOUND_ID.to_owned());
        assert!(play_options(&config, &silent_event).is_none());

        config.sound.default_sound_id = SILENT_SOUND_ID.to_owned();
        assert!(play_options(&config, &event(BellEventKind::ClassStart, "09:00")).is_none());
    }

    #[test]
    fn notification_payload_includes_next_bell() {
        let payload = notification_payload(
            &event(BellEventKind::ClassStart, "09:00"),
            Some(&next("09:45", "第 1 节")),
        );
        assert_eq!(payload.title, "上课铃 · 第 1 节");
        assert_eq!(payload.body, "09:00 · 下一铃 09:45");
        assert_eq!(payload.next_at.as_deref(), Some("09:45"));
        assert!(payload.silent);
    }

    #[test]
    fn overlay_payload_respects_rest_threshold_and_cross_day() {
        let mut config = config();
        config.overlay = OverlaySettings {
            enabled: true,
            class_end: true,
            ..OverlaySettings::default()
        };

        // 09:45 下课 → 09:55 下一节，休息 10 分钟，允许。
        let mut end = event(BellEventKind::ClassEnd, "09:45");
        end.id = "timetable:p1:end".to_owned();
        let payload =
            overlay_payload(&config, &end, Some(&next("09:55", "第 2 节")), None).unwrap();
        assert_eq!(payload.rest_minutes, Some(10));
        assert_eq!(payload.label, "下课啦 · 休息 10 分钟");

        // 休息 90 分钟 > 阈值 60，只通知不弹全屏。
        config.overlay.max_rest_overlay_min = 60;
        let long = next("11:15", "第 3 节");
        assert!(overlay_payload(&config, &end, Some(&long), None).is_none());

        // 跨天：下一个事件在明天，视为休息过长。
        let mut tomorrow = next("09:00", "第 1 节");
        tomorrow.date = date(2026, 12, 3);
        assert!(overlay_payload(&config, &end, Some(&tomorrow), None).is_none());

        // 当天没有下一铃：不弹休息全屏。
        assert!(overlay_payload(&config, &end, None, None).is_none());
    }

    #[test]
    fn overlay_payload_respects_master_and_kind_switch() {
        let end = event(BellEventKind::ClassEnd, "09:45");
        let next_event = next("09:55", "第 2 节");

        let config = config(); // overlay 默认关闭
        assert!(overlay_payload(&config, &end, Some(&next_event), None).is_none());

        let mut disabled_event = event(BellEventKind::ClassEnd, "09:45");
        disabled_event.overlay = false;
        let mut enabled = config.clone();
        enabled.overlay.enabled = true;
        assert!(overlay_payload(&enabled, &disabled_event, Some(&next_event), None).is_none());
    }

    #[test]
    fn tray_status_reflects_state_and_next_event() {
        let config = config();
        let mut snapshot = RuntimeSnapshot {
            date: date(2026, 12, 2),
            status: RuntimeStatus::Running,
            enabled: true,
            paused_date: None,
            next_event: Some(next("09:55", "第 2 节")),
            timeline: Vec::new(),
            missed_today: Vec::new(),
            last_error: None,
        };
        let status = tray_status(&config, &snapshot);
        assert_eq!(status.status_text, "课间铃 · 运行中");
        assert!(!status.paused_today);
        assert!(status.next_event.is_some());

        snapshot.status = RuntimeStatus::PausedToday;
        snapshot.paused_date = Some(date(2026, 12, 2));
        let paused = tray_status(&config, &snapshot);
        assert_eq!(paused.status_text, "课间铃 · 暂停今天");
        assert!(paused.paused_today);
    }
}
