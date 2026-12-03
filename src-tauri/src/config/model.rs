//! v0.1 配置与运行时数据模型（S1 契约冻结）。
//!
//! 唯一权威说明见 `docs/contracts/v0.1-contract.md`。本文件只放数据结构、默认值与错误类型，
//! 不包含文件读写、迁移或业务校验逻辑（由 S2-a1 / S2-a2 实现）。
//!
//! 线上格式约定：
//! - 字段名统一 `snake_case`，与 `src/lib/types.ts` 一一对应；
//! - 日期为 `"YYYY-MM-DD"`（chrono `NaiveDate` 的 serde 表示，缺失/无值为 `null`）；
//! - 时间为 24 小时制 `"HH:mm"`；
//! - `Option<T>` 序列化为 `null`；
//! - 结构体不使用 `deny_unknown_fields`，未知字段被忽略，便于向前兼容；
//!   已知字段缺失时使用本文件中的默认值。
//!
//! 与 PROJECT_PLAN 7.8 的取舍：7.8 的 `AppConfig` 草图含 `paused_until`，但 7.7 与阶段 2
//! Gate 明确把「暂停今天」放在 `runtime.json`。为避免同一状态双写，v0.1 冻结为：
//! `AppConfig` **不含**暂停字段；`RuntimeState.paused_date` / `RuntimeSnapshot.paused_date`
//! 是暂停状态的唯一权威来源。

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

/// 当前配置 schema 版本。v0.1 固定为 1。
pub const SCHEMA_VERSION: u32 = 1;

/// 全局默认铃声 id。
pub const DEFAULT_SOUND_ID: &str = "builtin:classic";

/// 保留的静音铃声 id：只发通知/全屏，不播放音频。
pub const SILENT_SOUND_ID: &str = "silent";

/// 内置铃声 id 固定映射（5 个生成 WAV + 2 个用户提供 MP3，S2-a7 接入）。
///
/// 顺序必须与 `audio::library::BUILTIN_ASSETS` 一致；只增不改，旧 id 保持稳定。
pub const BUILTIN_SOUND_IDS: [&str; 7] = [
    "builtin:classic",
    "builtin:electronic",
    "builtin:chime",
    "builtin:wood",
    "builtin:short",
    "builtin:bell-7054",
    "builtin:festive-chime",
];

/// 生效星期：索引 0 = 周一，6 = 周日。
pub fn default_weekdays() -> [bool; 7] {
    [true, true, true, true, true, false, false]
}

// ---------------------------------------------------------------------------
// 枚举
// ---------------------------------------------------------------------------

/// 当前生效的时间模式。同一时间只启用一种。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ActiveMode {
    /// 固定课表。
    #[default]
    Timetable,
    /// 单日单时段间隔循环。
    Interval,
}

/// 铃声事件类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BellEventKind {
    /// 上课。
    ClassStart,
    /// 下课。
    ClassEnd,
    /// 休息开始（间隔模式）。
    BreakStart,
    /// 休息结束 / 继续专注（间隔模式）。
    BreakEnd,
    /// 专注开始（间隔模式）。
    FocusStart,
    /// 相邻课程首尾相接合并后的课间转换。
    Transition,
}

/// 时间线事件的运行状态，由调度器填充。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TimelineEventStatus {
    /// 尚未到点。
    #[default]
    Upcoming,
    /// 已触发（含 grace 内补偿触发）。
    Fired,
    /// 已超过 90 秒 grace，未补响。
    Missed,
}

/// 调度器当前状态，用于托盘与仪表盘。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeStatus {
    /// 正常运行。
    #[default]
    Running,
    /// 总开关关闭。
    Disabled,
    /// 暂停今天。
    PausedToday,
    /// 今天不在课表/间隔的生效范围（星期、日期期限、跳过日期）。
    InactiveDay,
    /// 首次向导尚未完成，调度暂停。
    Onboarding,
    /// 发生需要用户注意的错误，详见 `last_error`。
    Error,
}

/// 主题。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Theme {
    /// 跟随系统。
    #[default]
    System,
    /// 浅色。
    Light,
    /// 深色。
    Dark,
}

/// 全屏提醒的显示器策略。v0.1 只支持主显示器，P1 再扩展。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum OverlayDisplay {
    /// 仅主显示器。
    #[default]
    PrimaryOnly,
}

/// 自定义铃声的来源。配置文件里只保存相对文件名，绝不保存绝对路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SoundSource {
    /// 编译期嵌入的内置铃声。
    Builtin {
        /// 内置 key，如 `"classic"`；完整 id 为 `builtin:<key>`。
        key: String,
    },
    /// 导入到 `sounds/` 的自定义铃声。
    Custom {
        /// 相对 `sounds/` 的文件名，如 `"my-bell.mp3"`。
        file: String,
    },
}

impl Default for SoundSource {
    fn default() -> Self {
        Self::Builtin {
            key: "classic".to_owned(),
        }
    }
}

