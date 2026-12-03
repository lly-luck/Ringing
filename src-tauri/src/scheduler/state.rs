//! 调度器状态机（S4）。
//!
//! 本模块是**纯状态机**：不读文件、不创建 Tauri 窗口、不调用音频/通知，
//! 也不直接获取系统时间。调用方把墙钟时间（`DateTime<Local>`）与单调时钟
//! （`Instant`）传进来，核心只负责回答三个问题：
//!
//! 1. 现在应该触发哪些事件（且只触发一次）；
//! 2. 哪些事件已经超过 90 秒宽限、只能标记 `missed`；
//! 3. 当前时间线、下一铃与运行状态是什么。
//!
//! 这样睡眠唤醒、时钟回拨/前拨、跨天、配置重建都能用普通单元测试覆盖，
//! 不依赖真实系统时间与 Tauri 运行时。
//!
//! 去重与补偿规则（PROJECT_PLAN 7.3，契约 3.2 / 3.3 / 6.2）：
//!
//! - 事件键 = `日期|事件ID|HH:mm`，每次处理都写入 `RuntimeState`：
//!   - 正常触发、宽限内补响、启动/重建时跳过、关闭/暂停期间推进
//!     → `fired`（记录处理时刻）；
//!   - 超过 90 秒宽限 → `missed_today`。
//! - 启动与配置重建时，`at < now` 的事件直接记为已处理，不补响。
//! - 跨天与漂移补偿重建时**不**预跳过过去事件，交给同一 tick 的补偿扫描
//!   按 90 秒宽限处理，因此 00:00 事件、睡眠唤醒都能被正确判定。
//! - 时钟回拨只可能把事件重新变成 `at > now` 或仍然过期；`fired` 集合阻止重复。
//! - 时钟前拨超过宽限的事件标记 `missed`，不会集中补响成风暴。
//!
//! 漂移检测：每个 tick 同时比较墙钟差与单调时钟差。两者相差超过 2 秒，
//! 或单调时钟 tick 间隔超过 5 秒，视为睡眠唤醒/系统卡顿/时钟跳变，重建时间线
//! 并进入补偿扫描。

use std::collections::HashSet;
use std::time::Instant;

use chrono::{DateTime, Local, NaiveDate, NaiveTime, TimeZone};
use log::{info, warn};

use crate::config::RuntimeState;
use crate::config::model::{
    AppConfig, AppErrorPayload, BellEvent, ErrorCode, ErrorScope, NextEvent, RuntimeSnapshot,
    RuntimeStatus, TickPayload, TimelineEvent, TimelineEventStatus, TimelinePayload, event_key,
};
use crate::scheduler::timeline::{
    DEFAULT_NEXT_EVENT_MAX_DAYS, ScheduleError, find_next_event, generate_day_events,
};

/// 迟到宽限：事件时间之后 90 秒内仍补响一次。
pub const GRACE_SECONDS: i64 = 90;

/// 墙钟差与单调时钟差允许的最大偏差（秒）。超过则视为时钟跳变/睡眠唤醒。
pub const WALL_MONO_DRIFT_SECONDS: i64 = 2;

/// 两个 tick 之间允许的最大单调时钟间隔（秒）。超过则视为睡眠/卡顿。
pub const TICK_GAP_SECONDS: i64 = 5;

/// 可注入时钟。生产环境使用 [`SystemClock`]，测试可注入手动时钟。
///
/// 核心状态机本身只接收 [`SchedulerState::tick`] 传入的时间，不直接依赖该
/// trait；引擎层用它在每次 tick 采样墙钟与单调时钟。
pub trait Clock: Send + Sync {
    /// 当前本地时间。
    fn now_local(&self) -> DateTime<Local>;
    /// 当前单调时钟。
    fn now_instant(&self) -> Instant;
}

/// 系统时钟实现。
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_local(&self) -> DateTime<Local> {
        Local::now()
    }

    fn now_instant(&self) -> Instant {
        Instant::now()
    }
}

/// 一次 tick 的采样值。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TickSample {
    /// 墙钟时间。
    pub wall: DateTime<Local>,
    /// 单调时钟。
    pub mono: Instant,
}

/// 一次 tick 的处理结果。副作用（音频/通知/overlay/托盘）由引擎执行。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TickOutcome {
    /// 本次应触发的事件，按时间线顺序。
    pub due: Vec<BellEvent>,
    /// 本次新标记为错过的事件键。
    pub missed: Vec<String>,
    /// 因总开关关闭/暂停/未完成向导而推进、但未触发的事件键。
    pub suppressed: Vec<String>,
    /// 是否跨天。
    pub day_changed: bool,
    /// 是否检测到睡眠唤醒/卡顿/时钟跳变。
    pub compensated: bool,
    /// 时间线是否变化（跨天、补偿重建），引擎应发送 `runtime://timeline`。
    pub timeline_changed: bool,
    /// 本次需要上报的关键错误。
    pub error: Option<AppErrorPayload>,
}

