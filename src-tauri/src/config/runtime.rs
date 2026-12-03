//! `runtime.json`：暂停今天、已触发事件键与当天错过事件（S2-a2）。
//!
//! 与 `config.json` 分离，原因见契约第 3.3 / 10.1 节：
//!
//! - `paused_date` 是「暂停今天」的唯一权威来源，次日自动失效；
//! - `fired` 记录事件键 → 触发时间戳，重启后据此去重，避免时钟回拨重复响铃；
//! - `missed_today` 只保存当天错过的事件键，跨天清空；
//! - 写入节流：最多每 [`RUNTIME_FLUSH_INTERVAL`]（5 秒）或显式 `flush()`（退出 /
//!   用户暂停）时原子写一次；
//! - `fired` 只保留 [`FIRED_RETENTION_DAYS`]（3 天），加载与跨天时清理。

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use chrono::{DateTime, Duration as ChronoDuration, Local, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::model::ConfigError;
use super::store::{atomic_write, ConfigPaths};

/// `runtime.json` 的 schema 版本，v0.1 固定为 1。
pub const RUNTIME_SCHEMA_VERSION: u32 = 1;

/// 已触发事件键的保留天数。
pub const FIRED_RETENTION_DAYS: i64 = 3;

/// 运行时状态的常规写盘间隔上限（最多每 5 秒一次）。
pub const RUNTIME_FLUSH_INTERVAL: Duration = Duration::from_secs(5);

/// `runtime.json` 的内存形态（契约第 3.3 节）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RuntimeState {
    /// schema 版本，固定 1。
    pub schema_version: u32,
    /// 暂停日期；仅在等于当天时生效，次日自动清除。
    pub paused_date: Option<NaiveDate>,
    /// 事件键 → 实际触发时间（RFC3339）。事件键 = `日期|event_id|HH:mm`。
    pub fired: BTreeMap<String, DateTime<Local>>,
    /// 当天已错过的事件键；跨天清空。
    pub missed_today: Vec<String>,
}

impl Default for RuntimeState {
    fn default() -> Self {
        Self {
            schema_version: RUNTIME_SCHEMA_VERSION,
            paused_date: None,
            fired: BTreeMap::new(),
            missed_today: Vec::new(),
        }
    }
}

impl RuntimeState {
    /// 空状态。
    pub fn new() -> Self {
        Self::default()
    }

    /// 指定日期是否处于「暂停今天」。
    pub fn is_paused_on(&self, date: NaiveDate) -> bool {
        self.paused_date == Some(date)
    }

    /// 设置/清除暂停。`paused=false` 无论原暂停日期是哪天都会清除。
    pub fn set_paused(&mut self, date: NaiveDate, paused: bool) {
        if paused {
            self.paused_date = Some(date);
        } else {
            self.paused_date = None;
        }
    }

    /// 记录事件已触发。
    pub fn mark_fired(&mut self, event_key: impl Into<String>, at: DateTime<Local>) {
        self.fired.insert(event_key.into(), at);
    }

    /// 事件键是否已触发（含上次运行留下的记录）。
    pub fn is_fired(&self, event_key: &str) -> bool {
        self.fired.contains_key(event_key)
    }

    /// 记录当天错过的事件（去重）。
    pub fn mark_missed(&mut self, event_key: impl Into<String>) {
        let event_key = event_key.into();
        if !self.missed_today.contains(&event_key) {
            self.missed_today.push(event_key);
        }
    }

    /// 跨天处理：暂停只在记录当天有效；`missed_today` 只保留 `today` 的事件键。
    ///
    /// 事件键形如 `YYYY-MM-DD|event_id|HH:mm`，因此按日期前缀过滤即可。
    /// `fired` 的过期清理请调用 [`RuntimeState::prune_fired`]。
    pub fn clear_day(&mut self, today: NaiveDate) {
        if self.paused_date != Some(today) {
            self.paused_date = None;
        }
        let prefix = format!("{today}|");
        self.missed_today.retain(|event_key| event_key.starts_with(&prefix));
    }

    /// 清理超过保留期（3 天）的已触发事件键，返回删除条数。
    pub fn prune_fired(&mut self, now: DateTime<Local>) -> usize {
        self.prune_fired_older_than(now - ChronoDuration::days(FIRED_RETENTION_DAYS))
    }