/// 错误作用域，用于 `app://error` 事件分类展示。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorScope {
    /// 配置读取/写入/迁移。
    Config,
    /// 调度器。
    Scheduler,
    /// 音频。
    Audio,
    /// 系统通知。
    Notification,
    /// 全屏提醒。
    Overlay,
    /// 托盘/自启/窗口等系统外壳。
    Platform,
    /// IPC 命令参数或通用内部错误。
    Command,
}

/// 命令与事件共用的结构化错误码。前端按该枚举做中文提示映射。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// 参数不合法（类型/范围）。
    InvalidArgument,
    /// 配置业务校验失败（课表重叠、时间格式、事件上限等）。
    ConfigInvalid,
    /// 配置文件不存在。
    ConfigReadFailed,
    /// 配置写入失败。
    ConfigWriteFailed,
    /// 配置 JSON 解析失败。
    ConfigParseFailed,
    /// schema 迁移失败。
    ConfigMigrateFailed,
    /// 配置文件 schema 版本高于当前程序支持版本。
    ConfigSchemaUnsupported,
    /// 配置与备份都无法恢复，进入安全模式。
    ConfigBackupCorrupt,
    /// 时间线无法生成（无有效事件等）。
    ScheduleInvalid,
    /// 铃声 id 不存在。
    SoundNotFound,
    /// 导入的铃声格式/扩展名不受支持。
    SoundImportInvalid,
    /// 导入文件超过 20MB。
    SoundTooLarge,
    /// 音频无法解码。
    SoundDecodeFailed,
    /// 铃声仍被默认设置或课程/间隔引用，拒绝删除。
    SoundInUse,
    /// 音频输出设备不可用。
    AudioDeviceError,
    /// 系统通知不可用（未安装/AUMID 未注册/被拦截）。
    NotificationUnavailable,
    /// 全屏窗口无法创建或更新。
    OverlayUnavailable,
    /// 文件/目录 I/O 失败。
    IoError,
    /// 调度器/应用状态尚未初始化。
    NotInitialized,
    /// 未归类的内部错误。
    Internal,
}

impl ErrorCode {
    /// 稳定字符串形式，与 serde 输出一致，供日志与错误映射使用。
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidArgument => "invalid_argument",
            Self::ConfigInvalid => "config_invalid",
            Self::ConfigReadFailed => "config_read_failed",
            Self::ConfigWriteFailed => "config_write_failed",
            Self::ConfigParseFailed => "config_parse_failed",
            Self::ConfigMigrateFailed => "config_migrate_failed",
            Self::ConfigSchemaUnsupported => "config_schema_unsupported",
            Self::ConfigBackupCorrupt => "config_backup_corrupt",
            Self::ScheduleInvalid => "schedule_invalid",
            Self::SoundNotFound => "sound_not_found",
            Self::SoundImportInvalid => "sound_import_invalid",
            Self::SoundTooLarge => "sound_too_large",
            Self::SoundDecodeFailed => "sound_decode_failed",
            Self::SoundInUse => "sound_in_use",
            Self::AudioDeviceError => "audio_device_error",
            Self::NotificationUnavailable => "notification_unavailable",
            Self::OverlayUnavailable => "overlay_unavailable",
            Self::IoError => "io_error",
            Self::NotInitialized => "not_initialized",
            Self::Internal => "internal",
        }
    }
}

impl std::fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

// ---------------------------------------------------------------------------
// 配置数据结构
// ---------------------------------------------------------------------------

/// 生效规则：星期 + 日期期限（含起止当天）+ 跳过日期。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ScheduleValidity {
    /// 索引 0 = 周一 … 6 = 周日；至少一天为 `true`。
    pub weekdays: [bool; 7],
    /// 生效开始日期（含）。`null` = 不限制。
    pub start_date: Option<NaiveDate>,
    /// 生效结束日期（含）。`null` = 不限制。
    pub end_date: Option<NaiveDate>,
    /// 跳过日期（节假日/请假），`"YYYY-MM-DD"` 列表，按日期去重。
    pub skip_dates: Vec<NaiveDate>,
}

impl Default for ScheduleValidity {
    fn default() -> Self {
        Self {
            weekdays: default_weekdays(),
            start_date: None,
            end_date: None,
            skip_dates: Vec::new(),
        }
    }
}

/// 固定课表中的一节课。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Period {
    /// 稳定 id，由前端用 uuid v4 生成；默认课表使用 `period-1`…`period-4`。
    pub id: String,
    /// 显示名称，如「数学」。
    pub name: String,
    /// 开始时间 `"HH:mm"`。
    pub start: String,
    /// 结束时间 `"HH:mm"`，必须晚于 `start`。
    pub end: String,
    /// 上课铃声 id；`null` = 使用全局默认铃声。
    pub start_sound_id: Option<String>,
    /// 下课铃声 id；`null` = 使用全局默认铃声。
    pub end_sound_id: Option<String>,
}

impl Default for Period {
    fn default() -> Self {
        Self {
            id: "period-1".to_owned(),
            name: "第 1 节".to_owned(),
            start: "08:00".to_owned(),
            end: "08:45".to_owned(),
            start_sound_id: None,
            end_sound_id: None,
        }
    }
}

