//! 配置业务校验（S2-a1）。
//!
//! 只做纯计算：不读文件、不依赖 Tauri、不获取系统时间。校验范围与
//! `docs/contracts/v0.1-contract.md` 6.1 / 1.2–1.5 保持一致：
//!
//! - 生效星期至少一天；日期期限 `start_date <= end_date`；
//! - 固定课表至少 1 节、最多 64 节；课程 id 唯一；`end > start`；排序后不重叠
//!   （首尾相接允许）；
//! - 间隔模式专注 1–180 分钟、休息 1–60 分钟；`end_time > start_time`（v0.1 不支持跨午夜）；
//! - 单日间隔事件上限 100。
//!
//! 跳过日期允许重复、允许不排序；生效判定按集合包含处理，重复不会产生额外事件。

use std::collections::HashSet;

use chrono::NaiveDate;

use crate::config::model::{
    AppConfig, CommandError, ErrorCode, IntervalPlan, ScheduleValidity, TimetablePlan,
};

/// 固定课表最多课程数（契约 1.3）。
pub const MAX_PERIODS: usize = 64;

/// 间隔模式单日事件上限（契约 1.5 / PROJECT_PLAN 5.3）。
pub const MAX_EVENTS_PER_DAY: usize = 100;

/// 时间线/校验模块的结构化错误。
///
/// 所有变体都映射到 `ErrorCode::ConfigInvalid`：它们描述的都是一份不可保存的配置。
/// 调用方可用 [`ScheduleError::code`] 取稳定错误码，用 `Display` 取中文可读信息。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ScheduleError {
    /// 生效星期全部为 `false`。
    #[error("生效星期至少需要选择一天（{scope}）")]
    EmptyWeekdays { scope: &'static str },

    /// 日期期限开始晚于结束。
    #[error("日期期限不合法（{scope}）：开始日期 {start} 晚于结束日期 {end}")]
    InvalidDateRange {
        scope: &'static str,
        start: NaiveDate,
        end: NaiveDate,
    },

    /// 固定课表没有任何课程。
    #[error("固定课表至少需要一节课")]
    NoPeriods,

    /// 课程数量超过契约上限。
    #[error("课程数量 {count} 超过上限 {max}")]
    TooManyPeriods { count: usize, max: usize },

    /// 方案内课程 id 重复。
    #[error("课程 id 重复：{id}")]
    DuplicatePeriodId { id: String },

    /// 课程的名称或 id 为空。
    #[error("课程字段 {field} 不能为空（课程 id：\"{period_id}\"）")]
    EmptyPeriodField {
        period_id: String,
        field: &'static str,
    },

    /// 时间不是严格的 24 小时制 `"HH:mm"`。
    #[error("时间格式不合法（{field} = \"{value}\"）：应为 24 小时制 \"HH:mm\"")]
    InvalidTimeFormat { field: String, value: String },

    /// 课程结束时间不晚于开始时间（含相等与跨午夜）。
    #[error("课程 {period_id} 的结束时间 {end} 必须晚于开始时间 {start}；v0.1 不支持跨午夜")]
    PeriodEndNotAfterStart {
        period_id: String,
        start: String,
        end: String,
    },

    /// 排序后两节课时间重叠。
    #[error("课程时间重叠：{first} 与 {second}（首尾相接允许）")]
    OverlappingPeriods { first: String, second: String },

    /// 专注时长超出范围。
    #[error("专注时长 {value} 分钟超出范围（{min}–{max}）")]
    IntervalWorkOutOfRange { value: u32, min: u32, max: u32 },

    /// 休息时长超出范围。
    #[error("休息时长 {value} 分钟超出范围（{min}–{max}）")]
    IntervalBreakOutOfRange { value: u32, min: u32, max: u32 },

    /// 间隔时段结束时间不晚于开始时间（含相等与跨午夜）。
    #[error("间隔时段结束时间 {end} 必须晚于开始时间 {start}；v0.1 不支持跨午夜")]
    IntervalEndNotAfterStart { start: String, end: String },

    /// 间隔模式单日事件数超过上限。
    #[error("单日事件数 {count} 超过上限 {limit}，请缩短时段或增大专注/休息时长")]
    EventLimitExceeded { count: usize, limit: usize },
}

impl ScheduleError {
    /// 稳定错误码。配置业务校验统一为 `config_invalid`。
    pub const fn code(&self) -> ErrorCode {
        ErrorCode::ConfigInvalid
    }
}

impl From<ScheduleError> for CommandError {
    fn from(value: ScheduleError) -> Self {
        CommandError::new(value.code(), value.to_string())
    }
}

/// 校验整份配置。两种模式都保留，因此课表与间隔计划都会被校验，
/// 保证用户切换 `active_mode` 时不会切到一份非法计划。
pub fn validate_config(config: &AppConfig) -> Result<(), ScheduleError> {
    validate_timetable(&config.timetable)?;
    validate_interval(&config.interval)?;
    Ok(())
}

