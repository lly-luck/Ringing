//! 开机自启：`HKCU\Software\Microsoft\Windows\CurrentVersion\Run\ClassBell`。
//!
//! 不使用 `tauri-plugin-autostart`：其底层 `auto-launch` 在 Windows 上存在路径不加引号、
//! 注册表项一次启动后被删除的已知问题（plugins-workspace #771）。这里直接使用 `winreg`。
//!
//! - 值格式：`"C:\完整\路径\ClassBell.exe" --minimized`（路径必须带引号）；
//! - 启动自愈：条目存在但指向的不是当前 exe 时重写，条目不存在时保持关闭；
//! - 卸载清理：NSIS 卸载脚本删除同一注册表值，由 S8 接入（与安装版打包协作）。

use std::path::Path;

use crate::platform::PlatformError;

/// HKCU 下的 Run 键路径（相对 HKCU）。
pub const RUN_KEY_PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// 注册表值名。
pub const VALUE_NAME: &str = "ClassBell";

/// 自启时附加的命令行参数。
pub const MINIMIZED_ARG: &str = "--minimized";

/// 为指定 exe 生成注册表值：路径加引号，空格和中文路径都不需要额外转义。
pub fn command_line_for(exe: &Path) -> String {
    format!("\"{}\" {}", exe.display(), MINIMIZED_ARG)
}

/// 当前进程 exe 对应的期望注册表值。
pub fn expected_command_line() -> Result<String, PlatformError> {
    let exe = std::env::current_exe()
        .map_err(|err| PlatformError::Autostart(format!("无法获取当前 exe 路径：{err}")))?;
    Ok(command_line_for(&exe))
}

/// 开启自启（写入当前 exe + `--minimized`）。
#[cfg(windows)]
pub fn enable_autostart() -> Result<(), PlatformError> {
    let command = expected_command_line()?;
    write_value(&command)?;
    log::info!("已写入开机自启：{VALUE_NAME} = {command}");
    Ok(())
}