/// 配置重建结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RebuildOutcome {
    /// 重建前的运行状态。
    pub previous_status: RuntimeStatus,
    /// 重建后的运行状态。
    pub status: RuntimeStatus,
    /// 是否需要上报关键错误。
    pub error: Option<AppErrorPayload>,
}

/// 调度器核心状态机。
pub struct SchedulerState {
    config: AppConfig,
    runtime: RuntimeState,
    date: NaiveDate,
    timeline: Vec<TimelineEvent>,
    /// 当天已处理的事件键（与 runtime 的 fired/missed 保持一致）。
    handled: HashSet<String>,
    /// 时间线生成错误；`Some` 时状态为 [`RuntimeStatus::Error`]。
    timeline_error: Option<String>,
    last_error: Option<AppErrorPayload>,
    /// 用于计算下一铃的缓存；事件到达或时间线变化时重算。
    next_bell: Option<BellEvent>,
    /// 7 天窗口内已确认没有任何下一铃；避免每秒重复扫描。
    next_exhausted: bool,
    /// 上一次 tick 的采样，用于漂移检测。
    sample: Option<TickSample>,
}

impl SchedulerState {
    /// 创建状态机：加载当天时间线，并把 `at < now` 的事件标记为已处理。
    ///
    /// 启动不补响：即使事件仍在 90 秒宽限内，只要发生在本状态机创建之前，
    /// 都视为历史事件。跨天与补偿扫描不走这条路径。
    pub fn new(config: AppConfig, mut runtime: RuntimeState, now: DateTime<Local>) -> Self {
        let date = now.date_naive();
        runtime.clear_day(date);
        runtime.prune_fired(now);

        let mut state = Self {
            config,
            runtime,
            date,
            timeline: Vec::new(),
            handled: HashSet::new(),
            timeline_error: None,
            last_error: None,
            next_bell: None,
            next_exhausted: false,
            sample: None,
        };
        state.regenerate(date, now, true);
        state.ensure_next(now, true);
        state
    }

    /// 当前配置。
    pub fn config(&self) -> &AppConfig {
        &self.config
    }

    /// 当前运行时状态（只读）。
    pub fn runtime(&self) -> &RuntimeState {
        &self.runtime
    }

    /// 当前时间线（含运行状态）。
    pub fn timeline(&self) -> &[TimelineEvent] {
        &self.timeline
    }

    /// 当前日期。
    pub fn date(&self) -> NaiveDate {
        self.date
    }

    /// 最近一次需要展示的错误。
    pub fn last_error(&self) -> Option<&AppErrorPayload> {
        self.last_error.as_ref()
    }

    /// 记录一条需要展示的错误；不改变运行状态（避免音频等瞬时错误长期拖垮状态）。
    pub fn record_error(&mut self, payload: AppErrorPayload) {
        self.last_error = Some(payload);
    }

    /// 计算当前运行状态（契约 3.2）。
    ///
    /// 顺序：`onboarding` → `disabled` → `paused_today` → `error` → `inactive_day` → `running`。
    pub fn status(&self) -> RuntimeStatus {
        if !self.config.first_run_completed {
            return RuntimeStatus::Onboarding;
        }
        if !self.config.enabled {
            return RuntimeStatus::Disabled;
        }
        if self.runtime.is_paused_on(self.date) {
            return RuntimeStatus::PausedToday;
        }
        if self.timeline_error.is_some() {
            return RuntimeStatus::Error;
        }
        if self.timeline.is_empty() {
            return RuntimeStatus::InactiveDay;
        }
        RuntimeStatus::Running
    }

    /// 处理一个 1 秒 tick。
    pub fn tick(&mut self, now: DateTime<Local>, mono: Instant) -> TickOutcome {
        let mut outcome = TickOutcome::default();
        let today = now.date_naive();

        let day_changed = today != self.date;
        if day_changed {
            info!("调度跨天：{} → {today}", self.date);
            outcome.error = self.switch_day(today, now);
            outcome.day_changed = true;
            outcome.timeline_changed = true;
        }

        let compensated = self.detect_drift(now, mono);
        self.sample = Some(TickSample { wall: now, mono });

        if compensated {
            outcome.compensated = true;
            if !day_changed {
                // 补偿扫描：重建时间线后交给下面的 due 处理，不预跳过过去事件。
                let error = self.regenerate(today, now, false);
                if outcome.error.is_none() {
                    outcome.error = error;
                }
                outcome.timeline_changed = true;
            }
        }

        self.process_due(now, &mut outcome);
        self.ensure_next(now, day_changed || compensated);
        outcome
    }

