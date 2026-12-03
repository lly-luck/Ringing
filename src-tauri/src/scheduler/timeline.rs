//! 纯函数时间线（S2-a1）。
//!
//! 把「某天该响哪些铃」计算成 `Vec<BellEvent>`。本模块不读文件、不依赖 Tauri、
//! 不获取系统时间：日期与当前时刻都由调用方传入，便于单元测试与未来复用。
//!
//! 规则（与 `docs/contracts/v0.1-contract.md` 1.3–1.5、2.1、6.1 对齐）：
//!
//! - 先统一过滤生效星期、日期期限（含起止当天）与跳过日期；未生效返回空列表。
//! - 固定课表按开始时间排序。每节生成 `class_start`；最后一节生成 `class_end`。
//!   相邻课程首尾相接（`previous.end == next.start`）时合并为**一个** `transition`
//!   事件，不再生成上一节的 `class_end` 和下一节的 `class_start`。
//!   合并事件 label 为 `课间 · <上一节名称> → <下一节名称>`，`sound_id` 取上一节的
//!   `end_sound_id`（`null` 表示默认铃声）。课程之间的空档不生成事件。
//! - 间隔模式从 `start_time` 起按 focus → break → resume 循环，只生成时间点
//!   `<= end_time` 的事件；末尾不足一轮时在完整事件处截断。`break_end` 与下一轮
//!   `focus_start` 同一分钟，按契约只保留 `focus_start`（见 [`sort_and_dedupe`]）。
//! - 同一分钟出现多个事件时，按优先级
//!   `class_start > class_end > transition > focus_start > break_start > break_end`
//!   保留第一个，其余丢弃并记录日志。
//!
//! `BellEvent.label` 对课表事件直接使用 `Period.name`；契约没有独立的「节次」字段，
//! 若需要「第 3 节 · 数学」这类文案，应把完整文案写进课程名称。

use chrono::{DateTime, Datelike, Days, Local, NaiveDate};
use log::warn;

use crate::config::model::{
    ActiveMode, AppConfig, BellEvent, BellEventKind, IntervalPlan, NotificationSettings,
    OverlaySettings, Period, ScheduleValidity, TimetablePlan,
};
use crate::config::validate::{
    parse_hhmm, validate_interval, validate_timetable, MAX_EVENTS_PER_DAY,
};

pub use crate::config::validate::ScheduleError;

/// 托盘/仪表盘查找下一铃的默认最大天数（含今天，即偏移 0–7 天）。
pub const DEFAULT_NEXT_EVENT_MAX_DAYS: u32 = 7;

/// 中间事件：只含生成所需字段，时间用「当天分钟数」表示，最后再映射成 `BellEvent`。
#[derive(Debug, Clone, PartialEq, Eq)]
struct RawEvent {
    id: String,
    kind: BellEventKind,
    at_min: u32,
    label: String,
    sound_id: Option<String>,
}

impl RawEvent {
    fn new(
        id: String,
        kind: BellEventKind,
        at_min: u32,
        label: String,
        sound_id: Option<String>,
    ) -> Self {
        Self {
            id,
            kind,
            at_min,
            label,
            sound_id,
        }
    }
}

/// 生成某天的全部事件，按时间升序返回。
///
/// 纯函数：`config` 与 `date` 都由调用方提供。未生效日期返回空 `Vec`；配置非法时
/// 返回 [`ScheduleError`]，不会 panic。
pub fn generate_day_events(
    config: &AppConfig,
    date: NaiveDate,
) -> Result<Vec<BellEvent>, ScheduleError> {
    let raw = match config.active_mode {
        ActiveMode::Timetable => {
            validate_timetable(&config.timetable)?;
            if !is_active_date(&config.timetable.validity, date) {
                return Ok(Vec::new());
            }
            build_timetable_events(&config.timetable)?
        }
        ActiveMode::Interval => {
            validate_interval(&config.interval)?;
            if !is_active_date(&config.interval.validity, date) {
                return Ok(Vec::new());
            }
            build_interval_events(&config.interval)?
        }
    };

    let events = finalize_events(config, date, raw);
    // 防御性检查：`validate_interval` 已按同一公式拦截，这里再兜一次，避免调用方
    // 绕过校验直接生成。
    if config.active_mode == ActiveMode::Interval && events.len() > MAX_EVENTS_PER_DAY {
        return Err(ScheduleError::EventLimitExceeded {
            count: events.len(),
            limit: MAX_EVENTS_PER_DAY,
        });
    }
    Ok(events)
}

