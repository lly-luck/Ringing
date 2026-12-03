//! 配置文件路径、原子读写、备份与安全模式（S2-a2）。
//!
//! 设计要点（契约第 3.4、7.1 节，`PROJECT_PLAN` 7.7）：
//!
//! - [`ConfigPaths`] 由调用方传入数据目录，模块本身不依赖 Tauri，也不读取
//!   `APPDATA`，便于测试用 `tempfile` 临时目录。
//! - 写入走「同目录临时文件 → flush + fsync → 原子替换」。Windows 上不能假设
//!   `std::fs::rename` 能覆盖已有文件；这里使用 `tempfile::NamedTempFile::persist`，
//!   其在 Windows 上调用 `MoveFileExW(MOVEFILE_REPLACE_EXISTING)`。
//! - 替换前把**当前能解析的**配置复制到 `config.backup.json`；损坏的当前配置不会
//!   覆盖可信备份。
//! - 读取失败时先尝试备份；备份也不可用时进入安全模式：默认配置 + `enabled=false`
//!   + 可见错误，进程不崩溃，也不会拿一份错误课表乱响。
//! - 保存前必须由调用方执行业务校验（store 不依赖 `validate` 模块）；校验失败
//!   返回结构化错误且不触碰磁盘。

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::migrate;
use super::model::{AppConfig, ConfigError, SCHEMA_VERSION};

/// 数据目录下的全部固定路径（契约第 7.1 节）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigPaths {
    /// 数据根目录，Windows 上通常是 `%APPDATA%\com.classbell.app`。
    pub data_dir: PathBuf,
    /// `config.json`。
    pub config: PathBuf,
    /// `runtime.json`。
    pub runtime: PathBuf,
    /// `config.backup.json`。
    pub backup: PathBuf,
    /// 自定义铃声目录 `sounds/`。
    pub sounds: PathBuf,
    /// 日志目录 `logs/`。
    pub logs: PathBuf,
}

impl ConfigPaths {
    /// 由数据根目录推导全部路径。仅计算路径，不创建目录、不读环境变量。
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        let data_dir = data_dir.into();
        Self {
            config: data_dir.join("config.json"),
            runtime: data_dir.join("runtime.json"),
            backup: data_dir.join("config.backup.json"),
            sounds: data_dir.join("sounds"),
            logs: data_dir.join("logs"),
            data_dir,
        }
    }

    /// 创建数据目录、`sounds/` 与 `logs/`。幂等。
    pub fn ensure_dirs(&self) -> Result<(), ConfigError> {
        for dir in [&self.data_dir, &self.sounds, &self.logs] {
            fs::create_dir_all(dir).map_err(|error| {
                ConfigError::WriteFailed(format!("创建目录 {} 失败：{error}", dir.display()))
            })?;
        }
        Ok(())
    }
}

/// 配置的加载来源，供调用方记录日志或决定是否发送 `config://changed`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigOrigin {
    /// 文件不存在：首次启动，返回默认配置（`enabled=true`）。
    Default,
    /// `config.json` 读取/迁移/解析成功。
    Primary,
    /// `config.json` 不可用，回退到 `config.backup.json`。
    Backup,
    /// 配置与备份都不可用，或版本过高：安全模式（默认配置 + `enabled=false`）。
    SafeMode,
}

/// [`load_config`] 的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadedConfig {
    /// 实际使用的配置。
    pub config: AppConfig,
    /// 来源。
    pub origin: ConfigOrigin,
    /// 读取时是否执行了 schema 迁移（仅在内存中，不自动回写）。
    pub migrated: bool,
    /// 需要展示给用户的错误（例如主配置损坏、已回退备份或安全模式原因）。
    pub error: Option<ConfigError>,
}

