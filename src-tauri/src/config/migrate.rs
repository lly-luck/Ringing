//! 配置 schema 迁移链（S2-a2）。
//!
//! 约定见 `docs/contracts/v0.1-contract.md` 第 0.2 节：
//!
//! - 当前版本为 [`CURRENT_SCHEMA_VERSION`]（v0.1 固定为 1）；
//! - JSON 中缺失 `schema_version` 视为 v0（历史遗留的无版本配置）；
//! - `schema_version` 高于当前版本时返回 [`ConfigError::SchemaUnsupported`]，
//!   由调用方进入安全模式，**不得覆盖原文件**；
//! - 低于当前版本时依次执行迁移步骤，迁移完成后再做类型解析与业务校验。
//!
//! v0.1 只有一条迁移：v0 → v1，去掉 `PROJECT_PLAN` 7.8 早期草图中的
//! `paused_until`。暂停状态自 v1 起由 `runtime.json` 的 `RuntimeState.paused_date`
//! 唯一保存（契约第 10.1 节）。

use serde_json::{json, Value};

use super::model::{AppConfig, ConfigError, SCHEMA_VERSION};

/// 当前配置 schema 版本。与 [`SCHEMA_VERSION`] 保持一致，单独导出便于调用方引用。
pub const CURRENT_SCHEMA_VERSION: u32 = SCHEMA_VERSION;

/// 读取 JSON 根对象里声明的 schema 版本。
///
/// - 字段缺失 → `0`（历史无版本配置，交给迁移链）；
/// - 非数字/负数/超出 `u32` → [`ConfigError::ParseFailed`]；
/// - 根节点不是对象 → [`ConfigError::ParseFailed`]。
pub fn raw_schema_version(value: &Value) -> Result<u32, ConfigError> {
    let object = value
        .as_object()
        .ok_or_else(|| ConfigError::ParseFailed("配置根节点必须是 JSON 对象".to_owned()))?;

    match object.get("schema_version") {
        None => Ok(0),
        Some(raw) => {
            let number = raw.as_u64().ok_or_else(|| {
                ConfigError::ParseFailed(format!("schema_version 必须是非负整数，实际为 {raw}"))
            })?;
            u32::try_from(number).map_err(|_| {
                ConfigError::ParseFailed(format!("schema_version {number} 超出 u32 范围"))
            })
        }
    }
}

/// 把任意版本的配置 `Value` 迁移到 [`CURRENT_SCHEMA_VERSION`]。
///
/// 返回 `(迁移后的 Value, 是否发生了迁移)`。`Value` 的根节点必须是对象；
/// 迁移后的 `schema_version` 会被写成当前版本。
pub fn migrate_value(mut value: Value) -> Result<(Value, bool), ConfigError> {
    let from = raw_schema_version(&value)?;
    if from > CURRENT_SCHEMA_VERSION {
        return Err(ConfigError::SchemaUnsupported {
            found: from,
            supported: CURRENT_SCHEMA_VERSION,
        });
    }

    let mut version = from;
    while version < CURRENT_SCHEMA_VERSION {
        value = match version {
            0 => migrate_v0_to_v1(value)?,
            _ => {
                return Err(ConfigError::MigrationFailed {
                    from: version,
                    to: version + 1,
                    reason: "缺少对应的迁移步骤".to_owned(),
                });
            }
        };
        version += 1;
    }

    let object = value.as_object_mut().ok_or_else(|| {
        ConfigError::ParseFailed("配置根节点必须是 JSON 对象".to_owned())
    })?;
    object.insert("schema_version".to_owned(), json!(CURRENT_SCHEMA_VERSION));

    Ok((value, from != CURRENT_SCHEMA_VERSION))
}

/// 迁移后做类型解析，返回 `(AppConfig, 是否发生了迁移)`。
pub fn migrate_and_parse(value: Value) -> Result<(AppConfig, bool), ConfigError> {
    let (value, migrated) = migrate_value(value)?;
    let config: AppConfig = serde_json::from_value(value)
        .map_err(|error| ConfigError::ParseFailed(format!("配置字段类型不匹配：{error}")))?;
    Ok((config, migrated))
}

