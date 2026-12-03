//! 调度模块。
//!
//! - S2-a1：`timeline`（纯函数时间线）；
//! - S4：`state`（纯状态机）与 `engine`（1 秒 tick、副作用、事件）。
//!
//! 对外函数签名以 `docs/contracts/v0.1-contract.md` 第 6 节为准。

pub mod engine;
pub mod state;
pub mod timeline;

pub use engine::{NoopNotifier, SchedulerEngine};
pub use state::{
    Clock, GRACE_SECONDS, SchedulerState, SystemClock, TICK_GAP_SECONDS, WALL_MONO_DRIFT_SECONDS,
};
pub use timeline::{
    DEFAULT_NEXT_EVENT_MAX_DAYS, ScheduleError, find_next_event, generate_day_events,
};