/// 固定课表默认值：学生版 4 节课，45 分钟一节、课间 10 分钟（08:00–11:30）。
fn default_periods() -> Vec<Period> {
    [
        ("period-1", "第 1 节", "08:00", "08:45"),
        ("period-2", "第 2 节", "08:55", "09:40"),
        ("period-3", "第 3 节", "09:50", "10:35"),
        ("period-4", "第 4 节", "10:45", "11:30"),
    ]
    .into_iter()
    .map(|(id, name, start, end)| Period {
        id: id.to_owned(),
        name: name.to_owned(),
        start: start.to_owned(),
        end: end.to_owned(),
        start_sound_id: None,
        end_sound_id: None,
    })
    .collect()
}

/// 固定课表方案。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct TimetablePlan {
    /// 方案名称，如「上学日」。
    pub name: String,
    /// 生效规则。
    pub validity: ScheduleValidity,
    /// 课程列表，至少 1 节，按开始时间排序后不得重叠（首尾相接允许）。
    pub periods: Vec<Period>,
}

impl Default for TimetablePlan {
    fn default() -> Self {
        Self {
            name: "上学日".to_owned(),
            validity: ScheduleValidity::default(),
            periods: default_periods(),
        }
    }
}

/// 单日单时段的专注/休息循环。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct IntervalPlan {
    /// 生效规则。
    pub validity: ScheduleValidity,
    /// 专注时长（分钟），1–180，默认 45。
    pub work_min: u32,
    /// 休息时长（分钟），1–60，默认 10。
    pub break_min: u32,
    /// 每日时段开始 `"HH:mm"`，默认 09:00。
    pub start_time: String,
    /// 每日时段结束 `"HH:mm"`，默认 12:00；必须晚于 `start_time`。
    pub end_time: String,
    /// 每轮专注开始铃声；`null` = 默认铃声。
    pub start_sound_id: Option<String>,
    /// 休息开始铃声；`null` = 默认铃声。
    pub break_sound_id: Option<String>,
    /// 休息结束/继续专注铃声；`null` = 默认铃声。
    pub resume_sound_id: Option<String>,
}

impl Default for IntervalPlan {
    fn default() -> Self {
        Self {
            validity: ScheduleValidity::default(),
            work_min: 45,
            break_min: 10,
            start_time: "09:00".to_owned(),
            end_time: "12:00".to_owned(),
            start_sound_id: None,
            break_sound_id: None,
            resume_sound_id: None,
        }
    }
}

/// 铃声元数据。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SoundMeta {
    /// 全局唯一 id：`builtin:<key>` / `custom:<uuid>` / `silent`。
    pub id: String,
    /// 显示名称。
    pub name: String,
    /// 来源。配置里 Custom 只保存相对文件名。
    pub source: SoundSource,
    /// 音频时长（毫秒），未知时为 0。
    pub duration_ms: u64,
}

impl Default for SoundMeta {
    fn default() -> Self {
        Self {
            id: DEFAULT_SOUND_ID.to_owned(),
            name: "经典上课铃".to_owned(),
            source: SoundSource::default(),
            duration_ms: 0,
        }
    }
}

/// 全局声音设置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SoundSettings {
    /// 主音量 0–100，默认 70。
    pub master_volume: u8,
    /// 全局默认铃声 id，默认 `builtin:classic`；`silent` 表示静音。
    pub default_sound_id: String,
    /// 打铃时长（秒）3–120，默认 8。
    pub ring_duration_sec: u8,
    /// 淡出时长（毫秒）0–2000，默认 1000。
    pub fade_out_ms: u16,
    /// **仅自定义铃声**列表。内置铃声由 audio 模块静态注册，不写进配置，避免被误改。
    pub sounds: Vec<SoundMeta>,
}

impl Default for SoundSettings {
    fn default() -> Self {
        Self {
            master_volume: 70,
            default_sound_id: DEFAULT_SOUND_ID.to_owned(),
            ring_duration_sec: 8,
            fade_out_ms: 1000,
            sounds: Vec::new(),
        }
    }
}

/// 系统通知设置（按事件类型开关）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct NotificationSettings {
    /// 通知总开关，默认开启。
    pub enabled: bool,
    /// 上课事件，默认开启。
    pub class_start: bool,
    /// 下课事件，默认开启。
    pub class_end: bool,
    /// 休息开始事件，默认开启。
    pub break_start: bool,
    /// 休息结束事件，默认开启。
    pub break_end: bool,
    /// 专注开始事件，默认开启。
    pub focus_start: bool,
    /// 课间转换事件，默认开启。
    pub transition: bool,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            class_start: true,
            class_end: true,
            break_start: true,
            break_end: true,
            focus_start: true,
            transition: true,
        }
    }
}

