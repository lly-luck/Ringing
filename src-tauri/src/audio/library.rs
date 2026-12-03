//! 内置铃声资源、自定义铃声文件与引用检查。
//!
//! - 内置铃声由 `scripts/generate_sounds.py` 生成 5 个 WAV，另加 2 个用户提供的
//!   MP3（`resources/sounds/source/`），全部 `include_bytes!` 编译进二进制；
//!   不给配置留出修改空间，配置里只保存自定义铃声（契约 10.2）。
//! - 自定义铃声文件统一命名为 `<uuid>.<ext>`，铃声 id 为 `custom:<uuid>`，因此
//!   id ↔ 文件可以互相推导，音频模块不必读取配置。
//! - [`find_usage`] 是纯函数，配置由调用方传入。

use std::ffi::OsStr;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use rodio::{Decoder, Source};
use uuid::Uuid;

use super::AudioError;
use crate::config::model::{
    AppConfig, BUILTIN_SOUND_IDS, DEFAULT_SOUND_ID, SILENT_SOUND_ID, SoundMeta, SoundSource,
};

/// 自定义铃声单文件大小上限：20MB。
pub const MAX_IMPORT_BYTES: u64 = 20 * 1024 * 1024;

/// 自定义铃声 id 前缀。
pub const CUSTOM_PREFIX: &str = "custom:";

/// 内置铃声 id 前缀。
pub const BUILTIN_PREFIX: &str = "builtin:";

/// `silent` 在音频层也保留为有效 id（不播放音频）。
pub const SILENT_SOUND_ID_KEY: &str = SILENT_SOUND_ID;

/// 允许导入的扩展名（小写）。
pub const ALLOWED_EXTENSIONS: [&str; 4] = ["mp3", "wav", "ogg", "flac"];

/// 解码器类型：内存音频 + 已知字节长度（便于 MP3/Vorbis 计算时长与 seek）。
pub(crate) type AudioDecoder = Decoder<Cursor<Arc<[u8]>>>;

// ---------------------------------------------------------------------------
// 内置铃声
// ---------------------------------------------------------------------------

/// 内置素材的音频容器格式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BuiltinFormat {
    /// 生成脚本产出的 44.1kHz / 16bit / 单声道 WAV。
    Wav,
    /// 用户提供的 MP3；时长写在清单里，不能用 WAV 头解析。
    Mp3,
}

struct BuiltinAsset {
    key: &'static str,
    id: &'static str,
    name: &'static str,
    file: &'static str,
    format: BuiltinFormat,
    /// MP3 的声明时长（毫秒）；WAV 为 `None`，由 RIFF 头计算。
    declared_duration_ms: Option<u64>,
    bytes: &'static [u8],
}

impl BuiltinAsset {
    /// 元数据时长：WAV 读 RIFF 头，MP3 用清单里的声明值。
    fn duration_ms(&self) -> u64 {
        match self.format {
            BuiltinFormat::Wav => wav_duration_ms(self.bytes),
            BuiltinFormat::Mp3 => self
                .declared_duration_ms
                .expect("MP3 内置铃声必须声明时长"),
        }
    }
}