/// 读取配置，按「主文件 → 备份 → 安全模式」降级，不崩溃。
///
/// - 文件不存在：返回 [`AppConfig::default()`]，`origin = Default`，无错误（首次启动）。
/// - `schema_version` 高于当前版本：安全模式，错误码 `config_schema_unsupported`，
///   不覆盖原文件。
/// - 主文件解析/迁移失败：尝试备份；备份成功则使用备份并附带主文件错误。
/// - 主文件与备份都失败：安全模式，错误码 `config_backup_corrupt`。
pub fn load_config(paths: &ConfigPaths) -> LoadedConfig {
    match load_one(&paths.config) {
        Ok((config, migrated)) => LoadedConfig {
            config,
            origin: ConfigOrigin::Primary,
            migrated,
            error: None,
        },
        Err(ConfigError::NotFound(_)) => LoadedConfig {
            config: AppConfig::default(),
            origin: ConfigOrigin::Default,
            migrated: false,
            error: None,
        },
        Err(error @ ConfigError::SchemaUnsupported { .. }) => safe_mode(error),
        Err(primary_error) => match load_one(&paths.backup) {
            Ok((config, migrated)) => LoadedConfig {
                config,
                origin: ConfigOrigin::Backup,
                migrated,
                error: Some(primary_error),
            },
            Err(backup_error) => safe_mode(ConfigError::BackupCorrupt(format!(
                "{}；备份：{}",
                primary_error, backup_error
            ))),
        },
    }
}

/// 校验通过后保存配置（推荐入口）。
///
/// `validate` 由调用方注入（例如 S2-a1 的 `validate_config` 适配成
/// `ConfigError::Invalid`）。校验失败时直接返回错误，**不会创建备份或写盘**。
pub fn save_config<F>(paths: &ConfigPaths, config: &AppConfig, validate: F) -> Result<(), ConfigError>
where
    F: FnOnce(&AppConfig) -> Result<(), ConfigError>,
{
    validate(config)?;
    save_validated(paths, config)
}

/// 保存一份调用方已校验过的配置。
///
/// 流程：schema 版本检查 → 备份当前有效配置 → 原子写 `config.json`。
/// 只应在调用方已经完成业务校验后使用；否则请用 [`save_config`]。
pub fn save_validated(paths: &ConfigPaths, config: &AppConfig) -> Result<(), ConfigError> {
    if config.schema_version != SCHEMA_VERSION {
        return Err(ConfigError::Invalid(format!(
            "保存的配置 schema_version 必须为 {SCHEMA_VERSION}，实际为 {}",
            config.schema_version
        )));
    }

    backup_current_config(paths)?;

    let bytes = serde_json::to_vec_pretty(config)
        .map_err(|error| ConfigError::WriteFailed(format!("序列化配置失败：{error}")))?;
    atomic_write(&paths.config, &bytes)
}

/// 原子写文件：在目标同目录创建临时文件，写入并 `sync_all` 后原子替换。
///
/// 目标文件已存在时会被替换；Windows 下由 `tempfile` 使用
/// `MoveFileExW(MOVEFILE_REPLACE_EXISTING)` 实现。
pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), ConfigError> {
    let parent = path.parent().ok_or_else(|| {
        ConfigError::WriteFailed(format!("目标路径没有父目录：{}", path.display()))
    })?;
    fs::create_dir_all(parent).map_err(|error| {
        ConfigError::WriteFailed(format!("创建目录 {} 失败：{error}", parent.display()))
    })?;

    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|error| {
        ConfigError::WriteFailed(format!("创建临时文件失败（{}）：{error}", parent.display()))
    })?;
    temp.write_all(bytes)
        .map_err(|error| ConfigError::WriteFailed(format!("写入临时文件失败：{error}")))?;
    temp.flush()
        .map_err(|error| ConfigError::WriteFailed(format!("刷新临时文件失败：{error}")))?;
    temp.as_file()
        .sync_all()
        .map_err(|error| ConfigError::WriteFailed(format!("同步临时文件失败：{error}")))?;

    temp.persist(path).map_err(|error| {
        ConfigError::WriteFailed(format!(
            "原子替换 {} 失败：{}",
            path.display(),
            error.error
        ))
    })?;
    Ok(())
}