/// 校验生效规则：星期至少一天；开始日期不得晚于结束日期。
///
/// `skip_dates` 允许重复与乱序：生效判定按集合包含，重复不会产生额外事件。
pub fn validate_validity(
    validity: &ScheduleValidity,
    scope: &'static str,
) -> Result<(), ScheduleError> {
    if !validity.weekdays.iter().any(|enabled| *enabled) {
        return Err(ScheduleError::EmptyWeekdays { scope });
    }
    if let (Some(start), Some(end)) = (validity.start_date, validity.end_date) {
        if start > end {
            return Err(ScheduleError::InvalidDateRange { scope, start, end });
        }
    }
    Ok(())
}

/// 校验固定课表：非空、数量上限、id 唯一、名称非空、时间格式、end > start、不重叠。
pub fn validate_timetable(plan: &TimetablePlan) -> Result<(), ScheduleError> {
    validate_validity(&plan.validity, "固定课表")?;

    if plan.periods.is_empty() {
        return Err(ScheduleError::NoPeriods);
    }
    if plan.periods.len() > MAX_PERIODS {
        return Err(ScheduleError::TooManyPeriods {
            count: plan.periods.len(),
            max: MAX_PERIODS,
        });
    }

    let mut seen_ids = HashSet::with_capacity(plan.periods.len());
    for period in &plan.periods {
        if period.id.trim().is_empty() {
            return Err(ScheduleError::EmptyPeriodField {
                period_id: period.id.clone(),
                field: "id",
            });
        }
        if period.name.trim().is_empty() {
            return Err(ScheduleError::EmptyPeriodField {
                period_id: period.id.clone(),
                field: "name",
            });
        }
        if !seen_ids.insert(period.id.as_str()) {
            return Err(ScheduleError::DuplicatePeriodId {
                id: period.id.clone(),
            });
        }
    }

    // 先解析全部时间，按开始时间排序后再检查相邻课程是否重叠。
    let mut spans = Vec::with_capacity(plan.periods.len());
    for period in &plan.periods {
        let start = parse_hhmm(&period.start).ok_or_else(|| ScheduleError::InvalidTimeFormat {
            field: format!("period[{}].start", period.id),
            value: period.start.clone(),
        })?;
        let end = parse_hhmm(&period.end).ok_or_else(|| ScheduleError::InvalidTimeFormat {
            field: format!("period[{}].end", period.id),
            value: period.end.clone(),
        })?;
        if end <= start {
            return Err(ScheduleError::PeriodEndNotAfterStart {
                period_id: period.id.clone(),
                start: period.start.clone(),
                end: period.end.clone(),
            });
        }
        spans.push((start, end, period.id.as_str()));
    }
    spans.sort_by_key(|(start, _, _)| *start);
    for pair in spans.windows(2) {
        let (_, previous_end, previous_id) = pair[0];
        let (next_start, _, next_id) = pair[1];
        // 首尾相接（previous_end == next_start）允许并会在时间线里合并。
        if previous_end > next_start {
            return Err(ScheduleError::OverlappingPeriods {
                first: previous_id.to_owned(),
                second: next_id.to_owned(),
            });
        }
    }
    Ok(())
}

/// 校验间隔计划：参数范围、时段 `end > start`、单日事件上限。
pub fn validate_interval(plan: &IntervalPlan) -> Result<(), ScheduleError> {
    validate_validity(&plan.validity, "间隔模式")?;

    if !(1..=180).contains(&plan.work_min) {
        return Err(ScheduleError::IntervalWorkOutOfRange {
            value: plan.work_min,
            min: 1,
            max: 180,
        });
    }
    if !(1..=60).contains(&plan.break_min) {
        return Err(ScheduleError::IntervalBreakOutOfRange {
            value: plan.break_min,
            min: 1,
            max: 60,
        });
    }

    let start = parse_hhmm(&plan.start_time).ok_or_else(|| ScheduleError::InvalidTimeFormat {
        field: "interval.start_time".to_owned(),
        value: plan.start_time.clone(),
    })?;
    let end = parse_hhmm(&plan.end_time).ok_or_else(|| ScheduleError::InvalidTimeFormat {
        field: "interval.end_time".to_owned(),
        value: plan.end_time.clone(),
    })?;
    if end <= start {
        return Err(ScheduleError::IntervalEndNotAfterStart {
            start: plan.start_time.clone(),
            end: plan.end_time.clone(),
        });
    }

    let count = interval_event_count(start, end, plan.work_min, plan.break_min);
    if count > MAX_EVENTS_PER_DAY {
        return Err(ScheduleError::EventLimitExceeded {
            count,
            limit: MAX_EVENTS_PER_DAY,
        });
    }
    Ok(())
}