/// 全屏休息提醒设置（按事件类型开关）。v0.1 默认全部关闭。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct OverlaySettings {
    /// 全屏提醒总开关，默认关闭。
    pub enabled: bool,
    /// 上课事件，默认关闭。
    pub class_start: bool,
    /// 下课事件，默认关闭。
    pub class_end: bool,
    /// 休息开始事件，默认关闭。
    pub break_start: bool,
    /// 休息结束事件，默认关闭。
    pub break_end: bool,
    /// 专注开始事件，默认关闭。
    pub focus_start: bool,
    /// 课间转换事件，默认关闭。
    pub transition: bool,
    /// 自动关闭秒数 0–60；0 = 只能手动关闭，默认 10。
    pub auto_close_sec: u16,
    /// 是否轮换显示健康提示，默认开启。
    pub health_hints: bool,
    /// 休息超过该分钟数时不弹全屏（只发通知），默认 60；1–1440。
    pub max_rest_overlay_min: u32,
    /// 显示器策略，v0.1 仅主显示器。
    pub display: OverlayDisplay,
}

impl Default for OverlaySettings {
    fn default() -> Self {
        Self {
            enabled: false,
            class_start: false,
            class_end: false,
            break_start: false,
            break_end: false,
            focus_start: false,
            transition: false,
            auto_close_sec: 10,
            health_hints: true,
            max_rest_overlay_min: 60,
            display: OverlayDisplay::default(),
        }
    }
}

/// 通用设置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct GeneralSettings {
    /// 开机自启，默认关闭；由 `winreg` 写入 HKCU Run。
    pub autostart: bool,
    /// 启动时最小化到托盘，默认关闭。
    pub start_minimized: bool,
    /// 关闭主窗口时隐藏到托盘，默认开启。
    pub close_to_tray: bool,
    /// 主题。
    pub theme: Theme,
    /// 界面语言，v0.1 仅 `"zh-CN"`。
    pub language: String,
}

impl Default for GeneralSettings {
    fn default() -> Self {
        Self {
            autostart: false,
            start_minimized: false,
            close_to_tray: true,
            theme: Theme::default(),
            language: "zh-CN".to_owned(),
        }
    }
}

/// 根配置，对应 `%APPDATA%\com.classbell.app\config.json`。
///
/// 注意：暂停状态不在本结构体内，见 `RuntimeSnapshot.paused_date`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    /// schema 版本，v0.1 固定为 1。
    pub schema_version: u32,
    /// 打铃总开关。
    pub enabled: bool,
    /// 当前生效模式。
    pub active_mode: ActiveMode,
    /// 首次向导是否已完成。
    pub first_run_completed: bool,
    /// 固定课表配置（两种模式下都保留）。
    pub timetable: TimetablePlan,
    /// 间隔模式配置（两种模式下都保留）。
    pub interval: IntervalPlan,
    /// 声音设置。
    pub sound: SoundSettings,
    /// 通知设置。
    pub notifications: NotificationSettings,
    /// 全屏提醒设置。
    pub overlay: OverlaySettings,
    /// 通用设置。
    pub general: GeneralSettings,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            enabled: true,
            active_mode: ActiveMode::Timetable,
            first_run_completed: false,
            timetable: TimetablePlan::default(),
            interval: IntervalPlan::default(),
            sound: SoundSettings::default(),
            notifications: NotificationSettings::default(),
            overlay: OverlaySettings::default(),
            general: GeneralSettings::default(),
        }
    }
}

// ---------------------------------------------------------------------------
// 时间线与运行时数据结构
// ---------------------------------------------------------------------------

/// 由课表/间隔计划生成的单个铃声事件。调度器只消费该结构，不关心来源模式。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BellEvent {
    /// 当天内稳定 id，如 `timetable:<period_id>:start`、`interval:focus:1`。
    /// 事件键 = `date|id|at`，用于去重与 `runtime.json` 的 fired 集合。
    pub id: String,
    /// 事件类型。
    pub kind: BellEventKind,
    /// 事件日期 `"YYYY-MM-DD"`。
    pub date: NaiveDate,
    /// 事件时间 `"HH:mm"`。
    pub at: String,
    /// 展示文案，如「第 3 节 · 数学」。
    pub label: String,
    /// 铃声 id；`null` = 使用全局默认铃声；`"silent"` = 静音。
    pub sound_id: Option<String>,
    /// 是否发系统通知（由 NotificationSettings 与事件类型计算）。
    pub notify: bool,
    /// 是否弹全屏提醒（由 OverlaySettings 与事件类型计算）。
    pub overlay: bool,
}

/// 事件键：`日期|事件ID|时间`，如 `2026-12-02|timetable:period-3:start|09:50`。
pub fn event_key(event: &BellEvent) -> String {
    format!("{}|{}|{}", event.date, event.id, event.at)
}

/// IPC `get_today_timeline` / `runtime://timeline` 的展示项。
/// 前半部分与 `BellEvent` 平铺，便于前端直接使用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimelineEvent {
    /// 平铺的事件字段。
    #[serde(flatten)]
    pub event: BellEvent,
    /// 运行时状态。
    #[serde(default)]
    pub status: TimelineEventStatus,
}