    /// 配置保存/导入后重建当天时间线。
    ///
    /// 当天 `at < now` 的事件按契约标记为已处理，不补响；未来事件正常。
    pub fn rebuild(&mut self, config: &AppConfig, now: DateTime<Local>) -> RebuildOutcome {
        let previous_status = self.status();
        self.config = config.clone();
        let error = self.regenerate(self.date, now, true);
        self.ensure_next(now, true);
        RebuildOutcome {
            previous_status,
            status: self.status(),
            error,
        }
    }

    /// 设置/清除「暂停今天」。暂停与恢复都不补响历史事件。
    pub fn set_paused_today(&mut self, date: NaiveDate, paused: bool) {
        self.runtime.set_paused(date, paused);
    }

    /// 构造运行时快照（bootstrap / get_today_timeline）。
    pub fn snapshot(&mut self, now: DateTime<Local>) -> RuntimeSnapshot {
        let next_event = self.next_event(now);
        RuntimeSnapshot {
            date: self.date,
            status: self.status(),
            enabled: self.config.enabled,
            paused_date: self.runtime.paused_date,
            next_event,
            timeline: self.timeline.clone(),
            missed_today: self.runtime.missed_today.clone(),
            last_error: self.last_error.clone(),
        }
    }

    /// 构造 `runtime://tick` payload。
    pub fn tick_payload(&mut self, now: DateTime<Local>) -> TickPayload {
        let next_event = self.next_event(now);
        TickPayload {
            status: self.status(),
            enabled: self.config.enabled,
            paused: self.runtime.is_paused_on(self.date),
            seconds_until: next_event.as_ref().map(|next| next.seconds_until),
            next_event,
            server_date: now.date_naive(),
            server_time: now.format("%H:%M:%S").to_string(),
        }
    }

    /// 构造 `runtime://timeline` payload。
    pub fn timeline_payload(&self) -> TimelinePayload {
        TimelinePayload {
            date: self.date,
            mode: self.config.active_mode,
            events: self.timeline.clone(),
        }
    }

    /// 下一铃；当天没有未来事件时向后最多查 7 天，仅用于展示。
    pub fn next_event(&mut self, now: DateTime<Local>) -> Option<NextEvent> {
        self.ensure_next(now, false);
        let event = self.next_bell.as_ref()?;
        let at = event_datetime(event)?;
        Some(NextEvent {
            key: event_key(event),
            kind: event.kind,
            label: event.label.clone(),
            date: event.date,
            at: event.at.clone(),
            seconds_until: at.signed_duration_since(now).num_seconds(),
        })
    }

    // -----------------------------------------------------------------------
    // 内部实现
    // -----------------------------------------------------------------------

    /// 跨天：清理昨天状态，为新日期生成时间线，并**不**预跳过过去事件。
    fn switch_day(&mut self, date: NaiveDate, now: DateTime<Local>) -> Option<AppErrorPayload> {
        self.date = date;
        self.runtime.clear_day(date);
        self.runtime.prune_fired(now);
        self.regenerate(date, now, false)
    }

    /// 重新生成时间线，并用 runtime 的 fired/missed 恢复状态。
    ///
    /// `skip_past = true`：启动/配置重建，`at < now` 的事件直接记为已处理。
    /// `skip_past = false`：跨天/补偿扫描，过去事件留给 `process_due` 按宽限判定。
    fn regenerate(
        &mut self,
        date: NaiveDate,
        now: DateTime<Local>,
        skip_past: bool,
    ) -> Option<AppErrorPayload> {
        self.handled.clear();
        self.next_exhausted = false;
        match generate_day_events(&self.config, date) {
            Ok(events) => {
                self.timeline_error = None;
                let mut timeline = Vec::with_capacity(events.len());
                for event in events {
                    let key = event_key(&event);
                    let status = if self.runtime.missed_today.contains(&key) {
                        self.handled.insert(key);
                        TimelineEventStatus::Missed
                    } else if self.runtime.is_fired(&key) {
                        self.handled.insert(key);
                        TimelineEventStatus::Fired
                    } else if skip_past && event_datetime(&event).is_some_and(|at| at < now) {
                        // 启动/配置重建不补响：直接记为已处理，并持久化防止
                        // 重启或时钟回拨后再次触发。
                        self.runtime.mark_fired(key.clone(), now);
                        self.handled.insert(key);
                        TimelineEventStatus::Fired
                    } else {
                        TimelineEventStatus::Upcoming
                    };
                    timeline.push(TimelineEvent { event, status });
                }
                self.timeline = timeline;
                None
            }
            Err(error) => {
                self.timeline.clear();
                self.timeline_error = Some(error.to_string());
                let payload = timeline_error_payload(&error, now);
                self.last_error = Some(payload.clone());
                warn!("生成时间线失败：{error}");
                Some(payload)
            }
        }
    }