    /// 清理触发时间早于 `cutoff` 的已触发事件键，返回删除条数。
    pub fn prune_fired_older_than(&mut self, cutoff: DateTime<Local>) -> usize {
        let before = self.fired.len();
        self.fired.retain(|_, fired_at| *fired_at >= cutoff);
        before - self.fired.len()
    }
}

/// `runtime.json` 的加载 / 节流写盘封装。
///
/// 典型用法（S4 / S5）：
///
/// ```ignore
/// let mut runtime = RuntimeStore::load(&paths, Local::now());
/// runtime.mark_fired(event_key, Local::now())?; // 5 秒内最多写一次
/// runtime.set_paused_today(today, true)?;        // 用户显式操作立即落盘
/// runtime.flush()?;                              // 退出前调用
/// ```
#[derive(Debug)]
pub struct RuntimeStore {
    path: PathBuf,
    state: RuntimeState,
    dirty: bool,
    last_flush: Instant,
    flush_interval: Duration,
    load_error: Option<ConfigError>,
}

impl RuntimeStore {
    /// 读取运行时状态；损坏时返回空状态并记录错误，不阻断启动。
    ///
    /// 加载时会执行 `clear_day` 与 `prune_fired`（契约 3.3）。
    pub fn load(paths: &ConfigPaths, now: DateTime<Local>) -> Self {
        Self::load_with_interval(paths, now, RUNTIME_FLUSH_INTERVAL)
    }

    /// 同 [`RuntimeStore::load`]，但可指定写盘节流间隔（测试用）。
    pub fn load_with_interval(
        paths: &ConfigPaths,
        now: DateTime<Local>,
        flush_interval: Duration,
    ) -> Self {
        let path = paths.runtime.clone();
        match read_runtime_file(&path) {
            Ok(mut state) => {
                let before = state.clone();
                state.clear_day(now.date_naive());
                state.prune_fired(now);
                let dirty = state != before;
                Self {
                    path,
                    state,
                    dirty,
                    last_flush: Instant::now(),
                    flush_interval,
                    load_error: None,
                }
            }
            Err(ConfigError::NotFound(_)) => Self {
                path,
                state: RuntimeState::new(),
                dirty: false,
                last_flush: Instant::now(),
                flush_interval,
                load_error: None,
            },
            Err(error) => Self {
                path,
                state: RuntimeState::new(),
                dirty: false,
                last_flush: Instant::now(),
                flush_interval,
                load_error: Some(error),
            },
        }
    }

    /// 当前状态（只读）。
    pub fn state(&self) -> &RuntimeState {
        &self.state
    }

    /// 状态克隆，用于 IPC 快照或调试。
    pub fn snapshot(&self) -> RuntimeState {
        self.state.clone()
    }

    /// 加载时是否发生错误（损坏的 `runtime.json` 会回退为空状态）。
    pub fn load_error(&self) -> Option<&ConfigError> {
        self.load_error.as_ref()
    }

    /// runtime 文件路径。
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 是否有未落盘的修改。
    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    /// 事件键是否已触发。
    pub fn is_fired(&self, event_key: &str) -> bool {
        self.state.is_fired(event_key)
    }

    /// 指定日期是否暂停。
    pub fn is_paused_on(&self, date: NaiveDate) -> bool {
        self.state.is_paused_on(date)
    }

    /// 直接修改状态并标记为脏；调用方需自行决定何时 [`RuntimeStore::flush`]。
    pub fn mutate<F, R>(&mut self, change: F) -> R
    where
        F: FnOnce(&mut RuntimeState) -> R,
    {
        self.dirty = true;
        change(&mut self.state)
    }

    /// 记录事件已触发；5 秒节流窗口内不会立即写盘。
    pub fn mark_fired(
        &mut self,
        event_key: impl Into<String>,
        at: DateTime<Local>,
    ) -> Result<(), ConfigError> {
        self.state.mark_fired(event_key, at);
        self.dirty = true;
        self.maybe_flush()
    }

    /// 记录当天错过的事件；5 秒节流窗口内不会立即写盘。
    pub fn mark_missed(&mut self, event_key: impl Into<String>) -> Result<(), ConfigError> {
        self.state.mark_missed(event_key);
        self.dirty = true;
        self.maybe_flush()
    }

    /// 跨天处理（暂停过期、`missed_today` 清空）。
    pub fn clear_day(&mut self, today: NaiveDate) -> Result<(), ConfigError> {
        self.state.clear_day(today);
        self.dirty = true;
        self.maybe_flush()
    }