/// 从 `from` 起向后最多 `max_days` 天查找下一个事件，仅用于托盘/仪表盘显示。
///
/// - 搜索偏移 `0..=max_days`（含今天与第 `max_days` 天），因此周五之后可以找到
///   下周一；`max_days = 0` 只搜索当天。
/// - 时间比较精确到秒：事件时刻 `>= from` 即返回。若要严格跳过当前时刻，调用方
///   可以传入稍晚的 `from`。
/// - 本函数不触发任何铃声。
pub fn find_next_event(
    config: &AppConfig,
    from: DateTime<Local>,
    max_days: u32,
) -> Result<Option<BellEvent>, ScheduleError> {
    let from_naive = from.naive_local();
    let base_date = from_naive.date();

    for offset in 0..=max_days {
        let date = match base_date.checked_add_days(Days::new(u64::from(offset))) {
            Some(date) => date,
            None => break,
        };
        for event in generate_day_events(config, date)? {
            let minutes = parse_hhmm(&event.at).ok_or_else(|| {
                ScheduleError::InvalidTimeFormat {
                    field: format!("event[{}].at", event.id),
                    value: event.at.clone(),
                }
            })?;
            let event_time = date
                .and_hms_opt(minutes / 60, minutes % 60, 0)
                .ok_or_else(|| ScheduleError::InvalidTimeFormat {
                    field: format!("event[{}].at", event.id),
                    value: event.at.clone(),
                })?;
            if event_time >= from_naive {
                return Ok(Some(event));
            }
        }
    }
    Ok(None)
}

/// 判断日期是否在生效规则内：星期、日期期限（含起止当天）、跳过日期。
fn is_active_date(validity: &ScheduleValidity, date: NaiveDate) -> bool {
    let weekday_index = date.weekday().num_days_from_monday() as usize;
    if !validity.weekdays[weekday_index] {
        return false;
    }
    if validity.start_date.is_some_and(|start| date < start) {
        return false;
    }
    if validity.end_date.is_some_and(|end| date > end) {
        return false;
    }
    !validity.skip_dates.contains(&date)
}

/// 生成固定课表的中间事件。
///
/// 调用前必须已通过 [`validate_timetable`]；这里仍返回 `Result`，避免解析失败时 panic。
fn build_timetable_events(plan: &TimetablePlan) -> Result<Vec<RawEvent>, ScheduleError> {
    let mut periods: Vec<(&Period, u32, u32)> = Vec::with_capacity(plan.periods.len());
    for period in &plan.periods {
        let start = parse_hhmm(&period.start).ok_or_else(|| ScheduleError::InvalidTimeFormat {
            field: format!("period[{}].start", period.id),
            value: period.start.clone(),
        })?;
        let end = parse_hhmm(&period.end).ok_or_else(|| ScheduleError::InvalidTimeFormat {
            field: format!("period[{}].end", period.id),
            value: period.end.clone(),
        })?;
        periods.push((period, start, end));
    }
    periods.sort_by_key(|(_, start, _)| *start);

    let mut raw = Vec::with_capacity(periods.len() * 2);
    for (index, (period, start, end)) in periods.iter().enumerate() {
        let merged_with_previous = index > 0 && periods[index - 1].2 == *start;
        if !merged_with_previous {
            raw.push(RawEvent::new(
                format!("timetable:{}:start", period.id),
                BellEventKind::ClassStart,
                *start,
                period.name.clone(),
                period.start_sound_id.clone(),
            ));
        }

        let merged_with_next = index + 1 < periods.len() && periods[index + 1].1 == *end;
        if merged_with_next {
            let next = periods[index + 1].0;
            raw.push(RawEvent::new(
                format!("timetable:{}:transition", period.id),
                BellEventKind::Transition,
                *end,
                format!("课间 · {} → {}", period.name, next.name),
                // 契约 1.3：合并事件取「上一节」的下课铃。
                period.end_sound_id.clone(),
            ));
        } else {
            raw.push(RawEvent::new(
                format!("timetable:{}:end", period.id),
                BellEventKind::ClassEnd,
                *end,
                period.name.clone(),
                period.end_sound_id.clone(),
            ));
        }
    }
    Ok(raw)
}

