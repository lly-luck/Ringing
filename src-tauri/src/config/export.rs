//! 配置导入导出（S2-a2）。
//!
//! 格式见契约第 7.3 节：单个 JSON，包含 `schema_version`、`app_version`、
//! `exported_at` 与配置主体 `config`。
//!
//! **首版不打包自定义音频**：导出文件只含配置；`sounds/` 下的自定义音频需要用户
//! 自行复制数据目录。界面/调用方应明确提示这一点。
//!
//! 导入流程：解析外层 → 检查 `schema_version` → 迁移配置主体 → 调用方业务校验 →
//! 自动备份当前配置 → 原子写入。任一步失败都不会改动磁盘上的现有配置。

use std::fs;
use std::path::Path;

use chrono::{DateTime, Local};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::migrate::{self, CURRENT_SCHEMA_VERSION};
use super::model::{AppConfig, ConfigError};
use super::store::{self, ConfigPaths};

/// 当前应用版本，写入导出文件供展示/日志使用。
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 导出文件的根对象（契约 7.3）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportBundle {
    /// 配置 schema 版本。
    pub schema_version: u32,
    /// 导出时的应用版本，例如 `"0.1.0"`。
    pub app_version: String,
    /// 导出时间（RFC3339）。
    pub exported_at: String,
    /// 配置主体。
    pub config: AppConfig,
}

/// 把配置序列化为导出 JSON 字符串（不写盘）。
pub fn export_to_string(
    config: &AppConfig,
    app_version: &str,
    exported_at: DateTime<Local>,
) -> Result<String, ConfigError> {
    let bundle = ExportBundle {
        schema_version: CURRENT_SCHEMA_VERSION,
        app_version: app_version.to_owned(),
        exported_at: exported_at.to_rfc3339(),
        config: config.clone(),
    };
    serde_json::to_string_pretty(&bundle)
        .map_err(|error| ConfigError::WriteFailed(format!("序列化导出配置失败：{error}")))
}

/// 把配置导出到指定路径（原子写）。
///
/// 路径由调用方从文件对话框取得；模块本身不依赖 Tauri。返回实际写入的
/// [`ExportBundle`] 便于调用方记录日志。
pub fn export_to_path(
    path: &Path,
    config: &AppConfig,
    app_version: &str,
    exported_at: DateTime<Local>,
) -> Result<ExportBundle, ConfigError> {
    let bundle = ExportBundle {
        schema_version: CURRENT_SCHEMA_VERSION,
        app_version: app_version.to_owned(),
        exported_at: exported_at.to_rfc3339(),
        config: config.clone(),
    };
    let bytes = serde_json::to_vec_pretty(&bundle)
        .map_err(|error| ConfigError::WriteFailed(format!("序列化导出配置失败：{error}")))?;
    store::atomic_write(path, &bytes)?;
    Ok(bundle)
}

/// 解析导入 JSON 文本并返回迁移后的配置（不写盘、不校验）。
///
/// 业务校验由调用方执行（见 [`import_into`]）；`app_version` / `exported_at`
/// 只用于展示/日志，不写回配置。
pub fn import_from_string(text: &str) -> Result<AppConfig, ConfigError> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| ConfigError::ParseFailed(format!("导入文件不是合法 JSON：{error}")))?;
    parse_bundle(value)
}

/// 从文件读取并解析导入配置（不写盘、不校验）。
pub fn read_import_file(path: &Path) -> Result<AppConfig, ConfigError> {
    let text = fs::read_to_string(path).map_err(|error| {
        ConfigError::ReadFailed(format!("读取导入文件 {} 失败：{error}", path.display()))
    })?;
    import_from_string(&text)
}

/// 导入配置并落盘：解析/迁移 → 业务校验 → 备份当前配置 → 原子写。
///
/// `validate` 由调用方注入（store/export 不依赖 `validate` 模块）。校验失败返回
/// 结构化错误，现有 `config.json` 与备份均不变。
pub fn import_into<F>(
    paths: &ConfigPaths,
    text: &str,
    validate: F,
) -> Result<AppConfig, ConfigError>
where
    F: FnOnce(&AppConfig) -> Result<(), ConfigError>,
{
    let config = import_from_string(text)?;
    validate(&config)?;
    store::save_validated(paths, &config)?;
    Ok(config)
}

/// 从文件导入配置并落盘。语义同 [`import_into`]。
pub fn import_from_path<F>(
    paths: &ConfigPaths,
    path: &Path,
    validate: F,
) -> Result<AppConfig, ConfigError>
where
    F: FnOnce(&AppConfig) -> Result<(), ConfigError>,
{
    let config = read_import_file(path)?;
    validate(&config)?;
    store::save_validated(paths, &config)?;
    Ok(config)
}