    /// 扫描 `at <= now` 且未处理的事件，按宽限与运行状态分类。
    fn process_due(&mut self, now: DateTime<Local>, outcome: &mut TickOutcome) {
        let gated = matches!(
            self.status(),
            RuntimeStatus::Onboarding | RuntimeStatus::Disabled | RuntimeStatus::PausedToday
        );

        for index in 0..self.timeline.len() {
            if self.timeline[index].status != TimelineEventStatus::Upcoming {
                continue;
            }
            let event = self.timeline[index].event.clone();
            let key = event_key(&event);
            if self.handled.contains(&key) {
                continue;
            }
            let Some(at) = event_datetime(&event) else {
                // 时间线由纯函数生成，理论上不会出现；防御性记录后跳过。
                warn!("事件时间无法解析，跳过：{key} at={}", event.at);
                continue;
            };
            if at > now {
                continue;
            }

            let late_ms = now.signed_duration_since(at).num_milliseconds();
            if gated {
                // 总开关关闭/暂停今天/未完成向导：推进但不触发，恢复后只响未来事件。
                self.runtime.mark_fired(key.clone(), now);
                self.handled.insert(key.clone());
                self.timeline[index].status = TimelineEventStatus::Fired;
                info!("事件 {key} 在关闭/暂停期间到达，已推进但不触发");
                outcome.suppressed.push(key);
            } else if late_ms <= GRACE_SECONDS * 1000 {
                self.runtime.mark_fired(key.clone(), now);
                self.handled.insert(key.clone());
                self.timeline[index].status = TimelineEventStatus::Fired;
                outcome.due.push(event);
            } else {
                self.runtime.mark_missed(key.clone());
                self.handled.insert(key.clone());
                self.timeline[index].status = TimelineEventStatus::Missed;
                warn!(
                    "事件 {key} 迟到 {} 秒，超过 {GRACE_SECONDS} 秒宽限，标记 missed",
                    late_ms / 1000
                );
                outcome.missed.push(key);
            }
        }
    }

    /// 漂移检测：墙钟差与单调时钟差相差 >2 秒，或 tick 间隔 >5 秒。
    fn detect_drift(&self, now: DateTime<Local>, mono: Instant) -> bool {
        let Some(previous) = self.sample else {
            return false;
        };
        let wall_ms = now.signed_duration_since(previous.wall).num_milliseconds();
        let mono_ms = mono.saturating_duration_since(previous.mono).as_millis() as i64;
        let drift_ms = (wall_ms - mono_ms).abs();
        let drift = drift_ms > WALL_MONO_DRIFT_SECONDS * 1000 || mono_ms > TICK_GAP_SECONDS * 1000;
        if drift {
            info!(
                "检测到调度漂移（睡眠唤醒/卡顿/时钟跳变），进入补偿扫描：wall_delta={wall_ms}ms, mono_delta={mono_ms}ms, 偏差={drift_ms}ms"
            );
        }
        drift
    }

    /// 按需重算下一铃。缓存仍指向未来事件、或已确认 7 天内没有事件时
    /// 不重复搜索（跨天/补偿/重建会强制重算）。
    fn ensure_next(&mut self, now: DateTime<Local>, force: bool) {
        if !force {
            if self.next_exhausted {
                return;
            }
            if self
                .next_bell
                .as_ref()
                .and_then(event_datetime)
                .is_some_and(|at| at > now)
            {
                return;
            }
        }
        self.recompute_next(now);
    }

    fn recompute_next(&mut self, now: DateTime<Local>) {
        // 配置非法时 find_next_event 也会失败；避免每秒重复日志。
        if self.timeline_error.is_some() {
            self.next_bell = None;
            return;
        }
        for item in &self.timeline {
            if item.status != TimelineEventStatus::Upcoming {
                continue;
            }
            if let Some(at) = event_datetime(&item.event) {
                if at > now {
                    self.next_bell = Some(item.event.clone());
                    self.next_exhausted = false;
                    return;
                }
            }
        }

        // 当天没有未来事件：向后最多 7 天查找，仅用于托盘/仪表盘显示。
        // 用 1 毫秒而不是 1 秒，避免恰好跨分钟时漏掉下一分钟的 00 秒事件。
        let from = now + chrono::Duration::milliseconds(1);
        match find_next_event(&self.config, from, DEFAULT_NEXT_EVENT_MAX_DAYS) {
            Ok(next) => {
                self.next_exhausted = next.is_none();
                self.next_bell = next;
            }
            Err(error) => {
                self.next_bell = None;
                self.last_error = Some(timeline_error_payload(&error, now));
                warn!("查找下一铃失败：{error}");
            }
        }
    }
}