/// 生成间隔模式的中间事件。
///
/// 调用前必须已通过 [`validate_interval`]。`break_end` 会与下一轮 `focus_start`
/// 落在同一分钟，后续 [`sort_and_dedupe`] 按契约保留 `focus_start`。
fn build_interval_events(plan: &IntervalPlan) -> Result<Vec<RawEvent>, ScheduleError> {
    let start = parse_hhmm(&plan.start_time).ok_or_else(|| ScheduleError::InvalidTimeFormat {
        field: "interval.start_time".to_owned(),
        value: plan.start_time.clone(),
    })?;
    let end = parse_hhmm(&plan.end_time).ok_or_else(|| ScheduleError::InvalidTimeFormat {
        field: "interval.end_time".to_owned(),
        value: plan.end_time.clone(),
    })?;

    let mut raw = Vec::new();
    let mut round: u32 = 1;
    let mut current = start;
    while current <= end {
        raw.push(RawEvent::new(
            format!("interval:focus:{round}"),
            BellEventKind::FocusStart,
            current,
            format!("专注 · 第 {round} 轮"),
            plan.start_sound_id.clone(),
        ));

        let break_start = current + plan.work_min;
        if break_start > end {
            break;
        }
        raw.push(RawEvent::new(
            format!("interval:break:{round}"),
            BellEventKind::BreakStart,
            break_start,
            format!("休息 · 第 {round} 轮"),
            plan.break_sound_id.clone(),
        ));

        let break_end = break_start + plan.break_min;
        if break_end > end {
            break;
        }
        raw.push(RawEvent::new(
            format!("interval:resume:{round}"),
            BellEventKind::BreakEnd,
            break_end,
            format!("继续专注 · 第 {round} 轮"),
            plan.resume_sound_id.clone(),
        ));

        current = break_end;
        round += 1;
    }
    Ok(raw)
}

/// 事件类型优先级，数值越小越优先（契约 1.3）。
fn kind_priority(kind: BellEventKind) -> u8 {
    match kind {
        BellEventKind::ClassStart => 0,
        BellEventKind::ClassEnd => 1,
        BellEventKind::Transition => 2,
        BellEventKind::FocusStart => 3,
        BellEventKind::BreakStart => 4,
        BellEventKind::BreakEnd => 5,
    }
}

/// 按 `(时间, 事件类型优先级)` 排序，并合并同一分钟的事件：保留优先级最高者。
///
/// 排序使用稳定排序，因此同优先级时保留原始生成顺序（课表按开始时间、间隔按轮次）。
fn sort_and_dedupe(mut raw: Vec<RawEvent>) -> Vec<RawEvent> {
    raw.sort_by_key(|event| (event.at_min, kind_priority(event.kind)));

    let mut deduped: Vec<RawEvent> = Vec::with_capacity(raw.len());
    for event in raw {
        if let Some(previous) = deduped.last() {
            if previous.at_min == event.at_min {
                warn!(
                    "同一分钟出现多个铃声事件，保留优先级更高者：{at:02}:{minute:02} keep={keep} drop={drop}",
                    at = event.at_min / 60,
                    minute = event.at_min % 60,
                    keep = previous.id,
                    drop = event.id,
                );
                continue;
            }
        }
        deduped.push(event);
    }
    deduped
}

/// 补齐日期、规范时间字符串，并按设置计算 notify/overlay。
fn finalize_events(config: &AppConfig, date: NaiveDate, raw: Vec<RawEvent>) -> Vec<BellEvent> {
    sort_and_dedupe(raw)
        .into_iter()
        .map(|raw| BellEvent {
            id: raw.id,
            kind: raw.kind,
            date,
            at: format_hhmm(raw.at_min),
            label: raw.label,
            sound_id: raw.sound_id,
            notify: notification_enabled(&config.notifications, raw.kind),
            overlay: overlay_enabled(&config.overlay, raw.kind),
        })
        .collect()
}

fn format_hhmm(minutes: u32) -> String {
    format!("{:02}:{:02}", minutes / 60, minutes % 60)
}

fn notification_enabled(settings: &NotificationSettings, kind: BellEventKind) -> bool {
    settings.enabled
        && match kind {
            BellEventKind::ClassStart => settings.class_start,
            BellEventKind::ClassEnd => settings.class_end,
            BellEventKind::BreakStart => settings.break_start,
            BellEventKind::BreakEnd => settings.break_end,
            BellEventKind::FocusStart => settings.focus_start,
            BellEventKind::Transition => settings.transition,
        }
}