static BUILTIN_ASSETS: [BuiltinAsset; 7] = [
    BuiltinAsset {
        key: "classic",
        id: "builtin:classic",
        name: "经典上课铃",
        file: "classic.wav",
        format: BuiltinFormat::Wav,
        declared_duration_ms: None,
        bytes: include_bytes!("../../resources/sounds/classic.wav"),
    },
    BuiltinAsset {
        key: "electronic",
        id: "builtin:electronic",
        name: "电子提示音",
        file: "electronic.wav",
        format: BuiltinFormat::Wav,
        declared_duration_ms: None,
        bytes: include_bytes!("../../resources/sounds/electronic.wav"),
    },
    BuiltinAsset {
        key: "chime",
        id: "builtin:chime",
        name: "轻柔风铃",
        file: "chime.wav",
        format: BuiltinFormat::Wav,
        declared_duration_ms: None,
        bytes: include_bytes!("../../resources/sounds/chime.wav"),
    },
    BuiltinAsset {
        key: "wood",
        id: "builtin:wood",
        name: "木质敲击",
        file: "wood.wav",
        format: BuiltinFormat::Wav,
        declared_duration_ms: None,
        bytes: include_bytes!("../../resources/sounds/wood.wav"),
    },
    BuiltinAsset {
        key: "short",
        id: "builtin:short",
        name: "简短提示",
        file: "short.wav",
        format: BuiltinFormat::Wav,
        declared_duration_ms: None,
        bytes: include_bytes!("../../resources/sounds/short.wav"),
    },
    // 用户提供的原始素材：保留在 source/ 目录，直接嵌入，不复制到根目录。
    BuiltinAsset {
        key: "bell-7054",
        id: "builtin:bell-7054",
        name: "老式课铃",
        file: "source/7054.mp3",
        format: BuiltinFormat::Mp3,
        declared_duration_ms: Some(7_053),
        bytes: include_bytes!("../../resources/sounds/source/7054.mp3"),
    },
    BuiltinAsset {
        key: "festive-chime",
        id: "builtin:festive-chime",
        name: "节日课堂铃",
        file: "source/festive-classroom-bell-chime.mp3",
        format: BuiltinFormat::Mp3,
        declared_duration_ms: Some(10_057),
        bytes: include_bytes!("../../resources/sounds/source/festive-classroom-bell-chime.mp3"),
    },
];

/// 编译期资源的 `Arc` 缓存，避免每次播放复制整段音频。
static BUILTIN_DATA: LazyLock<[Arc<[u8]>; 7]> =
    LazyLock::new(|| std::array::from_fn(|i| Arc::from(BUILTIN_ASSETS[i].bytes)));

/// 内置铃声元数据：WAV 从 RIFF 头计算时长，MP3 使用清单声明值。
static BUILTIN_METAS: LazyLock<[SoundMeta; 7]> = LazyLock::new(|| {
    std::array::from_fn(|i| {
        let asset = &BUILTIN_ASSETS[i];
        let _ = asset.file;
        SoundMeta {
            id: asset.id.to_owned(),
            name: asset.name.to_owned(),
            source: SoundSource::Builtin {
                key: asset.key.to_owned(),
            },
            duration_ms: asset.duration_ms(),
        }
    })
});

/// 内置铃声静态清单，顺序与 [`BUILTIN_SOUND_IDS`] 一致。
pub fn builtin_sounds() -> &'static [SoundMeta] {
    &*BUILTIN_METAS
}

/// 按 id 取内置铃声数据（`None` 表示不是内置 id）。
pub(crate) fn builtin_data(id: &str) -> Option<Arc<[u8]>> {
    let index = BUILTIN_ASSETS.iter().position(|a| a.id == id)?;
    Some(BUILTIN_DATA[index].clone())
}

fn is_builtin_id(id: &str) -> bool {
    BUILTIN_ASSETS.iter().any(|a| a.id == id)
}

/// 编译期资源自检：7 个 id 与契约 `BUILTIN_SOUND_IDS` 完全一致。
fn builtin_ids_are_frozen() -> bool {
    BUILTIN_ASSETS
        .iter()
        .map(|a| a.id)
        .eq(BUILTIN_SOUND_IDS.iter().copied())
}

// ---------------------------------------------------------------------------
// WAV 头解析
// ---------------------------------------------------------------------------