    /// 清理过期的已触发事件键；有删除时才标记脏并尝试写盘。
    pub fn prune_fired(&mut self, now: DateTime<Local>) -> Result<(), ConfigError> {
        if self.state.prune_fired(now) > 0 {
            self.dirty = true;
            self.maybe_flush()?;
        }
        Ok(())
    }

    /// 设置/清除「暂停今天」。用户显式操作，立即落盘。
    pub fn set_paused_today(
        &mut self,
        today: NaiveDate,
        paused: bool,
    ) -> Result<(), ConfigError> {
        self.state.set_paused(today, paused);
        self.dirty = true;
        self.flush()
    }

    /// 到达节流窗口且存在脏数据时写盘；否则什么也不做。
    pub fn maybe_flush(&mut self) -> Result<(), ConfigError> {
        if self.dirty && self.last_flush.elapsed() >= self.flush_interval {
            self.flush()
        } else {
            Ok(())
        }
    }

    /// 立即原子写 `runtime.json`（退出、用户暂停等场景）。
    pub fn flush(&mut self) -> Result<(), ConfigError> {
        if !self.dirty {
            return Ok(());
        }
        self.state.schema_version = RUNTIME_SCHEMA_VERSION;
        let bytes = serde_json::to_vec_pretty(&self.state)
            .map_err(|error| ConfigError::WriteFailed(format!("序列化运行时状态失败：{error}")))?;
        atomic_write(&self.path, &bytes)?;
        self.last_flush = Instant::now();
        self.dirty = false;
        Ok(())
    }
}