/// 下一个事件摘要，只用于显示，不触发。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NextEvent {
    /// 事件键。
    pub key: String,
    /// 事件类型。
    pub kind: BellEventKind,
    /// 展示文案。
    pub label: String,
    /// 日期 `"YYYY-MM-DD"`。
    pub date: NaiveDate,
    /// 时间 `"HH:mm"`。
    pub at: String,
    /// 距离现在的秒数；已过期时为负数。
    pub seconds_until: i64,
}

/// 托盘状态。由调度器通过 `platform::tray::update_tray_status` 推送。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct TrayStatus {
    /// 第一行状态文字，如「课间铃 · 运行中」。
    pub status_text: String,
    /// tooltip 文案。
    pub tooltip: String,
    /// 总开关。
    pub enabled: bool,
    /// 是否暂停今天。
    pub paused_today: bool,
    /// 当前模式。
    pub mode: ActiveMode,
    /// 下一铃；无未来事件时为 `null`。
    pub next_event: Option<NextEvent>,
}

/// 运行时可展示快照。`bootstrap` 的 `runtime` 字段与 `runtime://tick` 的扩展信息使用它。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeSnapshot {
    /// 快照对应日期 `"YYYY-MM-DD"`。
    pub date: NaiveDate,
    /// 调度状态。
    pub status: RuntimeStatus,
    /// 总开关。
    pub enabled: bool,
    /// 暂停日期；`null` = 未暂停。次日自动失效。
    pub paused_date: Option<NaiveDate>,
    /// 下一个事件。
    pub next_event: Option<NextEvent>,
    /// 当天完整时间线（含状态）。
    pub timeline: Vec<TimelineEvent>,
    /// 当天已错过的提醒（事件键列表）。
    pub missed_today: Vec<String>,
    /// 最近一次需要展示给用户的错误。
    pub last_error: Option<AppErrorPayload>,
}

// ---------------------------------------------------------------------------
// 跨模块 IPC payload
// ---------------------------------------------------------------------------

/// 播放参数。`preview_sound` 与调度器触发共用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct PlayOptions {
    /// 铃声 id，不能为 `silent`（静音由调用方直接跳过播放）。
    pub sound_id: String,
    /// 音量 0–100。
    pub volume: u8,
    /// 播放时长 3–120 秒。
    pub duration_sec: u8,
    /// 淡出毫秒数 0–2000。
    pub fade_out_ms: u16,
}

impl Default for PlayOptions {
    fn default() -> Self {
        Self {
            sound_id: DEFAULT_SOUND_ID.to_owned(),
            volume: 70,
            duration_sec: 8,
            fade_out_ms: 1000,
        }
    }
}

/// 系统通知 payload（Rust → Notifier）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationPayload {
    /// 事件类型。
    pub kind: BellEventKind,
    /// 事件键。
    pub event_key: String,
    /// 通知标题。
    pub title: String,
    /// 通知正文。
    pub body: String,
    /// 触发时间 `"HH:mm"`。
    pub at: String,
    /// 下一铃时间 `"HH:mm"`；没有时为 `null`。
    pub next_at: Option<String>,
    /// 下一铃文案；没有时为 `null`。
    pub next_label: Option<String>,
    /// v0.1 Windows 始终为 `true`（Toast 静音，避免与铃声叠音）。
    pub silent: bool,
}

/// 全屏提醒 payload（Rust → overlay 窗口）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverlayPayload {
    /// 事件类型。
    pub kind: BellEventKind,
    /// 事件键。
    pub event_key: String,
    /// 大号状态文字，如「下课啦 · 休息 10 分钟」。
    pub label: String,
    /// 下一铃时间 `"HH:mm"`。
    pub next_at: Option<String>,
    /// 下一铃文案。
    pub next_label: Option<String>,
    /// 内置健康提示（由调用方轮换选择）。
    pub health_hint: Option<String>,
    /// 自动关闭秒数 0–60；0 = 手动关闭。
    pub auto_close_sec: u16,
    /// 是否显示「跳过」按钮（休息时长超过阈值时为 `false`）。
    pub skippable: bool,
    /// 本次休息分钟数，未知时为 `null`。
    pub rest_minutes: Option<u32>,
}

/// `app://error` 事件 payload。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppErrorPayload {
    /// 错误码。
    pub code: ErrorCode,
    /// 可读信息（中文）。
    pub message: String,
    /// 错误作用域。
    pub scope: ErrorScope,
    /// 发生时间 `"YYYY-MM-DD HH:mm:ss"`。
    pub at: String,
    /// 关联事件键（如音频播放失败时）。
    pub event_key: Option<String>,
}

/// IPC 命令返回的结构化错误。Tauri 序列化后前端得到
/// `{ code, message, details? }`，`code` 为 `ErrorCode` 的 snake_case 字符串。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{code}: {message}")]
pub struct CommandError {
    /// 稳定错误码。
    pub code: ErrorCode,
    /// 面向用户的信息。
    pub message: String,
    /// 可选补充信息（文件名、字段名等），不要放敏感数据。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
}

impl CommandError {
    /// 创建不带 details 的错误。
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
        }
    }

    /// 追加 details。
    pub fn with_details(mut self, details: impl Into<String>) -> Self {
        self.details = Some(details.into());
        self
    }
}