/// 从内存中的 WAV 计算时长（毫秒）。非 PCM/损坏数据返回 0。
///
/// 只依赖 RIFF 结构，不启动解码器，用于内置资源的静态元数据。
pub fn wav_duration_ms(bytes: &[u8]) -> u64 {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return 0;
    }
    let mut offset = 12usize;
    let mut channels = 0u64;
    let mut sample_rate = 0u64;
    let mut block_align = 0u64;
    let mut bits = 0u64;
    let mut data_len = 0u64;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        let body = offset + 8;
        if id == b"fmt " {
            if size < 16 || body + 16 > bytes.len() {
                return 0;
            }
            channels = u16::from_le_bytes([bytes[body + 2], bytes[body + 3]]) as u64;
            sample_rate = u32::from_le_bytes([
                bytes[body + 4],
                bytes[body + 5],
                bytes[body + 6],
                bytes[body + 7],
            ]) as u64;
            block_align = u16::from_le_bytes([bytes[body + 12], bytes[body + 13]]) as u64;
            bits = u16::from_le_bytes([bytes[body + 14], bytes[body + 15]]) as u64;
        } else if id == b"data" {
            data_len = size.min(bytes.len().saturating_sub(body)) as u64;
        }
        // RIFF chunk 数据按偶数字节对齐。
        offset = body.saturating_add(size).saturating_add(size & 1);
    }
    if channels == 0 || sample_rate == 0 || block_align == 0 || bits == 0 || data_len == 0 {
        return 0;
    }
    let frames = data_len / block_align;
    frames.saturating_mul(1000) / sample_rate
}

// ---------------------------------------------------------------------------
// 解码与导入
// ---------------------------------------------------------------------------

/// 用已知字节长度构造解码器。MP3/Vorbis 依赖字节长度计算时长与 seek。
pub(crate) fn decoder_for(bytes: Arc<[u8]>) -> Result<AudioDecoder, AudioError> {
    let len = bytes.len() as u64;
    Decoder::builder()
        .with_data(Cursor::new(bytes))
        .with_byte_len(len)
        .build()
        .map_err(|e| AudioError::DecodeFailed(e.to_string()))
}

/// 快速校验音频是否能解码（读取至少一个采样）。
pub(crate) fn validate_audio(bytes: &Arc<[u8]>) -> Result<(), AudioError> {
    let mut decoder = decoder_for(bytes.clone())?;
    match decoder.next() {
        Some(_) => Ok(()),
        None => Err(AudioError::DecodeFailed("音频没有可解码的采样".to_owned())),
    }
}

/// 解码得到时长（毫秒）；无法从容器读取时逐采样统计。
pub(crate) fn decode_duration_ms(bytes: Arc<[u8]>) -> Result<u64, AudioError> {
    let mut decoder = decoder_for(bytes)?;
    let rate = decoder.sample_rate().get() as u64;
    let channels = decoder.channels().get() as u64;
    if rate == 0 || channels == 0 {
        return Err(AudioError::DecodeFailed("采样率或声道数无效".to_owned()));
    }
    if decoder.next().is_none() {
        return Err(AudioError::DecodeFailed("音频没有可解码的采样".to_owned()));
    }
    if let Some(duration) = decoder.total_duration() {
        return Ok(duration.as_millis().min(u64::MAX as u128) as u64);
    }
    let mut samples = 1u64;
    for _ in decoder {
        samples = samples.saturating_add(1);
    }
    Ok(samples.saturating_mul(1000) / (rate.saturating_mul(channels)))
}

/// 导入后的校验结果。
#[derive(Debug)]
pub struct ValidatedImport {
    /// 原始字节。
    pub bytes: Vec<u8>,
    /// 小写扩展名。
    pub extension: String,
    /// 解码得到的时长（毫秒）。
    pub duration_ms: u64,
    /// 显示名（默认取文件名）。
    pub name: String,
}

