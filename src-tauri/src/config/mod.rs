//! 配置模块。
//!
//! S1 只冻结数据模型与默认值（[`model`]）。文件读写、原子写、备份、迁移、导入导出由
//! S2-a2 在 `store.rs` / `runtime.rs` / `migrate.rs` / `export.rs` 中实现；时间线与业务
//! 校验由 S2-a1 在 `scheduler/timeline.rs` 与 `config/validate.rs` 中实现。
//! 对外接口与数据结构以 `docs/contracts/v0.1-contract.md` 为准。

pub mod export;
pub mod migrate;
pub mod model;
pub mod runtime;
pub mod store;
pub mod validate;

pub use model::*;

pub use export::{
    APP_VERSION, ExportBundle, export_to_path, export_to_string, import_from_path,
    import_from_string, import_into, read_import_file,
};
pub use migrate::{
    CURRENT_SCHEMA_VERSION, migrate_and_parse, migrate_value, parse_json, raw_schema_version,
};
pub use runtime::{
    FIRED_RETENTION_DAYS, RUNTIME_FLUSH_INTERVAL, RUNTIME_SCHEMA_VERSION, RuntimeState, RuntimeStore,
};
pub use store::{
    ConfigOrigin, ConfigPaths, LoadedConfig, load_config, save_config, save_validated,
};