/// 解析严格的 24 小时制 `"HH:mm"`，返回当天分钟数。
///
/// 只接受 5 个字符：两位小时、冒号、两位分钟；小时 00–23，分钟 00–59。
pub(crate) fn parse_hhmm(value: &str) -> Option<u32> {
    let bytes = value.as_bytes();
    if bytes.len() != 5 || bytes[2] != b':' {
        return None;
    }
    let hour = parse_two_digits(&bytes[0..2])?;
    let minute = parse_two_digits(&bytes[3..5])?;
    if hour > 23 || minute > 59 {
        return None;
    }
    Some(u32::from(hour) * 60 + u32::from(minute))
}

fn parse_two_digits(bytes: &[u8]) -> Option<u8> {
    if !bytes[0].is_ascii_digit() || !bytes[1].is_ascii_digit() {
        return None;
    }
    Some((bytes[0] - b'0') * 10 + (bytes[1] - b'0'))
}

/// 间隔模式去重后的事件数：每轮一个 `focus_start`，加上落在时段内的 `break_start`。
///
/// `break_end` 与下一轮 `focus_start` 同分钟，按契约 1.5 规则 4 只保留 `focus_start`，
/// 因此不计入最终事件数。
fn interval_event_count(start: u32, end: u32, work_min: u32, break_min: u32) -> usize {
    let span = end - start;
    let cycle = work_min + break_min;
    let focus_starts = span / cycle + 1;
    let break_starts = if span < work_min {
        0
    } else {
        (span - work_min) / cycle + 1
    };
    (focus_starts + break_starts) as usize
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::model::{ActiveMode, Period};
    use chrono::NaiveDate;

    fn date(year: i32, month: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(year, month, day).expect("valid date")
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

    #[test]
    fn default_config_is_valid() {
        assert!(validate_config(&AppConfig::default()).is_ok());
    }

    #[test]
    fn weekdays_must_have_at_least_one_day() {
        let mut config = AppConfig::default();
        config.timetable.validity.weekdays = [false; 7];
        assert_eq!(
            validate_config(&config),
            Err(ScheduleError::EmptyWeekdays {
                scope: "固定课表"
            })
        );

        let mut config = AppConfig::default();
        config.interval.validity.weekdays = [false; 7];
        assert_eq!(
            validate_config(&config),
            Err(ScheduleError::EmptyWeekdays {
                scope: "间隔模式"
            })
        );
    }

    #[test]
    fn date_range_must_not_reverse() {
        let mut config = AppConfig::default();
        config.timetable.validity.start_date = Some(date(2026, 12, 3));
        config.timetable.validity.end_date = Some(date(2026, 12, 2));
        assert_eq!(
            validate_config(&config),
            Err(ScheduleError::InvalidDateRange {
                scope: "固定课表",
                start: date(2026, 12, 3),
                end: date(2026, 12, 2),
            })
        );
    }

    #[test]
    fn timetable_must_not_be_empty() {
        let mut config = AppConfig::default();
        config.timetable.periods.clear();
        assert_eq!(validate_config(&config), Err(ScheduleError::NoPeriods));
    }

    #[test]
    fn timetable_enforces_period_limit_and_unique_ids() {
        let mut config = AppConfig::default();
        config.timetable.periods = (0..=MAX_PERIODS)
            .map(|index| {
                period(
                    &format!("p{index}"),
                    "课程",
                    "08:00",
                    "08:01",
                )
            })
            .collect();
        assert_eq!(
            validate_config(&config),
            Err(ScheduleError::TooManyPeriods {
                count: MAX_PERIODS + 1,
                max: MAX_PERIODS,
            })
        );

        let mut config = AppConfig::default();
        config.timetable.periods = vec![
            period("same", "第一节", "08:00", "08:45"),
            period("same", "第二节", "08:55", "09:40"),
        ];
        assert_eq!(
            validate_config(&config),
            Err(ScheduleError::DuplicatePeriodId {
                id: "same".to_owned()
            })
        );
    }

    #[test]
    fn period_fields_must_not_be_empty() {
        let mut config = AppConfig::default();
        config.timetable.periods = vec![period("p1", "   ", "08:00", "08:45")];
        assert_eq!(
            validate_config(&config),
            Err(ScheduleError::EmptyPeriodField {
                period_id: "p1".to_owned(),
                field: "name",
            })
        );

        let mut config = AppConfig::default();
        config.timetable.periods = vec![period("", "数学", "08:00", "08:45")];
        assert_eq!(
            validate_config(&config),
            Err(ScheduleError::EmptyPeriodField {
                period_id: String::new(),
                field: "id",
            })
        );
    }

    #[test]
    fn time_format_is_strict_hh_mm() {
        for bad in ["8:00", "08:0", "24:00", "08:60", "aa:bb", "08-00", ""] {
            let mut config = AppConfig::default();
            config.timetable.periods = vec![period("p1", "数学", bad, "09:00")];
            assert!(
                matches!(
                    validate_config(&config),
                    Err(ScheduleError::InvalidTimeFormat { .. })
                ),
                "expected invalid time for {bad:?}"
            );
        }

        let mut config = AppConfig::default();
        config.interval.start_time = "9:00".to_owned();
        assert!(matches!(
            validate_config(&config),
            Err(ScheduleError::InvalidTimeFormat { .. })
        ));
    }

    #[test]
    fn period_end_must_be_after_start_and_cannot_cross_midnight() {
        for (start, end) in [("08:00", "08:00"), ("23:30", "00:30"), ("09:00", "08:00")] {
            let mut config = AppConfig::default();
            config.timetable.periods = vec![period("p1", "数学", start, end)];
            assert_eq!(
                validate_config(&config),
                Err(ScheduleError::PeriodEndNotAfterStart {
                    period_id: "p1".to_owned(),
                    start: start.to_owned(),
                    end: end.to_owned(),
                })
            );
        }
    }

    #[test]
    fn overlapping_periods_are_rejected_but_touching_is_allowed() {
        let mut config = AppConfig::default();
        config.timetable.periods = vec![
            period("a", "数学", "08:00", "09:00"),
            period("b", "语文", "08:30", "09:30"),
        ];
        assert!(matches!(
            validate_config(&config),
            Err(ScheduleError::OverlappingPeriods { .. })
        ));

        // 首尾相接允许。
        config.timetable.periods = vec![
            period("a", "数学", "08:00", "08:45"),
            period("b", "语文", "08:45", "09:30"),
        ];
        assert!(validate_config(&config).is_ok());
    }

    #[test]
    fn overlapping_detection_ignores_input_order() {
        let mut config = AppConfig::default();
        config.timetable.periods = vec![
            period("late", "后一节课", "09:00", "10:00"),
            period("early", "前一节课", "08:30", "09:30"),
        ];
        assert_eq!(
            validate_config(&config),
            Err(ScheduleError::OverlappingPeriods {
                first: "early".to_owned(),
                second: "late".to_owned(),
            })
        );
    }

    #[test]
    fn interval_parameter_ranges_are_enforced() {
        let cases = [
            (0, 10, ScheduleError::IntervalWorkOutOfRange { value: 0, min: 1, max: 180 }),
            (181, 10, ScheduleError::IntervalWorkOutOfRange { value: 181, min: 1, max: 180 }),
            (45, 0, ScheduleError::IntervalBreakOutOfRange { value: 0, min: 1, max: 60 }),
            (45, 61, ScheduleError::IntervalBreakOutOfRange { value: 61, min: 1, max: 60 }),
        ];
        for (work, rest, expected) in cases {
            let mut config = AppConfig::default();
            config.interval.work_min = work;
            config.interval.break_min = rest;
            assert_eq!(validate_config(&config), Err(expected));
        }
    }

    #[test]
    fn interval_end_must_be_after_start_and_cannot_cross_midnight() {
        for (start, end) in [("09:00", "09:00"), ("23:00", "00:30"), ("12:00", "09:00")] {
            let mut config = AppConfig::default();
            config.interval.start_time = start.to_owned();
            config.interval.end_time = end.to_owned();
            assert_eq!(
                validate_config(&config),
                Err(ScheduleError::IntervalEndNotAfterStart {
                    start: start.to_owned(),
                    end: end.to_owned(),
                })
            );
        }
    }

    #[test]
    fn interval_event_limit_allows_exactly_one_hundred() {
        // 09:00–10:39，专注 1 + 休息 1：50 个专注开始 + 50 个休息开始 = 100。
        let mut config = AppConfig::default();
        config.active_mode = ActiveMode::Interval;
        config.interval.work_min = 1;
        config.interval.break_min = 1;
        config.interval.start_time = "09:00".to_owned();
        config.interval.end_time = "10:39".to_owned();
        assert!(validate_config(&config).is_ok());

        // 再多一分钟就变成 101。
        config.interval.end_time = "10:40".to_owned();
        assert_eq!(
            validate_config(&config),
            Err(ScheduleError::EventLimitExceeded {
                count: 101,
                limit: MAX_EVENTS_PER_DAY,
            })
        );
    }

    #[test]
    fn errors_map_to_config_invalid_commands() {
        let error = ScheduleError::NoPeriods;
        assert_eq!(error.code(), ErrorCode::ConfigInvalid);
        let command: CommandError = error.into();
        assert_eq!(command.code, ErrorCode::ConfigInvalid);
        assert!(command.message.contains("至少需要一节课"));
    }
}