/// 只做校验、不落盘：扩展名、大小、可解码性。供 `import_sound` 与测试复用。
pub fn validate_import(source: &Path) -> Result<ValidatedImport, AudioError> {
    let extension = source
        .extension()
        .and_then(OsStr::to_str)
        .map(|s| s.to_ascii_lowercase())
        .ok_or_else(|| {
            AudioError::ImportInvalid(format!("文件没有扩展名：{}", source.display()))
        })?;
    if !ALLOWED_EXTENSIONS.contains(&extension.as_str()) {
        return Err(AudioError::ImportInvalid(format!(
            "不支持的扩展名 .{extension}（仅支持 mp3/wav/ogg/flac）"
        )));
    }

    let metadata = fs::metadata(source)?;
    if !metadata.is_file() {
        return Err(AudioError::ImportInvalid(format!(
            "不是普通文件：{}",
            source.display()
        )));
    }
    if metadata.len() > MAX_IMPORT_BYTES {
        return Err(AudioError::TooLarge {
            size: metadata.len(),
            limit: MAX_IMPORT_BYTES,
        });
    }

    let bytes = fs::read(source)?;
    if bytes.is_empty() {
        return Err(AudioError::DecodeFailed("文件为空".to_owned()));
    }
    let duration_ms = decode_duration_ms(Arc::from(bytes.clone().into_boxed_slice()))?;
    let name = source
        .file_stem()
        .and_then(OsStr::to_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("自定义铃声")
        .to_owned();

    Ok(ValidatedImport {
        bytes,
        extension,
        duration_ms,
        name,
    })
}

/// 解码校验后复制到 `sounds_dir/<uuid>.<ext>`，返回元数据；不修改配置。
pub fn import_into(sounds_dir: &Path, source: &Path) -> Result<SoundMeta, AudioError> {
    let validated = validate_import(source)?;
    fs::create_dir_all(sounds_dir)?;

    let uuid = Uuid::new_v4().to_string();
    let file_name = format!("{uuid}.{}", validated.extension);
    let destination = sounds_dir.join(&file_name);
    let temp = sounds_dir.join(format!(".{uuid}.part"));

    fs::write(&temp, &validated.bytes)?;
    if let Err(err) = fs::rename(&temp, &destination) {
        let _ = fs::remove_file(&temp);
        return Err(AudioError::Io(err));
    }

    Ok(SoundMeta {
        id: format!("{CUSTOM_PREFIX}{uuid}"),
        name: validated.name,
        source: SoundSource::Custom { file: file_name },
        duration_ms: validated.duration_ms,
    })
}

/// 删除自定义铃声文件。`Builtin` / 非法文件名返回错误；文件已不存在视为成功。
pub fn delete_file(sounds_dir: &Path, sound: &SoundMeta) -> Result<(), AudioError> {
    let file = match &sound.source {
        SoundSource::Custom { file } => file,
        SoundSource::Builtin { .. } => {
            return Err(AudioError::SoundNotFound(format!(
                "内置铃声不能删除：{}",
                sound.id
            )));
        }
    };
    if !is_safe_file_name(file) {
        return Err(AudioError::InvalidArgument(format!(
            "非法的铃声文件名：{file}"
        )));
    }
    match fs::remove_file(sounds_dir.join(file)) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(AudioError::Io(err)),
    }
}

// ---------------------------------------------------------------------------
// id ↔ 文件
// ---------------------------------------------------------------------------

/// 只允许单层、非相对的普通文件名。
pub fn is_safe_file_name(name: &str) -> bool {
    if name.is_empty() || name == "." || name == ".." {
        return false;
    }
    if name.contains(['/', '\\', ':']) || name.chars().any(char::is_control) {
        return false;
    }
    Path::new(name).file_name() == Some(OsStr::new(name))
}

fn custom_stem(id: &str) -> Option<&str> {
    id.strip_prefix(CUSTOM_PREFIX)
        .filter(|stem| is_safe_file_name(stem))
}

/// 在 `sounds_dir` 中按 id 的 uuid 部分找文件。
pub fn find_custom_file(sounds_dir: &Path, stem: &str) -> Option<PathBuf> {
    if !is_safe_file_name(stem) {
        return None;
    }
    let entries = fs::read_dir(sounds_dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let matches_stem = path.file_stem().and_then(OsStr::to_str) == Some(stem);
        let allowed = path
            .extension()
            .and_then(OsStr::to_str)
            .is_some_and(|ext| ALLOWED_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()));
        if matches_stem && allowed {
            return Some(path);
        }
    }
    None
}