/// 配置持久化层内部错误（S2-a2 实现 store 时使用），统一映射到 `ErrorCode`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
pub enum ConfigError {
    /// 配置文件不存在。
    #[error("配置文件不存在：{0}")]
    NotFound(String),
    /// 读取失败。
    #[error("配置读取失败：{0}")]
    ReadFailed(String),
    /// 写入失败。
    #[error("配置写入失败：{0}")]
    WriteFailed(String),
    /// JSON 解析失败。
    #[error("配置解析失败：{0}")]
    ParseFailed(String),
    /// schema 迁移失败。
    #[error("配置迁移失败（v{from} → v{to}）：{reason}")]
    MigrationFailed {
        /// 源版本。
        from: u32,
        /// 目标版本。
        to: u32,
        /// 失败原因。
        reason: String,
    },
    /// 文件版本高于程序支持版本。
    #[error("配置版本 v{found} 高于程序支持的 v{supported}")]
    SchemaUnsupported {
        /// 文件中的版本。
        found: u32,
        /// 程序支持的版本。
        supported: u32,
    },
    /// 业务校验失败。
    #[error("配置校验失败：{0}")]
    Invalid(String),
    /// 配置与备份都无法恢复。
    #[error("配置备份不可用：{0}")]
    BackupCorrupt(String),
}

impl ConfigError {
    /// 映射到命令错误码。
    pub const fn code(&self) -> ErrorCode {
        match self {
            Self::NotFound(_) => ErrorCode::ConfigReadFailed,
            Self::ReadFailed(_) => ErrorCode::ConfigReadFailed,
            Self::WriteFailed(_) => ErrorCode::ConfigWriteFailed,
            Self::ParseFailed(_) => ErrorCode::ConfigParseFailed,
            Self::MigrationFailed { .. } => ErrorCode::ConfigMigrateFailed,
            Self::SchemaUnsupported { .. } => ErrorCode::ConfigSchemaUnsupported,
            Self::Invalid(_) => ErrorCode::ConfigInvalid,
            Self::BackupCorrupt(_) => ErrorCode::ConfigBackupCorrupt,
        }
    }
}

impl From<ConfigError> for CommandError {
    fn from(value: ConfigError) -> Self {
        Self::new(value.code(), value.to_string())
    }
}

// ---------------------------------------------------------------------------
// 事件 payload：与 docs/contracts/v0.1-contract.md 的事件表一一对应
// ---------------------------------------------------------------------------

/// `runtime://tick` payload，每秒发送。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TickPayload {
    /// 调度状态。
    pub status: RuntimeStatus,
    /// 总开关。
    pub enabled: bool,
    /// 是否暂停今天。
    pub paused: bool,
    /// 下一铃。
    pub next_event: Option<NextEvent>,
    /// 距下一铃秒数；无下一铃时为 `null`。
    pub seconds_until: Option<i64>,
    /// 服务端日期 `"YYYY-MM-DD"`，用于前端校时。
    pub server_date: NaiveDate,
    /// 服务端时间 `"HH:mm:ss"`。
    pub server_time: String,
}

/// `runtime://timeline` payload，配置或日期变化时发送。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimelinePayload {
    /// 日期 `"YYYY-MM-DD"`。
    pub date: NaiveDate,
    /// 当前模式。
    pub mode: ActiveMode,
    /// 当天完整时间线。
    pub events: Vec<TimelineEvent>,
}

/// `config://changed` 的变更来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigChangeSource {
    /// 前端保存。
    Ui,
    /// 托盘菜单。
    Tray,
    /// 导入配置。
    Import,
    /// 导入铃声后写回配置。
    SoundImport,
    /// 删除铃声后写回配置。
    SoundDelete,
    /// schema 迁移后写回。
    Migration,
}

/// `config://changed` payload。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfigChangedPayload {
    /// 完整新配置。
    pub config: AppConfig,
    /// 变更来源。
    pub source: ConfigChangeSource,
}

/// `bell://ringing` payload。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BellRingingPayload {
    /// 被触发的事件（含完整字段）。
    pub event: BellEvent,
    /// 实际触发时刻 `"HH:mm:ss"`。
    pub fired_at: String,
}

/// overlay 关闭原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlayDismissReason {
    /// 用户点击关闭。
    User,
    /// 按 ESC。
    Escape,
    /// 自动关闭计时结束。
    Auto,
    /// 程序主动关闭（总开关关闭、暂停、退出等）。
    Programmatic,
}

/// `overlay://dismissed` payload。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverlayDismissedPayload {
    /// 关闭原因。
    pub reason: OverlayDismissReason,
    /// 对应事件键。
    pub event_key: Option<String>,
}