/// 关闭自启；条目不存在时视为成功。
#[cfg(windows)]
pub fn disable_autostart() -> Result<(), PlatformError> {
    use winreg::RegKey;
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    // 只读句柄不允许删除值，必须显式申请写权限。
    let key = match hkcu.open_subkey_with_flags(RUN_KEY_PATH, KEY_READ | KEY_WRITE) {
        Ok(key) => key,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(autostart_error("打开 Run 键失败", err)),
    };

    match key.delete_value(VALUE_NAME) {
        Ok(()) => {
            log::info!("已删除开机自启：{VALUE_NAME}");
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(autostart_error("删除自启值失败", err)),
    }
}

/// 自启条目是否存在（不校验路径）。
#[cfg(windows)]
pub fn is_autostart_enabled() -> Result<bool, PlatformError> {
    Ok(read_value()?.is_some())
}

/// 启动自愈：条目存在但指向的不是当前 exe 时重写。
///
/// 返回 `true` 表示发生了重写。条目不存在时不做任何事，避免把默认关闭的自启
/// 悄悄打开。建议在 `lib.rs` setup 中调用，失败只记录日志、不阻断启动。
#[cfg(windows)]
pub fn heal_if_present() -> Result<bool, PlatformError> {
    let Some(existing) = read_value()? else {
        return Ok(false);
    };

    let expected = expected_command_line()?;
    if existing == expected {
        return Ok(false);
    }

    log::warn!("自启条目指向旧路径，正在重写：{existing} -> {expected}");
    write_value(&expected)?;
    Ok(true)
}

#[cfg(windows)]
fn read_value() -> Result<Option<String>, PlatformError> {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = match hkcu.open_subkey(RUN_KEY_PATH) {
        Ok(key) => key,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(autostart_error("打开 Run 键失败", err)),
    };

    match key.get_value::<String, _>(VALUE_NAME) {
        Ok(value) => Ok(Some(value)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(autostart_error("读取自启值失败", err)),
    }
}

#[cfg(windows)]
fn write_value(command: &str) -> Result<(), PlatformError> {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu
        .create_subkey(RUN_KEY_PATH)
        .map_err(|err| autostart_error("创建/打开 Run 键失败", err))?;
    key.set_value(VALUE_NAME, &command.to_owned())
        .map_err(|err| autostart_error("写入自启值失败", err))
}

#[cfg(windows)]
fn autostart_error(context: &str, err: std::io::Error) -> PlatformError {
    PlatformError::Autostart(format!("{context}：{err}"))
}

#[cfg(not(windows))]
pub fn enable_autostart() -> Result<(), PlatformError> {
    Err(PlatformError::Autostart("开机自启仅支持 Windows".to_owned()))
}

#[cfg(not(windows))]
pub fn disable_autostart() -> Result<(), PlatformError> {
    Err(PlatformError::Autostart("开机自启仅支持 Windows".to_owned()))
}

#[cfg(not(windows))]
pub fn is_autostart_enabled() -> Result<bool, PlatformError> {
    Err(PlatformError::Autostart("开机自启仅支持 Windows".to_owned()))
}

#[cfg(not(windows))]
pub fn heal_if_present() -> Result<bool, PlatformError> {
    Err(PlatformError::Autostart("开机自启仅支持 Windows".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn command_line_quotes_path_and_adds_minimized() {
        let exe = PathBuf::from(r"C:\Program Files\课间铃\ClassBell.exe");
        assert_eq!(
            command_line_for(&exe),
            r#""C:\Program Files\课间铃\ClassBell.exe" --minimized"#
        );
    }

    #[test]
    fn command_line_handles_drive_relative_and_unicode() {
        let exe = PathBuf::from(r"D:\安装 目录\铃声 应用\ClassBell.exe");
        let command = command_line_for(&exe);
        assert!(command.starts_with('"'));
        assert!(command.ends_with(r#"" --minimized"#));
        assert!(command.contains("安装 目录"));
    }

    /// 真实写一次 HKCU Run 再还原；默认忽略，手动验证时执行：
    /// `cargo test -p classbell --lib autostart::tests::registry_roundtrip -- --ignored --nocapture`
    #[cfg(windows)]
    #[test]
    #[ignore = "会临时写入真实 HKCU Run，仅手动验证；结束后恢复原值"]
    fn registry_roundtrip() {
        let previous = read_value().expect("读取原自启值失败");
        let expected = expected_command_line().expect("获取当前 exe 失败");

        enable_autostart().expect("写入自启失败");
        assert!(is_autostart_enabled().expect("读取自启状态失败"));
        let written = read_value().expect("读取自启值失败");
        assert_eq!(written.as_deref(), Some(expected.as_str()));

        // 用系统 reg.exe 直接查询，确认实际注册表内容带引号并指向当前 exe。
        let query = std::process::Command::new("reg")
            .args(["query", &format!(r"HKCU\{RUN_KEY_PATH}"), "/v", VALUE_NAME])
            .output()
            .expect("调用 reg query 失败");
        let stdout = String::from_utf8_lossy(&query.stdout);
        println!("reg query 输出：\n{stdout}");
        assert!(query.status.success(), "reg query 失败：{stdout}");
        assert!(stdout.contains("REG_SZ"), "注册表值类型不是 REG_SZ：{stdout}");
        assert!(stdout.contains(&expected), "注册表值未指向当前 exe：{stdout}");

        // 自愈：写入旧路径后，heal_if_present 应改回当前 exe。
        let stale = r#""C:\旧目录\ClassBell.exe" --minimized"#.to_owned();
        write_value(&stale).expect("写入旧路径失败");
        assert!(heal_if_present().expect("自愈失败"), "旧路径未被识别");
        assert_eq!(
            read_value().expect("读取自愈结果失败").as_deref(),
            Some(expected.as_str())
        );
        assert!(!heal_if_present().expect("二次自愈失败"), "路径一致时不应重写");

        disable_autostart().expect("删除自启失败");
        assert!(!is_autostart_enabled().expect("读取自启状态失败"));

        match &previous {
            Some(value) => write_value(value).expect("恢复原自启值失败"),
            None => disable_autostart().expect("清理自启失败"),
        }
        assert_eq!(read_value().expect("读取恢复后的自启值失败"), previous);
    }
}