/// 解析铃声 id 为可播放的音频字节。
///
/// - `builtin:<key>`：编译期资源；
/// - `custom:<uuid>`：`sounds/<uuid>.<ext>`；
/// - `silent` 不是可播放音频，由调用方跳过。
pub(crate) fn resolve_audio(sounds_dir: &Path, id: &str) -> Result<Arc<[u8]>, AudioError> {
    if let Some(bytes) = builtin_data(id) {
        return Ok(bytes);
    }
    if let Some(stem) = custom_stem(id) {
        let path = find_custom_file(sounds_dir, stem)
            .ok_or_else(|| AudioError::SoundNotFound(id.to_owned()))?;
        let metadata = fs::metadata(&path)?;
        if metadata.len() > MAX_IMPORT_BYTES {
            return Err(AudioError::TooLarge {
                size: metadata.len(),
                limit: MAX_IMPORT_BYTES,
            });
        }
        let bytes = fs::read(&path)?;
        return Ok(Arc::from(bytes.into_boxed_slice()));
    }
    Err(AudioError::SoundNotFound(id.to_owned()))
}

/// `silent`、内置 id、或已存在文件的自定义 id 均视为有效。
pub fn is_valid_sound_id(sounds_dir: &Path, id: &str) -> bool {
    if id == SILENT_SOUND_ID_KEY {
        return true;
    }
    if is_builtin_id(id) {
        return true;
    }
    custom_stem(id).is_some_and(|stem| find_custom_file(sounds_dir, stem).is_some())
}

/// 自定义铃声缺失时的兜底 id（与配置默认值一致）。
pub(crate) fn fallback_sound_id() -> &'static str {
    DEFAULT_SOUND_ID
}

// ---------------------------------------------------------------------------
// 引用检查
// ---------------------------------------------------------------------------

/// 铃声引用详情。纯数据结构，便于 `delete_sound` 返回结构化 `sound_in_use`。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SoundUsage {
    /// 是否被设为全局默认铃声。
    pub is_default: bool,
    /// 课程/间隔中的引用位置，如 `timetable.period-3.start`、`interval.break`。
    pub used_by: Vec<String>,
}

impl SoundUsage {
    /// 是否被任何地方引用。
    pub fn is_used(&self) -> bool {
        self.is_default || !self.used_by.is_empty()
    }

    /// 人类可读的引用摘要。
    pub fn describe(&self) -> String {
        let mut parts = Vec::new();
        if self.is_default {
            parts.push("全局默认铃声".to_owned());
        }
        parts.extend(self.used_by.iter().cloned());
        parts.join("、")
    }
}

/// 检查某铃声 id 是否被默认设置、课程或间隔模式引用。
///
/// 两种模式的配置都会检查：即使当前未启用，也不应删除将来可能用到的铃声。
pub fn find_usage(config: &AppConfig, sound_id: &str) -> SoundUsage {
    let mut usage = SoundUsage {
        is_default: config.sound.default_sound_id == sound_id,
        used_by: Vec::new(),
    };

    for period in &config.timetable.periods {
        if period.start_sound_id.as_deref() == Some(sound_id) {
            usage.used_by.push(format!("timetable.{}.start", period.id));
        }
        if period.end_sound_id.as_deref() == Some(sound_id) {
            usage.used_by.push(format!("timetable.{}.end", period.id));
        }
    }

    let interval = &config.interval;
    if interval.start_sound_id.as_deref() == Some(sound_id) {
        usage.used_by.push("interval.start".to_owned());
    }
    if interval.break_sound_id.as_deref() == Some(sound_id) {
        usage.used_by.push("interval.break".to_owned());
    }
    if interval.resume_sound_id.as_deref() == Some(sound_id) {
        usage.used_by.push("interval.resume".to_owned());
    }

    usage
}