/// 从 JSON 文本迁移并解析配置。
pub fn parse_json(text: &str) -> Result<(AppConfig, bool), ConfigError> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| ConfigError::ParseFailed(format!("配置 JSON 解析失败：{error}")))?;
    migrate_and_parse(value)
}

/// v0 → v1：删除早期草图里的 `paused_until`。
///
/// 暂停状态从 v1 起写入 `runtime.json`，配置文件不再携带，避免同一状态双写
/// （契约第 10.1 节）。其余字段由 `serde(default)` 在类型解析阶段补齐。
fn migrate_v0_to_v1(mut value: Value) -> Result<Value, ConfigError> {
    let object = value.as_object_mut().ok_or_else(|| {
        ConfigError::MigrationFailed {
            from: 0,
            to: 1,
            reason: "配置根节点必须是 JSON 对象".to_owned(),
        }
    })?;
    object.remove("paused_until");
    object.insert("schema_version".to_owned(), json!(1));
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_schema_version_is_treated_as_v0_and_migrated() {
        let legacy = json!({
            "enabled": false,
            "paused_until": "2026-12-02",
            "sound": { "master_volume": 55 }
        });
        assert_eq!(raw_schema_version(&legacy).unwrap(), 0);

        let (value, migrated) = migrate_value(legacy.clone()).unwrap();
        assert!(migrated);
        assert_eq!(value["schema_version"], json!(1));
        assert!(value.get("paused_until").is_none(), "暂停字段应迁移到 runtime.json");

        let (config, migrated_again) = migrate_and_parse(value).unwrap();
        assert!(!migrated_again, "已迁移到当前版本的配置不再标记迁移");
        assert!(!config.enabled);
        assert_eq!(config.sound.master_volume, 55);
        assert_eq!(config.schema_version, CURRENT_SCHEMA_VERSION);
    }

    #[test]
    fn explicit_v0_is_migrated() {
        let legacy = json!({ "schema_version": 0, "paused_until": "2026-12-02" });
        let (value, migrated) = migrate_value(legacy).unwrap();
        assert!(migrated);
        assert_eq!(value["schema_version"], json!(1));
        assert!(value.get("paused_until").is_none());
    }

    #[test]
    fn current_version_is_untouched() {
        let current = json!({ "schema_version": 1, "enabled": false, "paused_until": "keep-me" });
        let (value, migrated) = migrate_value(current).unwrap();
        assert!(!migrated);
        assert_eq!(value["schema_version"], json!(1));
        // 当前版本不做 v0→v1 迁移，未知字段原样保留（读取时会被忽略）。
        assert_eq!(value["paused_until"], json!("keep-me"));
    }

    #[test]
    fn future_version_is_rejected() {
        let error = migrate_value(json!({ "schema_version": 2 })).unwrap_err();
        assert!(matches!(
            error,
            ConfigError::SchemaUnsupported {
                found: 2,
                supported: 1
            }
        ));
    }

    #[test]
    fn non_integer_or_negative_version_is_parse_error() {
        assert!(matches!(
            migrate_value(json!({ "schema_version": "1" })).unwrap_err(),
            ConfigError::ParseFailed(_)
        ));
        assert!(matches!(
            migrate_value(json!({ "schema_version": -1 })).unwrap_err(),
            ConfigError::ParseFailed(_)
        ));
    }

    #[test]
    fn non_object_root_is_parse_error() {
        assert!(matches!(
            migrate_value(json!([1, 2, 3])).unwrap_err(),
            ConfigError::ParseFailed(_)
        ));
    }

    #[test]
    fn typed_field_mismatch_is_parse_error() {
        let error = migrate_and_parse(json!({
            "schema_version": 1,
            "sound": { "master_volume": "loud" }
        }))
        .unwrap_err();
        assert!(matches!(error, ConfigError::ParseFailed(_)));
    }

    #[test]
    fn empty_object_migrates_to_valid_defaults() {
        let (config, migrated) = migrate_and_parse(json!({})).unwrap();
        assert!(migrated, "缺失 schema_version 的配置会经过迁移链");
        assert_eq!(config, AppConfig::default());
    }
}