/// 把事件时间 `date + "HH:mm"` 转成本地时间。
pub fn event_datetime(event: &BellEvent) -> Option<DateTime<Local>> {
    let time = NaiveTime::parse_from_str(&event.at, "%H:%M").ok()?;
    let naive = event.date.and_time(time);
    match Local.from_local_datetime(&naive) {
        chrono::LocalResult::Single(value) => Some(value),
        // 夏令时回拨的重复时刻取较早的一个；中国无夏令时，属于防御性处理。
        chrono::LocalResult::Ambiguous(earliest, _) => Some(earliest),
        chrono::LocalResult::None => None,
    }
}

/// 时间线生成失败时的 `app://error` payload。
pub fn timeline_error_payload(error: &ScheduleError, now: DateTime<Local>) -> AppErrorPayload {
    AppErrorPayload {
        code: error.code(),
        message: format!("生成时间线失败：{error}"),
        scope: ErrorScope::Scheduler,
        at: now.format("%Y-%m-%d %H:%M:%S").to_string(),
        event_key: None,
    }
}

/// 其他调度错误（例如运行时状态写盘失败）的通用 payload。
pub fn scheduler_error_payload(
    message: impl Into<String>,
    code: ErrorCode,
    now: DateTime<Local>,
) -> AppErrorPayload {
    AppErrorPayload {
        code,
        message: message.into(),
        scope: ErrorScope::Scheduler,
        at: now.format("%Y-%m-%d %H:%M:%S").to_string(),
        event_key: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    use chrono::Local;
    use serde_json;

    use crate::config::model::{ActiveMode, IntervalPlan, Period, ScheduleValidity, TimetablePlan};

    fn date(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).expect("valid date")
    }

    fn at(y: i32, m: u32, d: u32, h: u32, min: u32, s: u32) -> DateTime<Local> {
        Local
            .with_ymd_and_hms(y, m, d, h, min, s)
            .single()
            .expect("valid local time")
    }

    fn mono(seconds: u64) -> Instant {
        Instant::now() + Duration::from_secs(seconds)
    }

    fn period(id: &str, name: &str, start: &str, end: &str) -> Period {
        Period {
            id: id.to_owned(),
            name: name.to_owned(),
            start: start.to_owned(),
            end: end.to_owned(),
            start_sound_id: None,
            end_sound_id: None,
        }
    }

    fn timetable_config(periods: Vec<Period>) -> AppConfig {
        let mut config = AppConfig::default();
        config.first_run_completed = true;
        config.enabled = true;
        config.active_mode = ActiveMode::Timetable;
        config.timetable = TimetablePlan {
            name: "测试课表".to_owned(),
            validity: ScheduleValidity {
                weekdays: [true; 7],
                ..ScheduleValidity::default()
            },
            periods,
        };
        config
    }

    fn interval_config(start: &str, end: &str, work_min: u32, break_min: u32) -> AppConfig {
        let mut config = AppConfig::default();
        config.first_run_completed = true;
        config.enabled = true;
        config.active_mode = ActiveMode::Interval;
        config.interval = IntervalPlan {
            validity: ScheduleValidity {
                weekdays: [true; 7],
                ..ScheduleValidity::default()
            },
            work_min,
            break_min,
            start_time: start.to_owned(),
            end_time: end.to_owned(),
            ..IntervalPlan::default()
        };
        config
    }

    fn two_period_config() -> AppConfig {
        timetable_config(vec![
            period("period-1", "第 1 节", "09:00", "09:45"),
            period("period-2", "第 2 节", "10:00", "10:45"),
        ])
    }

    fn key_for(event: &BellEvent) -> String {
        event_key(event)
    }

    #[test]
    fn startup_does_not_replay_historical_events() {
        let config = two_period_config();
        let now = at(2026, 12, 2, 10, 10, 0);
        let state = SchedulerState::new(config, RuntimeState::new(), now);

        assert_eq!(state.status(), RuntimeStatus::Running);
        let fired: Vec<_> = state
            .timeline()
            .iter()
            .filter(|item| item.status == TimelineEventStatus::Fired)
            .map(|item| event_key(&item.event))
            .collect();
        assert_eq!(
            fired,
            vec![
                "2026-12-02|timetable:period-1:start|09:00".to_owned(),
                "2026-12-02|timetable:period-1:end|09:45".to_owned(),
                "2026-12-02|timetable:period-2:start|10:00".to_owned(),
            ]
        );
        for key in &fired {
            assert!(state.runtime().is_fired(key));
        }

        let mut state = state;
        let outcome = state.tick(at(2026, 12, 2, 10, 10, 1), mono(1));
        assert!(outcome.due.is_empty(), "启动后不应补响历史事件");
        let next = state.next_event(at(2026, 12, 2, 10, 10, 1)).unwrap();
        assert_eq!(next.at, "10:45");
    }

    #[test]
    fn grace_within_90_seconds_fires_once() {
        let config = two_period_config();
        let mut state = SchedulerState::new(config, RuntimeState::new(), at(2026, 12, 2, 8, 50, 0));

        // 第一次 tick 只建立采样基线。
        let first = state.tick(at(2026, 12, 2, 8, 50, 1), mono(1));
        assert!(!first.compensated);

        let outcome = state.tick(at(2026, 12, 2, 9, 0, 30), mono(31));
        assert_eq!(outcome.due.len(), 1, "90 秒内应补响一次");
        assert_eq!(
            key_for(&outcome.due[0]),
            "2026-12-02|timetable:period-1:start|09:00"
        );

        let again = state.tick(at(2026, 12, 2, 9, 0, 31), mono(32));
        assert!(again.due.is_empty(), "同一事件不得重复触发");
        assert!(
            state
                .runtime()
                .is_fired("2026-12-02|timetable:period-1:start|09:00")
        );
    }

    #[test]
    fn grace_beyond_90_seconds_is_missed() {
        let config = two_period_config();
        let mut state = SchedulerState::new(config, RuntimeState::new(), at(2026, 12, 2, 8, 50, 0));
        state.tick(at(2026, 12, 2, 8, 50, 1), mono(1));

        let outcome = state.tick(at(2026, 12, 2, 9, 2, 0), mono(121));
        assert!(outcome.due.is_empty(), "超过 90 秒不得补响");
        assert_eq!(
            outcome.missed,
            vec!["2026-12-02|timetable:period-1:start|09:00".to_owned()]
        );
        assert!(
            state
                .runtime()
                .missed_today
                .contains(&"2026-12-02|timetable:period-1:start|09:00".to_owned())
        );
        let item = state
            .timeline()
            .iter()
            .find(|item| item.event.at == "09:00")
            .unwrap();
        assert_eq!(item.status, TimelineEventStatus::Missed);
    }

    #[test]
    fn sleep_wake_compensates_without_storm() {
        let config = two_period_config();
        let mut state = SchedulerState::new(config, RuntimeState::new(), at(2026, 12, 2, 8, 50, 0));
        state.tick(at(2026, 12, 2, 8, 50, 1), mono(1));

        // 睡到 10:00:30：09:00 / 09:45 已超过宽限；10:00 只迟到 30 秒。
        let outcome = state.tick(at(2026, 12, 2, 10, 0, 30), mono(4230));
        assert!(outcome.compensated, "tick 间隔 >5 秒应触发补偿");
        assert_eq!(outcome.due.len(), 1, "宽限内只补响一次，不形成风暴");
        assert_eq!(
            key_for(&outcome.due[0]),
            "2026-12-02|timetable:period-2:start|10:00"
        );
        assert_eq!(outcome.missed.len(), 2);

        let next = state.tick(at(2026, 12, 2, 10, 0, 31), mono(4231));
        assert!(!next.compensated);
        assert!(next.due.is_empty(), "补偿后不得再次触发");
    }

    #[test]
    fn wall_clock_jump_triggers_compensation() {
        let config = two_period_config();
        let mut state = SchedulerState::new(config, RuntimeState::new(), at(2026, 12, 2, 8, 50, 0));
        state.tick(at(2026, 12, 2, 8, 50, 1), mono(1));

        // 单调时钟只走了 1 秒，墙钟却跳了 10 秒。
        let outcome = state.tick(at(2026, 12, 2, 8, 50, 11), mono(2));
        assert!(outcome.compensated);
        assert!(outcome.due.is_empty());
    }

    #[test]
    fn clock_rollback_does_not_repeat() {
        let config = two_period_config();
        let mut state = SchedulerState::new(config, RuntimeState::new(), at(2026, 12, 2, 8, 50, 0));
        state.tick(at(2026, 12, 2, 8, 50, 1), mono(1));

        let fired = state.tick(at(2026, 12, 2, 9, 0, 5), mono(65));
        assert_eq!(fired.due.len(), 1);

        // 回拨到 08:59:50：事件重新变成“未来”，但 fired 集合必须阻止重复。
        let rollback = state.tick(at(2026, 12, 2, 8, 59, 50), mono(66));
        assert!(rollback.compensated);
        assert!(rollback.due.is_empty());

        let after = state.tick(at(2026, 12, 2, 9, 0, 30), mono(67));
        assert!(after.due.is_empty(), "时钟回拨后不得重复响铃");
    }

    #[test]
    fn clock_forward_skips_events_beyond_grace() {
        let config = two_period_config();
        let mut state = SchedulerState::new(config, RuntimeState::new(), at(2026, 12, 2, 8, 50, 0));
        state.tick(at(2026, 12, 2, 8, 50, 1), mono(1));

        // 前拨到 10:00:30：09:00、09:45 均超时，10:00 在宽限内。
        let outcome = state.tick(at(2026, 12, 2, 10, 0, 30), mono(2));
        assert!(outcome.compensated);
        assert_eq!(outcome.due.len(), 1);
        assert_eq!(outcome.missed.len(), 2);
    }

    #[test]
    fn day_change_then_midnight_event_is_processed() {
        let config = interval_config("00:00", "00:05", 1, 1);
        let mut state =
            SchedulerState::new(config, RuntimeState::new(), at(2026, 12, 2, 23, 59, 50));
        state.tick(at(2026, 12, 2, 23, 59, 51), mono(1));

        let outcome = state.tick(at(2026, 12, 3, 0, 0, 1), mono(11));
        assert!(outcome.day_changed);
        assert!(outcome.compensated);
        assert_eq!(outcome.due.len(), 1, "跨天后 00:00 事件应正常判定");
        assert_eq!(
            key_for(&outcome.due[0]),
            "2026-12-03|interval:focus:1|00:00"
        );
        assert_eq!(state.date(), date(2026, 12, 3));

        let again = state.tick(at(2026, 12, 3, 0, 0, 2), mono(12));
        assert!(again.due.is_empty());
    }

    #[test]
    fn fired_keys_survive_restart_using_serialized_runtime() {
        let config = two_period_config();
        let mut first = SchedulerState::new(
            config.clone(),
            RuntimeState::new(),
            at(2026, 12, 2, 8, 50, 0),
        );
        first.tick(at(2026, 12, 2, 8, 50, 1), mono(1));
        let fired = first.tick(at(2026, 12, 2, 9, 0, 5), mono(65));
        assert_eq!(fired.due.len(), 1);

        let serialized = serde_json::to_string(first.runtime()).expect("serialize runtime");
        let restored: RuntimeState =
            serde_json::from_str(&serialized).expect("deserialize runtime");

        // 重启在 09:00 之前，避免“启动跳过历史事件”掩盖 fired 去重。
        let mut second = SchedulerState::new(config, restored, at(2026, 12, 2, 8, 59, 50));
        second.tick(at(2026, 12, 2, 8, 59, 51), mono(1));
        let outcome = second.tick(at(2026, 12, 2, 9, 0, 5), mono(15));
        assert!(outcome.due.is_empty(), "重启后 fired 键必须阻止重复");
    }

    #[test]
    fn disabled_state_advances_without_triggering_and_resumes_without_replay() {
        let mut config = two_period_config();
        config.enabled = false;
        let mut state = SchedulerState::new(
            config.clone(),
            RuntimeState::new(),
            at(2026, 12, 2, 8, 50, 0),
        );
        state.tick(at(2026, 12, 2, 8, 50, 1), mono(1));

        let outcome = state.tick(at(2026, 12, 2, 9, 0, 5), mono(65));
        assert!(outcome.due.is_empty(), "总开关关闭时不得触发");
        assert_eq!(outcome.suppressed.len(), 1);
        assert!(
            state
                .runtime()
                .is_fired("2026-12-02|timetable:period-1:start|09:00")
        );

        let mut enabled = config;
        enabled.enabled = true;
        let rebuilt = state.rebuild(&enabled, at(2026, 12, 2, 9, 0, 6));
        assert_eq!(rebuilt.previous_status, RuntimeStatus::Disabled);
        assert_eq!(rebuilt.status, RuntimeStatus::Running);

        let resumed = state.tick(at(2026, 12, 2, 9, 0, 7), mono(67));
        assert!(resumed.due.is_empty(), "恢复后不得补响关闭期间的事件");
    }

    #[test]
    fn paused_today_advances_without_triggering_and_resumes_without_replay() {
        let config = two_period_config();
        let mut state = SchedulerState::new(config, RuntimeState::new(), at(2026, 12, 2, 8, 50, 0));
        state.set_paused_today(date(2026, 12, 2), true);
        assert_eq!(state.status(), RuntimeStatus::PausedToday);
        state.tick(at(2026, 12, 2, 8, 50, 1), mono(1));

        let outcome = state.tick(at(2026, 12, 2, 9, 0, 5), mono(65));
        assert!(outcome.due.is_empty());

        state.set_paused_today(date(2026, 12, 2), false);
        let resumed = state.tick(at(2026, 12, 2, 9, 0, 6), mono(66));
        assert!(resumed.due.is_empty(), "恢复后不得补响暂停期间的事件");

        let next = state.tick(at(2026, 12, 2, 10, 0, 5), mono(6066));
        assert_eq!(next.due.len(), 1, "恢复后未来事件应正常触发");
        assert_eq!(
            key_for(&next.due[0]),
            "2026-12-02|timetable:period-2:start|10:00"
        );
    }

    #[test]
    fn config_change_rebuilds_timeline_and_skips_past_events() {
        let mut state = SchedulerState::new(
            two_period_config(),
            RuntimeState::new(),
            at(2026, 12, 2, 8, 50, 0),
        );
        state.tick(at(2026, 12, 2, 8, 50, 1), mono(1));

        let changed = timetable_config(vec![period("period-9", "新第 1 节", "09:10", "09:55")]);
        let outcome = state.rebuild(&changed, at(2026, 12, 2, 8, 50, 30));
        assert_eq!(outcome.status, RuntimeStatus::Running);
        assert!(
            state
                .timeline()
                .iter()
                .all(|item| item.event.at == "09:10" || item.event.at == "09:55")
        );

        let fired = state.tick(at(2026, 12, 2, 9, 10, 5), mono(35));
        assert_eq!(fired.due.len(), 1);
        assert_eq!(
            key_for(&fired.due[0]),
            "2026-12-02|timetable:period-9:start|09:10"
        );

        // 再次重建到更晚的时间：过去的事件应直接标记为已处理。
        let late = timetable_config(vec![period("period-9", "新第 1 节", "09:10", "09:55")]);
        state.rebuild(&late, at(2026, 12, 2, 9, 20, 0));
        let after = state.tick(at(2026, 12, 2, 9, 20, 1), mono(36));
        assert!(after.due.is_empty(), "重建时已过去的事件不得补响");
        assert!(
            state
                .runtime()
                .is_fired("2026-12-02|timetable:period-9:start|09:10")
        );
    }

    #[test]
    fn inactive_day_reports_inactive_and_finds_next_within_seven_days() {
        let mut config = timetable_config(vec![period("period-1", "第 1 节", "09:00", "09:45")]);
        // 2026-12-02 是周三；只允许周一，下一铃应在 2026-12-07。
        config.timetable.validity.weekdays = [true, false, false, false, false, false, false];
        let mut state = SchedulerState::new(config, RuntimeState::new(), at(2026, 12, 2, 12, 0, 0));
        assert_eq!(state.status(), RuntimeStatus::InactiveDay);
        assert!(state.timeline().is_empty());

        let next = state.next_event(at(2026, 12, 2, 12, 0, 0)).unwrap();
        assert_eq!(next.date, date(2026, 12, 7));
        assert_eq!(next.at, "09:00");
    }

    #[test]
    fn invalid_config_reports_error_without_panicking() {
        let mut config = two_period_config();
        config.timetable.periods.clear();
        let state = SchedulerState::new(config, RuntimeState::new(), at(2026, 12, 2, 8, 0, 0));
        assert_eq!(state.status(), RuntimeStatus::Error);
        assert!(state.timeline().is_empty());
        assert!(state.last_error().is_some());
    }

    #[test]
    fn midnight_pause_expires_on_day_change() {
        let config = interval_config("00:00", "00:05", 1, 1);
        let mut runtime = RuntimeState::new();
        runtime.set_paused(date(2026, 12, 2), true);
        let mut state = SchedulerState::new(config, runtime, at(2026, 12, 2, 23, 59, 50));
        assert_eq!(state.status(), RuntimeStatus::PausedToday);

        state.tick(at(2026, 12, 2, 23, 59, 51), mono(1));
        let outcome = state.tick(at(2026, 12, 3, 0, 0, 1), mono(11));
        assert!(outcome.day_changed);
        assert_eq!(state.status(), RuntimeStatus::Running);
        assert_eq!(state.runtime().paused_date, None);
    }
}