/// 校验外层版本并迁移配置主体。
fn parse_bundle(value: Value) -> Result<AppConfig, ConfigError> {
    let object = value
        .as_object()
        .ok_or_else(|| ConfigError::ParseFailed("导入文件根节点必须是 JSON 对象".to_owned()))?;

    // 外层版本缺失时按 v0 处理，交给迁移链；显式高版本直接拒绝。
    let outer_version = match object.get("schema_version") {
        None => 0,
        Some(raw) => {
            let number = raw.as_u64().ok_or_else(|| {
                ConfigError::ParseFailed(format!(
                    "导入文件 schema_version 必须是非负整数，实际为 {raw}"
                ))
            })?;
            u32::try_from(number).map_err(|_| {
                ConfigError::ParseFailed(format!("导入文件 schema_version {number} 超出 u32 范围"))
            })?
        }
    };
    if outer_version > CURRENT_SCHEMA_VERSION {
        return Err(ConfigError::SchemaUnsupported {
            found: outer_version,
            supported: CURRENT_SCHEMA_VERSION,
        });
    }

    let config_value = object.get("config").cloned().ok_or_else(|| {
        ConfigError::ParseFailed("导入文件缺少 config 配置主体".to_owned())
    })?;
    // 配置主体按自身 schema_version 迁移；版本过高时同样返回 SchemaUnsupported。
    let (config, _migrated) = migrate::migrate_and_parse(config_value)?;
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::model::{AppConfig, ErrorCode};

    fn paths(dir: &tempfile::TempDir) -> ConfigPaths {
        ConfigPaths::new(dir.path().join("data"))
    }

    fn sample_config() -> AppConfig {
        let mut config = AppConfig::default();
        config.enabled = false;
        config.sound.master_volume = 42;
        config.timetable.name = "实验课表".to_owned();
        config
    }

    #[test]
    fn export_import_roundtrip() {
        let config = sample_config();
        let text = export_to_string(&config, "0.1.0", Local::now()).unwrap();

        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["schema_version"], 1);
        assert_eq!(value["app_version"], "0.1.0");
        assert!(value["exported_at"].as_str().unwrap().contains('T'));
        assert_eq!(value["config"]["sound"]["master_volume"], 42);

        let imported = import_from_string(&text).unwrap();
        assert_eq!(imported, config);
    }

    #[test]
    fn export_file_then_import_file_backs_up_previous_config() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);

        let mut previous = AppConfig::default();
        previous.sound.master_volume = 11;
        store::save_config(&paths, &previous, |_| Ok(())).unwrap();

        let exported = sample_config();
        let export_path = dir.path().join("classbell-export.json");
        export_to_path(&export_path, &exported, "0.1.0", Local::now()).unwrap();
        assert!(export_path.exists());

        let imported = import_from_path(&paths, &export_path, |_| Ok(())).unwrap();
        assert_eq!(imported, exported);

        let current: AppConfig =
            serde_json::from_slice(&fs::read(&paths.config).unwrap()).unwrap();
        assert_eq!(current, exported);
        let backup: AppConfig =
            serde_json::from_slice(&fs::read(&paths.backup).unwrap()).unwrap();
        assert_eq!(backup, previous, "导入前应自动备份当前配置");
    }

    #[test]
    fn import_validation_failure_does_not_touch_disk() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);

        let mut previous = AppConfig::default();
        previous.sound.master_volume = 11;
        store::save_config(&paths, &previous, |_| Ok(())).unwrap();
        let before = fs::read(&paths.config).unwrap();
        let backup_before = fs::read(&paths.backup).ok();

        let text = export_to_string(&sample_config(), "0.1.0", Local::now()).unwrap();
        let error = import_into(&paths, &text, |_| {
            Err(ConfigError::Invalid("导入配置校验失败".to_owned()))
        })
        .unwrap_err();

        assert_eq!(error.code(), ErrorCode::ConfigInvalid);
        assert_eq!(fs::read(&paths.config).unwrap(), before);
        assert_eq!(fs::read(&paths.backup).ok(), backup_before);
    }

    #[test]
    fn import_parse_failure_does_not_touch_disk() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);

        let before = AppConfig::default();
        store::save_config(&paths, &before, |_| Ok(())).unwrap();
        let bytes_before = fs::read(&paths.config).unwrap();
        let backup_before = fs::read(&paths.backup).ok();

        let error = import_into(&paths, "{ definitely not json", |_| Ok(())).unwrap_err();
        assert!(matches!(error, ConfigError::ParseFailed(_)));
        assert_eq!(fs::read(&paths.config).unwrap(), bytes_before);
        assert_eq!(fs::read(&paths.backup).ok(), backup_before);
    }

    #[test]
    fn import_old_schema_is_migrated_before_validation() {
        let text = r#"{
            "schema_version": 0,
            "app_version": "0.0.9",
            "exported_at": "2025-01-01T00:00:00+08:00",
            "config": {
                "enabled": false,
                "paused_until": "2026-12-02",
                "sound": { "master_volume": 21 }
            }
        }"#;

        let imported = import_from_string(text).unwrap();
        assert_eq!(imported.schema_version, CURRENT_SCHEMA_VERSION);
        assert!(!imported.enabled);
        assert_eq!(imported.sound.master_volume, 21);
    }

    #[test]
    fn import_future_schema_is_rejected() {
        let text = r#"{"schema_version":2,"app_version":"9.9.9","config":{}}"#;
        let error = import_from_string(text).unwrap_err();
        assert!(matches!(
            error,
            ConfigError::SchemaUnsupported {
                found: 2,
                supported: 1
            }
        ));
    }

    #[test]
    fn import_missing_config_body_is_rejected() {
        let error = import_from_string(r#"{"schema_version":1,"app_version":"0.1.0"}"#)
            .unwrap_err();
        assert!(matches!(error, ConfigError::ParseFailed(_)));
    }

    #[test]
    fn import_invalid_field_type_is_rejected() {
        let text = r#"{
            "schema_version": 1,
            "app_version": "0.1.0",
            "config": { "sound": { "master_volume": "loud" } }
        }"#;
        let error = import_from_string(text).unwrap_err();
        assert!(matches!(error, ConfigError::ParseFailed(_)));
    }
}