/// `bootstrap` 命令返回值。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BootstrapPayload {
    /// 当前配置。
    pub config: AppConfig,
    /// 运行时快照。
    pub runtime: RuntimeSnapshot,
    /// 应用版本，如 `"0.1.0"`。
    pub version: String,
    /// 数据目录绝对路径（仅用于展示/打开，不写回配置）。
    pub data_dir: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;
    use serde_json::json;

    fn date(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).expect("valid date")
    }

    #[test]
    fn default_config_matches_contract() {
        let config = AppConfig::default();
        assert_eq!(config.schema_version, 1);
        assert!(config.enabled);
        assert_eq!(config.active_mode, ActiveMode::Timetable);
        assert!(!config.first_run_completed);
        assert_eq!(
            config.timetable.validity.weekdays,
            [true, true, true, true, true, false, false]
        );
        assert_eq!(config.timetable.periods.len(), 4);
        assert_eq!(config.interval.work_min, 45);
        assert_eq!(config.interval.break_min, 10);
        assert_eq!(config.sound.master_volume, 70);
        assert_eq!(config.sound.default_sound_id, DEFAULT_SOUND_ID);
        assert_eq!(config.sound.ring_duration_sec, 8);
        assert_eq!(config.sound.fade_out_ms, 1000);
        assert!(config.sound.sounds.is_empty());
        assert!(config.notifications.enabled);
        assert!(config.notifications.class_start);
        assert!(!config.overlay.enabled);
        assert!(!config.overlay.break_start);
        assert_eq!(config.overlay.auto_close_sec, 10);
        assert_eq!(config.overlay.max_rest_overlay_min, 60);
        assert!(!config.general.autostart);
        assert!(config.general.close_to_tray);
        assert_eq!(config.general.language, "zh-CN");
    }

    #[test]
    fn default_config_roundtrip() {
        let config = AppConfig::default();
        let text = serde_json::to_string(&config).expect("serialize");
        let back: AppConfig = serde_json::from_str(&text).expect("deserialize");
        assert_eq!(config, back);
    }

    #[test]
    fn missing_fields_fall_back_to_defaults() {
        let parsed: AppConfig = serde_json::from_str("{}").expect("empty object uses defaults");
        assert_eq!(parsed, AppConfig::default());
        // 只给 schema_version 也应补齐其余字段
        let parsed: AppConfig =
            serde_json::from_str(r#"{"schema_version":1}"#).expect("partial object");
        assert_eq!(parsed, AppConfig::default());
    }

    #[test]
    fn paused_state_is_not_persisted_in_config() {
        let value = serde_json::to_value(AppConfig::default()).expect("to value");
        assert!(value.get("paused_until").is_none());
        assert!(value.get("paused_date").is_none());
    }

    #[test]
    fn enums_and_dates_use_contract_wire_format() {
        let mut config = AppConfig::default();
        config.active_mode = ActiveMode::Interval;
        config.timetable.validity.start_date = Some(date(2026, 12, 1));
        config.timetable.validity.end_date = Some(date(2026, 12, 31));
        config.timetable.validity.skip_dates = vec![date(2026, 12, 25)];

        let value = serde_json::to_value(&config).expect("to value");
        assert_eq!(value["active_mode"], json!("interval"));
        assert_eq!(value["timetable"]["validity"]["start_date"], json!("2026-12-01"));
        assert_eq!(value["timetable"]["validity"]["end_date"], json!("2026-12-31"));
        assert_eq!(
            value["timetable"]["validity"]["skip_dates"],
            json!(["2026-12-25"])
        );
        assert_eq!(value["general"]["theme"], json!("system"));
        assert_eq!(value["overlay"]["display"], json!("primary_only"));
    }

    #[test]
    fn sound_source_is_tagged_enum() {
        let builtin = SoundSource::Builtin {
            key: "classic".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&builtin).expect("builtin"),
            json!({"type": "builtin", "key": "classic"})
        );

        let custom = SoundMeta {
            id: "custom:8f6d".to_owned(),
            name: "我的铃声".to_owned(),
            source: SoundSource::Custom {
                file: "my-bell.mp3".to_owned(),
            },
            duration_ms: 12_345,
        };
        let value = serde_json::to_value(&custom).expect("custom");
        assert_eq!(
            value,
            json!({
                "id": "custom:8f6d",
                "name": "我的铃声",
                "source": {"type": "custom", "file": "my-bell.mp3"},
                "duration_ms": 12345
            })
        );
        let back: SoundMeta = serde_json::from_value(value).expect("roundtrip");
        assert_eq!(custom, back);
    }

    #[test]
    fn bell_event_and_timeline_event_roundtrip() {
        let event = BellEvent {
            id: "timetable:period-3:start".to_owned(),
            kind: BellEventKind::ClassStart,
            date: date(2026, 12, 2),
            at: "09:50".to_owned(),
            label: "第 3 节 · 数学".to_owned(),
            sound_id: None,
            notify: true,
            overlay: false,
        };
        assert_eq!(
            event_key(&event),
            "2026-12-02|timetable:period-3:start|09:50"
        );

        let timeline = TimelineEvent {
            event,
            status: TimelineEventStatus::Fired,
        };
        let value = serde_json::to_value(&timeline).expect("timeline");
        // TimelineEvent 平铺 BellEvent 字段，方便前端直接消费
        assert_eq!(value["kind"], json!("class_start"));
        assert_eq!(value["date"], json!("2026-12-02"));
        assert_eq!(value["status"], json!("fired"));
        let back: TimelineEvent = serde_json::from_value(value).expect("roundtrip");
        assert_eq!(timeline, back);
    }

    #[test]
    fn event_kinds_serialize_snake_case() {
        let pairs = [
            (BellEventKind::ClassStart, "class_start"),
            (BellEventKind::ClassEnd, "class_end"),
            (BellEventKind::BreakStart, "break_start"),
            (BellEventKind::BreakEnd, "break_end"),
            (BellEventKind::FocusStart, "focus_start"),
            (BellEventKind::Transition, "transition"),
        ];
        for (kind, text) in pairs {
            assert_eq!(serde_json::to_value(kind).expect("kind"), json!(text));
        }
    }

    #[test]
    fn command_error_serializes_code_and_optional_details() {
        let err = CommandError::new(ErrorCode::SoundInUse, "铃声正在使用中")
            .with_details("my-bell.mp3");
        let value = serde_json::to_value(&err).expect("error");
        assert_eq!(value["code"], json!("sound_in_use"));
        assert_eq!(value["message"], json!("铃声正在使用中"));
        assert_eq!(value["details"], json!("my-bell.mp3"));

        let bare = CommandError::new(ErrorCode::InvalidArgument, "参数错误");
        let value = serde_json::to_value(&bare).expect("bare error");
        assert!(value.get("details").is_none());
    }

    #[test]
    fn config_error_maps_to_stable_codes() {
        let cases = [
            (
                ConfigError::NotFound("a".into()),
                ErrorCode::ConfigReadFailed,
            ),
            (
                ConfigError::WriteFailed("a".into()),
                ErrorCode::ConfigWriteFailed,
            ),
            (
                ConfigError::ParseFailed("a".into()),
                ErrorCode::ConfigParseFailed,
            ),
            (
                ConfigError::MigrationFailed {
                    from: 0,
                    to: 1,
                    reason: "a".into(),
                },
                ErrorCode::ConfigMigrateFailed,
            ),
            (
                ConfigError::SchemaUnsupported {
                    found: 2,
                    supported: 1,
                },
                ErrorCode::ConfigSchemaUnsupported,
            ),
            (
                ConfigError::Invalid("a".into()),
                ErrorCode::ConfigInvalid,
            ),
            (
                ConfigError::BackupCorrupt("a".into()),
                ErrorCode::ConfigBackupCorrupt,
            ),
        ];
        for (error, expected) in cases {
            assert_eq!(error.code(), expected);
            let command: CommandError = error.into();
            assert_eq!(command.code, expected);
        }
    }

    #[test]
    fn runtime_snapshot_serializes_for_ipc() {
        let snapshot = RuntimeSnapshot {
            date: date(2026, 12, 2),
            status: RuntimeStatus::PausedToday,
            enabled: true,
            paused_date: Some(date(2026, 12, 2)),
            next_event: None,
            timeline: Vec::new(),
            missed_today: vec!["2026-12-02|timetable:period-1:start|08:00".to_owned()],
            last_error: None,
        };
        let value = serde_json::to_value(&snapshot).expect("snapshot");
        assert_eq!(value["date"], json!("2026-12-02"));
        assert_eq!(value["status"], json!("paused_today"));
        assert_eq!(value["paused_date"], json!("2026-12-02"));
        assert_eq!(value["next_event"], json!(null));

        let back: RuntimeSnapshot = serde_json::from_value(value).expect("roundtrip");
        assert_eq!(snapshot, back);
    }

    #[test]
    fn bootstrap_payload_roundtrip() {
        let payload = BootstrapPayload {
            config: AppConfig::default(),
            runtime: RuntimeSnapshot {
                date: date(2026, 12, 2),
                status: RuntimeStatus::Running,
                enabled: true,
                paused_date: None,
                next_event: Some(NextEvent {
                    key: "2026-12-02|timetable:period-1:start|08:00".to_owned(),
                    kind: BellEventKind::ClassStart,
                    label: "第 1 节".to_owned(),
                    date: date(2026, 12, 2),
                    at: "08:00".to_owned(),
                    seconds_until: 60,
                }),
                timeline: Vec::new(),
                missed_today: Vec::new(),
                last_error: None,
            },
            version: "0.1.0".to_owned(),
            data_dir: "C:\\Users\\test\\AppData\\Roaming\\com.classbell.app".to_owned(),
        };
        let text = serde_json::to_string(&payload).expect("serialize");
        let back: BootstrapPayload = serde_json::from_str(&text).expect("deserialize");
        assert_eq!(payload, back);
    }

    #[test]
    fn sound_ids_are_documented_and_stable() {
        assert_eq!(DEFAULT_SOUND_ID, "builtin:classic");
        assert_eq!(SILENT_SOUND_ID, "silent");
        assert_eq!(
            BUILTIN_SOUND_IDS,
            [
                "builtin:classic",
                "builtin:electronic",
                "builtin:chime",
                "builtin:wood",
                "builtin:short",
                "builtin:bell-7054",
                "builtin:festive-chime"
            ]
        );
    }
}