/// 读取并迁移单个配置文件。`NotFound` 单独返回，供上层判断首次启动。
fn load_one(path: &Path) -> Result<(AppConfig, bool), ConfigError> {
    let text = fs::read_to_string(path).map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => ConfigError::NotFound(path.display().to_string()),
        _ => ConfigError::ReadFailed(format!("读取 {} 失败：{error}", path.display())),
    })?;
    migrate::parse_json(&text)
        .map_err(|error| annotate_path(path, error))
}

/// 给迁移/解析错误补上文件名，便于日志定位。
fn annotate_path(path: &Path, error: ConfigError) -> ConfigError {
    match error {
        ConfigError::ParseFailed(message) => {
            ConfigError::ParseFailed(format!("{}：{message}", path.display()))
        }
        ConfigError::MigrationFailed { from, to, reason } => ConfigError::MigrationFailed {
            from,
            to,
            reason: format!("{}：{reason}", path.display()),
        },
        other => other,
    }
}

/// 把当前可解析的配置复制到备份文件。
///
/// - 当前文件不存在：视为首次保存，不产生备份。
/// - 当前文件损坏或 schema 不受支持：保留已有备份，不写入损坏内容。
fn backup_current_config(paths: &ConfigPaths) -> Result<(), ConfigError> {
    let bytes = match fs::read(&paths.config) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(ConfigError::ReadFailed(format!(
                "读取当前配置 {} 失败：{error}",
                paths.config.display()
            )));
        }
    };

    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(());
    };
    if migrate::migrate_and_parse(value).is_err() {
        return Ok(());
    }

    atomic_write(&paths.backup, &bytes)
}