/// 编译期内置资源与契约 id 是否一致；供测试与启动自检使用。
pub fn builtin_registry_is_consistent() -> bool {
    builtin_ids_are_frozen() && BUILTIN_METAS.len() == BUILTIN_SOUND_IDS.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::model::{Period, SoundSettings};

    fn wav_bytes(file: &str) -> Vec<u8> {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("sounds")
            .join(file);
        fs::read(path).expect("内置 WAV 应存在")
    }

    #[test]
    fn builtin_registry_matches_contract_ids() {
        assert!(builtin_registry_is_consistent());
        let metas = builtin_sounds();
        assert_eq!(metas.len(), 7);
        let ids: Vec<&str> = metas.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, BUILTIN_SOUND_IDS.to_vec());
    }

    #[test]
    fn builtin_wavs_are_44k_mono_16bit() {
        for asset in BUILTIN_ASSETS
            .iter()
            .filter(|a| a.format == BuiltinFormat::Wav)
        {
            let bytes = asset.bytes;
            assert_eq!(&bytes[0..4], b"RIFF", "{}", asset.file);
            assert_eq!(&bytes[8..12], b"WAVE", "{}", asset.file);
            let mut offset = 12usize;
            let (mut channels, mut rate, mut bits, mut data_len) = (0u64, 0u64, 0u64, 0u64);
            while offset + 8 <= bytes.len() {
                let id = &bytes[offset..offset + 4];
                let size =
                    u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap()) as usize;
                let body = offset + 8;
                if id == b"fmt " {
                    channels =
                        u16::from_le_bytes(bytes[body + 2..body + 4].try_into().unwrap()) as u64;
                    rate = u32::from_le_bytes(bytes[body + 4..body + 8].try_into().unwrap()) as u64;
                    bits =
                        u16::from_le_bytes(bytes[body + 14..body + 16].try_into().unwrap()) as u64;
                } else if id == b"data" {
                    data_len = size as u64;
                }
                offset = body + size + (size & 1);
            }
            assert_eq!(channels, 1, "{}", asset.file);
            assert_eq!(rate, 44_100, "{}", asset.file);
            assert_eq!(bits, 16, "{}", asset.file);
            let peak = bytes[44..]
                .chunks_exact(2)
                .map(|c| i16::from_le_bytes([c[0], c[1]]).unsigned_abs())
                .max()
                .unwrap_or(0);
            // 约 -1 dBFS：0.891 * 32767 ≈ 29194，留出少量余量。
            assert!(
                (27_000..=30_000).contains(&peak),
                "{} 峰值 {peak} 不在 -1dBFS 附近",
                asset.file
            );
            assert!(data_len > 0);
        }
    }

    #[test]
    fn builtin_assets_decode_with_expected_format_and_duration() {
        // (id, 采样率, 声道, 约略时长 ms)：5 个生成 WAV + 2 个用户提供 MP3。
        let expected = [
            ("builtin:classic", 44_100, 1, 3_600u64),
            ("builtin:electronic", 44_100, 1, 1_500),
            ("builtin:chime", 44_100, 1, 4_800),
            ("builtin:wood", 44_100, 1, 1_100),
            ("builtin:short", 44_100, 1, 1_150),
            ("builtin:bell-7054", 22_050, 1, 7_053),
            ("builtin:festive-chime", 44_100, 2, 10_057),
        ];
        assert_eq!(expected.len(), builtin_sounds().len());

        for (id, rate, channels, duration_ms) in expected {
            let meta = builtin_sounds()
                .iter()
                .find(|m| m.id == id)
                .unwrap_or_else(|| panic!("缺少内置铃声 {id}"));
            assert!(meta.duration_ms > 0, "{id} 元数据时长不能为 0");
            let declared_delta = meta.duration_ms.abs_diff(duration_ms);
            assert!(
                declared_delta <= 250,
                "{id} 声明时长 {} ms 与期望 {duration_ms} ms 偏差过大",
                meta.duration_ms
            );

            let bytes = builtin_data(id).expect("内置数据");
            let mut decoder = decoder_for(bytes).expect("内置音频应可解码");
            assert!(decoder.next().is_some(), "{id} 应有采样");
            assert_eq!(decoder.sample_rate().get(), rate, "{id}");
            assert_eq!(decoder.channels().get(), channels, "{id}");
            if let Some(decoded) = decoder.total_duration() {
                let decoded_ms = decoded.as_millis() as u64;
                let delta = decoded_ms.abs_diff(meta.duration_ms);
                assert!(
                    delta <= 250,
                    "{id} 解码时长 {decoded_ms} ms 与元数据 {} ms 不一致",
                    meta.duration_ms
                );
            }
        }
    }

    #[test]
    fn mp3_assets_use_declared_duration_not_wav_parser() {
        for asset in BUILTIN_ASSETS
            .iter()
            .filter(|a| a.format == BuiltinFormat::Mp3)
        {
            // MP3 不是 RIFF/WAVE，WAV 头解析必须返回 0；元数据另取声明值。
            assert_eq!(wav_duration_ms(asset.bytes), 0, "{}", asset.file);
            assert!(
                asset.duration_ms() > 500,
                "{} 声明时长异常",
                asset.file
            );
        }
    }

    #[test]
    fn wav_duration_parser_reads_generated_files() {
        let classic = builtin_data("builtin:classic").unwrap();
        // classic.wav 为 3.6 秒。
        assert!((3_550..=3_650).contains(&wav_duration_ms(&classic)));
        assert_eq!(wav_duration_ms(b"not a wav"), 0);
    }

    #[test]
    fn builtin_ids_are_valid_and_unknown_is_not() {
        let dir = tempfile::tempdir().unwrap();
        assert!(is_valid_sound_id(dir.path(), "silent"));
        for id in BUILTIN_SOUND_IDS {
            assert!(is_valid_sound_id(dir.path(), id), "{id}");
        }
        assert!(!is_valid_sound_id(dir.path(), "builtin:nope"));
        assert!(!is_valid_sound_id(dir.path(), "custom:missing"));
        assert!(!is_valid_sound_id(dir.path(), ""));
    }

    #[test]
    fn import_rejects_unsupported_extension() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("note.txt");
        fs::write(&source, b"hello").unwrap();
        let err = validate_import(&source).unwrap_err();
        assert!(matches!(err, AudioError::ImportInvalid(_)));
        assert_eq!(
            err.code(),
            crate::config::model::ErrorCode::SoundImportInvalid
        );
    }

    #[test]
    fn import_rejects_oversized_file() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("huge.wav");
        let file = fs::File::create(&source).unwrap();
        file.set_len(MAX_IMPORT_BYTES + 1).unwrap();
        drop(file);
        let err = validate_import(&source).unwrap_err();
        assert!(matches!(err, AudioError::TooLarge { .. }));
        assert_eq!(err.code(), crate::config::model::ErrorCode::SoundTooLarge);
    }

    #[test]
    fn import_rejects_corrupt_audio() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("broken.wav");
        fs::write(&source, b"RIFF\x00\x00\x00\x00WAVEnotreallyaudio").unwrap();
        let err = validate_import(&source).unwrap_err();
        assert!(matches!(
            err,
            AudioError::DecodeFailed(_) | AudioError::ImportInvalid(_)
        ));
    }

    #[test]
    fn import_copies_valid_audio_and_returns_meta() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("my-bell.wav");
        fs::write(&source, wav_bytes("classic.wav")).unwrap();
        let sounds_dir = dir.path().join("sounds");

        let meta = import_into(&sounds_dir, &source).expect("导入应成功");
        assert!(meta.id.starts_with("custom:"));
        assert_eq!(meta.name, "my-bell");
        assert!(meta.duration_ms >= 3_500);
        match &meta.source {
            SoundSource::Custom { file } => {
                assert!(sounds_dir.join(file).is_file());
                assert!(is_safe_file_name(file));
            }
            other => panic!("来源应为 Custom：{other:?}"),
        }
        assert!(is_valid_sound_id(&sounds_dir, &meta.id));
        let resolved = resolve_audio(&sounds_dir, &meta.id).expect("自定义铃声应可解析");
        assert_eq!(&*resolved, wav_bytes("classic.wav").as_slice());
    }

    #[test]
    fn delete_removes_custom_file_and_rejects_builtin() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("bell.wav");
        fs::write(&source, wav_bytes("short.wav")).unwrap();
        let sounds_dir = dir.path().join("sounds");
        let meta = import_into(&sounds_dir, &source).unwrap();
        let file = match &meta.source {
            SoundSource::Custom { file } => file.clone(),
            _ => unreachable!(),
        };

        delete_file(&sounds_dir, &meta).expect("删除应成功");
        assert!(!sounds_dir.join(&file).exists());
        // 幂等：文件已不存在也返回成功。
        delete_file(&sounds_dir, &meta).expect("重复删除应成功");

        let builtin = &builtin_sounds()[0];
        let err = delete_file(&sounds_dir, builtin).unwrap_err();
        assert!(matches!(err, AudioError::SoundNotFound(_)));
    }

    #[test]
    fn import_cleans_up_temp_file_on_success() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("bell.wav");
        fs::write(&source, wav_bytes("short.wav")).unwrap();
        let sounds_dir = dir.path().join("sounds");
        import_into(&sounds_dir, &source).unwrap();
        let leftovers: Vec<_> = fs::read_dir(&sounds_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".part"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn find_usage_reports_default_and_period_references() {
        let mut config = AppConfig::default();
        config.sound.default_sound_id = "custom:a".to_owned();
        config.timetable.periods[0].start_sound_id = Some("custom:a".to_owned());
        config.timetable.periods[1].end_sound_id = Some("custom:a".to_owned());

        let usage = find_usage(&config, "custom:a");
        assert!(usage.is_default);
        assert!(usage.is_used());
        assert!(
            usage
                .used_by
                .contains(&"timetable.period-1.start".to_owned())
        );
        assert!(usage.used_by.contains(&"timetable.period-2.end".to_owned()));
        assert_eq!(usage.used_by.len(), 2);
    }

    #[test]
    fn find_usage_reports_interval_references() {
        let mut config = AppConfig::default();
        config.interval.start_sound_id = Some("custom:b".to_owned());
        config.interval.break_sound_id = Some("custom:b".to_owned());
        config.interval.resume_sound_id = Some("custom:b".to_owned());

        let usage = find_usage(&config, "custom:b");
        assert!(!usage.is_default);
        assert_eq!(
            usage.used_by,
            vec![
                "interval.start".to_owned(),
                "interval.break".to_owned(),
                "interval.resume".to_owned()
            ]
        );
    }

    #[test]
    fn find_usage_returns_empty_for_unused_sound() {
        let config = AppConfig::default();
        let usage = find_usage(&config, "custom:unused");
        assert!(!usage.is_used());
        assert!(usage.used_by.is_empty());
        assert!(!usage.is_default);
    }

    #[test]
    fn find_usage_covers_custom_period_ids() {
        let mut config = AppConfig::default();
        config.sound = SoundSettings::default();
        config.timetable.periods = vec![Period {
            id: "p-abc".to_owned(),
            name: "数学".to_owned(),
            start: "08:00".to_owned(),
            end: "08:45".to_owned(),
            start_sound_id: Some("custom:x".to_owned()),
            end_sound_id: None,
        }];
        let usage = find_usage(&config, "custom:x");
        assert_eq!(usage.used_by, vec!["timetable.p-abc.start".to_owned()]);
    }

    #[test]
    fn unsafe_file_names_are_rejected() {
        for name in ["..", ".", "a/b.wav", "a\\b.wav", "C:evil.wav", ""] {
            assert!(!is_safe_file_name(name), "{name} 不应通过");
        }
        assert!(is_safe_file_name("0b3c-uuid.mp3"));
    }
}