fn overlay_enabled(settings: &OverlaySettings, kind: BellEventKind) -> bool {
    settings.enabled
        && match kind {
            BellEventKind::ClassStart => settings.class_start,
            BellEventKind::ClassEnd => settings.class_end,
            BellEventKind::BreakStart => settings.break_start,
            BellEventKind::BreakEnd => settings.break_end,
            BellEventKind::FocusStart => settings.focus_start,
            BellEventKind::Transition => settings.transition,
        }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn date(year: i32, month: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(year, month, day).expect("valid date")
    }

    fn local_datetime(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> DateTime<Local> {
        Local
            .with_ymd_and_hms(year, month, day, hour, minute, 0)
            .single()
            .expect("valid local datetime")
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
        config.active_mode = ActiveMode::Timetable;
        config.timetable.periods = periods;
        config
    }

    fn interval_config(start: &str, end: &str, work_min: u32, break_min: u32) -> AppConfig {
        let mut config = AppConfig::default();
        config.active_mode = ActiveMode::Interval;
        config.interval.start_time = start.to_owned();
        config.interval.end_time = end.to_owned();
        config.interval.work_min = work_min;
        config.interval.break_min = break_min;
        config
    }

    fn at_and_kind(events: &[BellEvent]) -> Vec<(&str, BellEventKind)> {
        events
            .iter()
            .map(|event| (event.at.as_str(), event.kind))
            .collect()
    }

    fn event_with_at<'a>(events: &'a [BellEvent], at: &str) -> Vec<&'a BellEvent> {
        events.iter().filter(|event| event.at == at).collect()
    }

    #[test]
    fn weekday_filter_skips_weekend() {
        let config = AppConfig::default();
        // 2026-12-04 周五，2026-12-05 周六。
        assert_eq!(
            generate_day_events(&config, date(2026, 12, 4))
                .expect("weekday")
                .len(),
            8
        );
        assert!(
            generate_day_events(&config, date(2026, 12, 5))
                .expect("weekend")
                .is_empty()
        );
    }

    #[test]
    fn date_limits_include_start_and_end_days() {
        let mut config = AppConfig::default();
        config.timetable.validity.start_date = Some(date(2026, 12, 2));
        config.timetable.validity.end_date = Some(date(2026, 12, 3));

        assert!(
            generate_day_events(&config, date(2026, 12, 1))
                .expect("before")
                .is_empty()
        );
        assert_eq!(
            generate_day_events(&config, date(2026, 12, 2))
                .expect("start day")
                .len(),
            8
        );
        assert_eq!(
            generate_day_events(&config, date(2026, 12, 3))
                .expect("end day")
                .len(),
            8
        );
        assert!(
            generate_day_events(&config, date(2026, 12, 4))
                .expect("after")
                .is_empty()
        );
    }

    #[test]
    fn skip_dates_remove_events_and_tolerate_duplicates() {
        let mut config = AppConfig::default();
        config.timetable.validity.skip_dates = vec![date(2026, 12, 2), date(2026, 12, 2)];
        assert!(
            generate_day_events(&config, date(2026, 12, 2))
                .expect("skip")
                .is_empty()
        );
        assert_eq!(
            generate_day_events(&config, date(2026, 12, 3))
                .expect("not skipped")
                .len(),
            8
        );
    }

    #[test]
    fn overlapping_periods_return_error_instead_of_panicking() {
        let config = timetable_config(vec![
            period("a", "数学", "08:00", "09:00"),
            period("b", "语文", "08:30", "09:30"),
        ]);
        let error = generate_day_events(&config, date(2026, 12, 2)).expect_err("overlap");
        assert!(matches!(
            error,
            ScheduleError::OverlappingPeriods { .. }
        ));
    }

    #[test]
    fn touching_periods_merge_into_single_transition() {
        let mut first = period("a", "数学", "08:00", "08:45");
        first.end_sound_id = Some("silent".to_owned());
        let mut second = period("b", "语文", "08:45", "09:30");
        second.start_sound_id = Some("builtin:chime".to_owned());
        let config = timetable_config(vec![first, second]);

        let events = generate_day_events(&config, date(2026, 12, 2)).expect("merge");
        assert_eq!(events.len(), 3, "start + transition + end");
        assert_eq!(
            at_and_kind(&events),
            vec![
                ("08:00", BellEventKind::ClassStart),
                ("08:45", BellEventKind::Transition),
                ("09:30", BellEventKind::ClassEnd),
            ]
        );

        let transition = event_with_at(&events, "08:45");
        assert_eq!(transition.len(), 1, "同一分钟只响一次");
        let transition = transition[0];
        assert_eq!(transition.id, "timetable:a:transition");
        assert_eq!(transition.label, "课间 · 数学 → 语文");
        // 合并事件取上一节的下课铃。
        assert_eq!(transition.sound_id.as_deref(), Some("silent"));

        assert!(events.iter().all(|event| event.id != "timetable:a:end"));
        assert!(events.iter().all(|event| event.id != "timetable:b:start"));
    }

    #[test]
    fn gaps_generate_class_end_and_next_class_start() {
        let config = timetable_config(vec![
            period("a", "数学", "08:00", "08:45"),
            period("b", "语文", "09:00", "09:45"),
        ]);
        let events = generate_day_events(&config, date(2026, 12, 2)).expect("gap");
        assert_eq!(
            at_and_kind(&events),
            vec![
                ("08:00", BellEventKind::ClassStart),
                ("08:45", BellEventKind::ClassEnd),
                ("09:00", BellEventKind::ClassStart),
                ("09:45", BellEventKind::ClassEnd),
            ]
        );
        assert!(event_with_at(&events, "08:50").is_empty());
    }

    #[test]
    fn timetable_events_sort_by_time_regardless_of_input_order() {
        let config = timetable_config(vec![
            period("late", "第三节", "10:00", "10:45"),
            period("early", "第一节", "08:00", "08:45"),
            period("middle", "第二节", "09:00", "09:45"),
        ]);
        let events = generate_day_events(&config, date(2026, 12, 2)).expect("sorted");
        assert_eq!(
            at_and_kind(&events),
            vec![
                ("08:00", BellEventKind::ClassStart),
                ("08:45", BellEventKind::ClassEnd),
                ("09:00", BellEventKind::ClassStart),
                ("09:45", BellEventKind::ClassEnd),
                ("10:00", BellEventKind::ClassStart),
                ("10:45", BellEventKind::ClassEnd),
            ]
        );
    }

    #[test]
    fn interval_cycle_uses_contract_ids_and_dedupes_resume() {
        let mut config = interval_config("09:00", "12:00", 45, 10);
        config.interval.start_sound_id = Some("builtin:electronic".to_owned());
        config.interval.break_sound_id = Some("builtin:chime".to_owned());
        config.interval.resume_sound_id = Some("silent".to_owned());

        let events = generate_day_events(&config, date(2026, 12, 2)).expect("interval");
        assert_eq!(
            events
                .iter()
                .map(|event| (event.at.as_str(), event.kind, event.id.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("09:00", BellEventKind::FocusStart, "interval:focus:1"),
                ("09:45", BellEventKind::BreakStart, "interval:break:1"),
                ("09:55", BellEventKind::FocusStart, "interval:focus:2"),
                ("10:40", BellEventKind::BreakStart, "interval:break:2"),
                ("10:50", BellEventKind::FocusStart, "interval:focus:3"),
                ("11:35", BellEventKind::BreakStart, "interval:break:3"),
                ("11:45", BellEventKind::FocusStart, "interval:focus:4"),
            ]
        );
        assert_eq!(events[0].label, "专注 · 第 1 轮");
        assert_eq!(events[1].label, "休息 · 第 1 轮");
        assert_eq!(events[0].sound_id.as_deref(), Some("builtin:electronic"));
        assert_eq!(events[1].sound_id.as_deref(), Some("builtin:chime"));
        // resume 与下一轮 focus 同分钟：只保留 focus_start。
        assert!(
            events
                .iter()
                .all(|event| event.kind != BellEventKind::BreakEnd)
        );
        assert_eq!(event_with_at(&events, "09:55").len(), 1);
    }

    #[test]
    fn interval_tail_is_truncated_at_complete_events() {
        // 09:45 的休息开始仍在时段内；09:55 的休息结束/下一轮专注被截断。
        let events = generate_day_events(
            &interval_config("09:00", "09:50", 45, 10),
            date(2026, 12, 2),
        )
        .expect("truncated");
        assert_eq!(
            at_and_kind(&events),
            vec![
                ("09:00", BellEventKind::FocusStart),
                ("09:45", BellEventKind::BreakStart),
            ]
        );

        // 结束时间含等于：09:45 正好允许生成休息开始。
        let events = generate_day_events(
            &interval_config("09:00", "09:45", 45, 10),
            date(2026, 12, 2),
        )
        .expect("inclusive end");
        assert_eq!(
            at_and_kind(&events),
            vec![
                ("09:00", BellEventKind::FocusStart),
                ("09:45", BellEventKind::BreakStart),
            ]
        );

        // 连休息开始都放不下时只剩专注开始。
        let events = generate_day_events(
            &interval_config("09:00", "09:44", 45, 10),
            date(2026, 12, 2),
        )
        .expect("only focus");
        assert_eq!(
            at_and_kind(&events),
            vec![("09:00", BellEventKind::FocusStart)]
        );
    }

    #[test]
    fn interval_cycle_boundary_keeps_focus_start() {
        // 09:55 同时是 break_end 与下一轮 focus_start，最终只剩 focus_start。
        let events = generate_day_events(
            &interval_config("09:00", "09:55", 45, 10),
            date(2026, 12, 2),
        )
        .expect("boundary");
        assert_eq!(
            events
                .iter()
                .map(|event| (event.at.as_str(), event.kind))
                .collect::<Vec<_>>(),
            vec![
                ("09:00", BellEventKind::FocusStart),
                ("09:45", BellEventKind::BreakStart),
                ("09:55", BellEventKind::FocusStart),
            ]
        );
    }

    #[test]
    fn interval_event_limit_allows_exactly_one_hundred_and_rejects_more() {
        let allowed = generate_day_events(
            &interval_config("09:00", "10:39", 1, 1),
            date(2026, 12, 2),
        )
        .expect("exactly 100");
        assert_eq!(allowed.len(), 100);

        let error = generate_day_events(
            &interval_config("09:00", "10:40", 1, 1),
            date(2026, 12, 2),
        )
        .expect_err("101 events");
        assert_eq!(
            error,
            ScheduleError::EventLimitExceeded {
                count: 101,
                limit: MAX_EVENTS_PER_DAY,
            }
        );
    }

    #[test]
    fn same_minute_dedupe_uses_contract_priority() {
        let raw = vec![
            RawEvent::new(
                "break".to_owned(),
                BellEventKind::BreakEnd,
                540,
                "休息结束".to_owned(),
                None,
            ),
            RawEvent::new(
                "class-end".to_owned(),
                BellEventKind::ClassEnd,
                540,
                "下课".to_owned(),
                None,
            ),
            RawEvent::new(
                "focus".to_owned(),
                BellEventKind::FocusStart,
                540,
                "专注".to_owned(),
                None,
            ),
            RawEvent::new(
                "class-start".to_owned(),
                BellEventKind::ClassStart,
                540,
                "上课".to_owned(),
                None,
            ),
        ];
        let deduped = sort_and_dedupe(raw);
        assert_eq!(deduped.len(), 1);
        assert_eq!(deduped[0].id, "class-start");
        assert_eq!(deduped[0].kind, BellEventKind::ClassStart);
    }

    #[test]
    fn invalid_configs_return_errors_and_never_panic() {
        let mut config = timetable_config(Vec::new());
        assert_eq!(
            generate_day_events(&config, date(2026, 12, 2)),
            Err(ScheduleError::NoPeriods)
        );

        config = AppConfig::default();
        config.timetable.validity.weekdays = [false; 7];
        assert!(matches!(
            generate_day_events(&config, date(2026, 12, 2)),
            Err(ScheduleError::EmptyWeekdays { .. })
        ));

        config = timetable_config(vec![period("a", "数学", "8:00", "08:45")]);
        assert!(matches!(
            generate_day_events(&config, date(2026, 12, 2)),
            Err(ScheduleError::InvalidTimeFormat { .. })
        ));

        config = interval_config("09:00", "12:00", 0, 10);
        assert!(matches!(
            generate_day_events(&config, date(2026, 12, 2)),
            Err(ScheduleError::IntervalWorkOutOfRange { .. })
        ));
    }

    #[test]
    fn cross_midnight_is_rejected_but_late_same_day_period_works() {
        let config = timetable_config(vec![period("late", "晚自习", "23:30", "00:30")]);
        assert!(matches!(
            generate_day_events(&config, date(2026, 12, 2)),
            Err(ScheduleError::PeriodEndNotAfterStart { .. })
        ));

        let config = interval_config("23:00", "00:30", 45, 10);
        assert!(matches!(
            generate_day_events(&config, date(2026, 12, 2)),
            Err(ScheduleError::IntervalEndNotAfterStart { .. })
        ));

        let config = timetable_config(vec![period("late", "晚自习", "23:00", "23:30")]);
        let events = generate_day_events(&config, date(2026, 12, 2)).expect("same day");
        assert_eq!(
            at_and_kind(&events),
            vec![
                ("23:00", BellEventKind::ClassStart),
                ("23:30", BellEventKind::ClassEnd),
            ]
        );
        assert!(events.iter().all(|event| event.date == date(2026, 12, 2)));
    }

    #[test]
    fn notify_and_overlay_flags_follow_settings() {
        let mut config = AppConfig::default();
        config.notifications.enabled = true;
        config.notifications.class_start = true;
        config.overlay.enabled = false;

        let events = generate_day_events(&config, date(2026, 12, 2)).expect("flags");
        assert!(events[0].notify);
        assert!(!events[0].overlay);

        config.overlay.enabled = true;
        config.overlay.class_start = true;
        let events = generate_day_events(&config, date(2026, 12, 2)).expect("overlay on");
        assert!(events[0].overlay);

        // 关闭通知总开关后，即使类型开关为 true 也不再通知。
        config.notifications.enabled = false;
        let events = generate_day_events(&config, date(2026, 12, 2)).expect("notify off");
        assert!(events.iter().all(|event| !event.notify));
    }

    #[test]
    fn find_next_event_crosses_day() {
        let config = AppConfig::default();
        let next = find_next_event(&config, local_datetime(2026, 12, 2, 12, 0), 7)
            .expect("query")
            .expect("next day event");
        assert_eq!(next.date, date(2026, 12, 3));
        assert_eq!(next.at, "08:00");
        assert_eq!(next.kind, BellEventKind::ClassStart);
        assert_eq!(next.id, "timetable:period-1:start");
    }

    #[test]
    fn find_next_event_crosses_weekend_and_honours_max_days() {
        let config = AppConfig::default();
        // 2026-12-04 周五 12:00，下一事件在 2026-12-07 周一 08:00。
        let from = local_datetime(2026, 12, 4, 12, 0);
        assert!(
            find_next_event(&config, from, 2)
                .expect("short window")
                .is_none()
        );
        let next = find_next_event(&config, from, 3)
            .expect("query")
            .expect("monday event");
        assert_eq!(next.date, date(2026, 12, 7));
        assert_eq!(next.at, "08:00");
        assert_eq!(next.kind, BellEventKind::ClassStart);
    }

    #[test]
    fn find_next_event_includes_event_exactly_at_from() {
        let config = AppConfig::default();
        let next = find_next_event(&config, local_datetime(2026, 12, 2, 8, 0), 0)
            .expect("query")
            .expect("event at from");
        assert_eq!(next.at, "08:00");
        assert_eq!(next.id, "timetable:period-1:start");

        let next = find_next_event(&config, local_datetime(2026, 12, 2, 8, 1), 0)
            .expect("query")
            .expect("next event");
        assert_eq!(next.at, "08:45");
        assert_eq!(next.kind, BellEventKind::ClassEnd);
    }

    #[test]
    fn find_next_event_skips_skip_dates_and_weekends() {
        let mut config = AppConfig::default();
        config.timetable.validity.skip_dates = vec![date(2026, 12, 2)];
        let next = find_next_event(&config, local_datetime(2026, 12, 2, 7, 0), 7)
            .expect("query")
            .expect("next day");
        assert_eq!(next.date, date(2026, 12, 3));
        assert_eq!(next.at, "08:00");
    }

    #[test]
    fn find_next_event_works_for_interval_mode() {
        let config = interval_config("09:00", "12:00", 45, 10);
        let next = find_next_event(&config, local_datetime(2026, 12, 2, 9, 10), 7)
            .expect("query")
            .expect("break");
        assert_eq!(next.at, "09:45");
        assert_eq!(next.kind, BellEventKind::BreakStart);
        assert_eq!(next.id, "interval:break:1");
    }
}