fn safe_mode(error: ConfigError) -> LoadedConfig {
    let mut config = AppConfig::default();
    // 安全模式必须关闭总开关，避免用错误课表乱响（契约 0.2 / 10.9）。
    config.enabled = false;
    LoadedConfig {
        config,
        origin: ConfigOrigin::SafeMode,
        migrated: false,
        error: Some(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::model::{AppConfig, ErrorCode};

    fn paths(dir: &tempfile::TempDir) -> ConfigPaths {
        ConfigPaths::new(dir.path().join("data"))
    }

    fn write_raw(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().expect("parent")).unwrap();
        fs::write(path, text).unwrap();
    }

    fn safe_mode_config() -> AppConfig {
        let mut config = AppConfig::default();
        config.enabled = false;
        config
    }

    #[test]
    fn atomic_write_replaces_existing_file_and_leaves_no_temp() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("config.json");

        atomic_write(&target, b"first").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "first");

        // 目标文件已存在时仍需成功替换（Windows 上是主要验证点）。
        atomic_write(&target, b"second").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "second");

        let entries: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(entries.len(), 1, "临时文件应被原子替换清理：{entries:?}");
    }

    #[test]
    fn save_config_writes_backup_of_previous_valid_config() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);

        let mut first = AppConfig::default();
        first.sound.master_volume = 11;
        save_config(&paths, &first, |_| Ok(())).unwrap();
        assert!(!paths.backup.exists(), "首次保存没有上一份配置，不产生备份");

        let mut second = AppConfig::default();
        second.sound.master_volume = 22;
        save_config(&paths, &second, |_| Ok(())).unwrap();

        let backup: AppConfig = serde_json::from_slice(&fs::read(&paths.backup).unwrap()).unwrap();
        assert_eq!(backup.sound.master_volume, 11);
        let current: AppConfig = serde_json::from_slice(&fs::read(&paths.config).unwrap()).unwrap();
        assert_eq!(current.sound.master_volume, 22);
    }

    #[test]
    fn save_config_validation_failure_does_not_touch_disk() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);

        let original = AppConfig::default();
        save_config(&paths, &original, |_| Ok(())).unwrap();
        let before = fs::read(&paths.config).unwrap();
        let backup_before = fs::read(&paths.backup).ok();

        let mut invalid = original.clone();
        invalid.enabled = false;
        let error = save_config(&paths, &invalid, |_| {
            Err(ConfigError::Invalid("业务校验失败".to_owned()))
        })
        .unwrap_err();

        assert_eq!(error.code(), ErrorCode::ConfigInvalid);
        assert_eq!(fs::read(&paths.config).unwrap(), before);
        assert_eq!(fs::read(&paths.backup).ok(), backup_before);
    }

    #[test]
    fn save_config_rejects_wrong_schema_version() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        let mut config = AppConfig::default();
        config.schema_version = 99;

        let error = save_config(&paths, &config, |_| Ok(())).unwrap_err();
        assert!(matches!(error, ConfigError::Invalid(_)));
        assert!(!paths.config.exists());
    }

    #[test]
    fn load_missing_config_returns_defaults_without_error() {
        let dir = tempfile::tempdir().unwrap();
        let loaded = load_config(&paths(&dir));

        assert_eq!(loaded.origin, ConfigOrigin::Default);
        assert_eq!(loaded.config, AppConfig::default());
        assert!(loaded.config.enabled);
        assert!(!loaded.migrated);
        assert!(loaded.error.is_none());
    }

    #[test]
    fn corrupt_config_falls_back_to_backup() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);

        let mut backup = AppConfig::default();
        backup.enabled = false;
        backup.sound.master_volume = 33;
        write_raw(&paths.config, "{ not valid json");
        write_raw(&paths.backup, &serde_json::to_string_pretty(&backup).unwrap());

        let loaded = load_config(&paths);

        assert_eq!(loaded.origin, ConfigOrigin::Backup);
        assert_eq!(loaded.config, backup);
        assert_eq!(
            loaded.error.as_ref().map(ConfigError::code),
            Some(ErrorCode::ConfigParseFailed)
        );
        // 读取不应改写原文件。
        assert_eq!(fs::read_to_string(&paths.config).unwrap(), "{ not valid json");
    }

    #[test]
    fn corrupt_config_and_backup_enters_safe_mode() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);

        write_raw(&paths.config, "garbage");
        write_raw(&paths.backup, "also garbage");

        let loaded = load_config(&paths);

        assert_eq!(loaded.origin, ConfigOrigin::SafeMode);
        assert_eq!(loaded.config, safe_mode_config());
        assert!(!loaded.config.enabled);
        assert_eq!(
            loaded.error.as_ref().map(ConfigError::code),
            Some(ErrorCode::ConfigBackupCorrupt)
        );
    }

    #[test]
    fn future_schema_enters_safe_mode_without_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        let original = r#"{"schema_version":2,"enabled":true}"#;
        write_raw(&paths.config, original);

        let loaded = load_config(&paths);

        assert_eq!(loaded.origin, ConfigOrigin::SafeMode);
        assert_eq!(loaded.config, safe_mode_config());
        assert_eq!(
            loaded.error.as_ref().map(ConfigError::code),
            Some(ErrorCode::ConfigSchemaUnsupported)
        );
        assert_eq!(fs::read_to_string(&paths.config).unwrap(), original);
    }

    #[test]
    fn old_schema_is_migrated_on_load() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);
        // v0：没有 schema_version，且带早期草图的 paused_until。
        write_raw(
            &paths.config,
            r#"{"enabled":false,"paused_until":"2026-12-02","sound":{"master_volume":55}}"#,
        );

        let loaded = load_config(&paths);

        assert_eq!(loaded.origin, ConfigOrigin::Primary);
        assert!(loaded.migrated);
        assert!(loaded.error.is_none());
        assert!(!loaded.config.enabled);
        assert_eq!(loaded.config.sound.master_volume, 55);
        assert_eq!(loaded.config.schema_version, SCHEMA_VERSION);
    }

    #[test]
    fn save_keeps_trusted_backup_when_current_file_is_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(&dir);

        let mut good = AppConfig::default();
        good.sound.master_volume = 7;
        write_raw(&paths.backup, &serde_json::to_string_pretty(&good).unwrap());
        write_raw(&paths.config, "corrupt");

        let mut next = AppConfig::default();
        next.sound.master_volume = 8;
        save_config(&paths, &next, |_| Ok(())).unwrap();

        let backup: AppConfig = serde_json::from_slice(&fs::read(&paths.backup).unwrap()).unwrap();
        assert_eq!(backup.sound.master_volume, 7, "损坏的当前配置不应覆盖可信备份");
    }
}