/// 读取并规范化单个 `runtime.json`。
fn read_runtime_file(path: &Path) -> Result<RuntimeState, ConfigError> {
    let text = fs::read_to_string(path).map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => ConfigError::NotFound(path.display().to_string()),
        _ => ConfigError::ReadFailed(format!("读取 {} 失败：{error}", path.display())),
    })?;

    let mut value: Value = serde_json::from_str(&text).map_err(|error| {
        ConfigError::ParseFailed(format!("{}：运行时状态解析失败：{error}", path.display()))
    })?;
    let object = value.as_object_mut().ok_or_else(|| {
        ConfigError::ParseFailed(format!("{}：runtime.json 根节点必须是对象", path.display()))
    })?;

    let version = match object.get("schema_version") {
        None => RUNTIME_SCHEMA_VERSION,
        Some(raw) => {
            let number = raw.as_u64().ok_or_else(|| {
                ConfigError::ParseFailed(format!(
                    "{}：runtime schema_version 必须是非负整数",
                    path.display()
                ))
            })?;
            u32::try_from(number).map_err(|_| {
                ConfigError::ParseFailed(format!(
                    "{}：runtime schema_version {number} 超出 u32 范围",
                    path.display()
                ))
            })?
        }
    };
    if version > RUNTIME_SCHEMA_VERSION {
        return Err(ConfigError::ParseFailed(format!(
            "{}：runtime schema_version {version} 高于支持的 {RUNTIME_SCHEMA_VERSION}",
            path.display()
        )));
    }
    object.insert("schema_version".to_owned(), json!(RUNTIME_SCHEMA_VERSION));

    let mut state: RuntimeState = serde_json::from_value(value).map_err(|error| {
        ConfigError::ParseFailed(format!("{}：运行时字段类型不匹配：{error}", path.display()))
    })?;
    state.schema_version = RUNTIME_SCHEMA_VERSION;
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::store::ConfigPaths;

    fn paths(dir: &tempfile::TempDir) -> ConfigPaths {
        ConfigPaths::new(dir.path().join("data"))
    }

    fn date(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).expect("valid date")
    }

    #[test]
    fn runtime_restart_keeps_paused_and_fired() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        let now = Local::now();
        let today = now.date_naive();
        let key = format!("{today}|timetable:period-1:start|08:00");

        {
            let mut store = RuntimeStore::load(&paths, now);
            store.set_paused_today(today, true).unwrap();
            store.mark_fired(key.clone(), now).unwrap();
            store.flush().unwrap();
        }

        let reloaded = RuntimeStore::load(&paths, now);
        assert!(reloaded.load_error().is_none());
        assert!(reloaded.is_paused_on(today));
        assert!(reloaded.is_fired(&key));
    }

    #[test]
    fn setting_pause_off_clears_persisted_pause() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        let now = Local::now();
        let today = now.date_naive();

        let mut store = RuntimeStore::load(&paths, now);
        store.set_paused_today(today, true).unwrap();
        store.set_paused_today(today, false).unwrap();
        drop(store);

        let reloaded = RuntimeStore::load(&paths, now);
        assert!(!reloaded.is_paused_on(today));
        assert_eq!(reloaded.state().paused_date, None);
    }

    #[test]
    fn fired_entries_older_than_three_days_are_pruned_on_load() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        let now = Local::now();

        let old_key = format!(
            "{}|interval:focus:1|08:00",
            (now - ChronoDuration::days(4)).date_naive()
        );
        let recent_key = format!(
            "{}|interval:focus:2|09:00",
            (now - ChronoDuration::days(2)).date_naive()
        );

        let mut state = RuntimeState::new();
        state.mark_fired(old_key.clone(), now - ChronoDuration::days(4));
        state.mark_fired(recent_key.clone(), now - ChronoDuration::days(2));
        fs::create_dir_all(&paths.data_dir).unwrap();
        fs::write(&paths.runtime, serde_json::to_vec_pretty(&state).unwrap()).unwrap();

        let store = RuntimeStore::load(&paths, now);
        assert!(!store.is_fired(&old_key), "超过 3 天的 fired 应被清理");
        assert!(store.is_fired(&recent_key), "3 天内的 fired 应保留");
    }

    #[test]
    fn maybe_flush_respects_throttle_until_forced() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        let now = Local::now();

        let mut store =
            RuntimeStore::load_with_interval(&paths, now, Duration::from_secs(3600));
        store.mark_fired("k", now).unwrap();
        assert!(!paths.runtime.exists(), "节流窗口内不应写盘");
        assert!(store.is_dirty());

        store.flush().unwrap();
        assert!(paths.runtime.exists());
        assert!(!store.is_dirty());

        // 节流窗口为 0 时，下一次修改立即写盘。
        let mut immediate = RuntimeStore::load_with_interval(&paths, now, Duration::ZERO);
        immediate.mark_fired("k2", now).unwrap();
        assert!(!immediate.is_dirty());
    }

    #[test]
    fn clear_day_expires_yesterday_pause_and_missed_events() {
        let today = date(2026, 12, 2);
        let yesterday = date(2026, 12, 1);
        let today_key = format!("{today}|timetable:period-1:start|08:00");
        let yesterday_key = format!("{yesterday}|timetable:period-1:start|08:00");

        let mut state = RuntimeState::new();
        state.set_paused(yesterday, true);
        state.mark_missed(yesterday_key.clone());
        state.mark_missed(today_key.clone());

        state.clear_day(today);

        assert_eq!(state.paused_date, None, "暂停只在当天有效");
        assert_eq!(state.missed_today, vec![today_key]);
        assert!(!state.missed_today.contains(&yesterday_key));
    }

    #[test]
    fn corrupt_runtime_returns_empty_state_without_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        fs::create_dir_all(&paths.data_dir).unwrap();
        fs::write(&paths.runtime, "{ not runtime json").unwrap();

        let store = RuntimeStore::load(&paths, Local::now());

        assert_eq!(store.snapshot(), RuntimeState::new());
        assert!(store.load_error().is_some());
        assert_eq!(
            fs::read_to_string(&paths.runtime).unwrap(),
            "{ not runtime json",
            "读取不得覆盖损坏的 runtime.json"
        );
    }

    #[test]
    fn future_runtime_schema_is_treated_as_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        fs::create_dir_all(&paths.data_dir).unwrap();
        fs::write(&paths.runtime, r#"{"schema_version":2}"#).unwrap();

        let store = RuntimeStore::load(&paths, Local::now());
        assert_eq!(store.snapshot(), RuntimeState::new());
        assert!(matches!(store.load_error(), Some(ConfigError::ParseFailed(_))));
    }

    #[test]
    fn missing_runtime_file_is_not_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        let store = RuntimeStore::load(&paths, Local::now());

        assert_eq!(store.snapshot(), RuntimeState::new());
        assert!(store.load_error().is_none());
        assert!(!paths.runtime.exists(), "加载空状态不应主动创建 runtime.json");
    }

    #[test]
    fn event_key_format_is_date_pipe_id_pipe_time() {
        // 事件键格式由契约第 0.3 节固定；这里锁定 clear_day 依赖的前缀规则。
        let today = date(2026, 12, 2);
        let key = format!("{today}|timetable:period-3:start|09:50");
        assert_eq!(key, "2026-12-02|timetable:period-3:start|09:50");
        assert!(key.starts_with("2026-12-02|"));
    }
}
