//! 异步播放引擎。
//!
//! rodio 0.23 的 API 里，常驻的输出流是 [`MixerDeviceSink`]（旧版 `OutputStream`），
//! 每次打铃新建一个 [`Player`]（旧版 `Sink`）连接到它的 mixer。新铃声触发时先
//! `stop()` 上一段 `Player`，因此不会叠音。
//!
//! 播放线程是普通 `std::thread`，不进入 Tokio runtime。引擎对外的方法只做：
//! 参数校验、读取/解码校验、向线程发送命令。所有 `MixerDeviceSink` / `Player`
//! 的创建与销毁都发生在该线程内。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use chrono::Local;
use rodio::{ChannelCount, DeviceSinkBuilder, MixerDeviceSink, Player, Sample, SampleRate, Source};

use crate::config::model::{
    AppConfig, AppErrorPayload, ErrorCode, ErrorScope, PlayOptions, SoundMeta,
};

use super::AudioError;
use super::library;

/// `app://error` 的上报回调。S5 注册：把 payload emit 成 `app://error`。
pub type ErrorReporter = Arc<dyn Fn(AppErrorPayload) + Send + Sync + 'static>;

/// 同一错误码上报去重窗口（契约 5.4：60 秒内不刷屏）。
const REPORT_DEDUP: Duration = Duration::from_secs(60);

/// 播放线程轮询间隔：用于在音频自然播完后释放 `Player`。
const IDLE_POLL: Duration = Duration::from_millis(100);

/// 空等时长；有播放任务时用 [`IDLE_POLL`] 轮询。
const IDLE_WAIT: Duration = Duration::from_secs(3600);

/// 共享的错误上报状态：回调 + 每个错误码的最后上报时间。
struct ReportState {
    reporter: Mutex<Option<ErrorReporter>>,
    last_emitted: Mutex<HashMap<&'static str, Instant>>,
}

impl ReportState {
    fn new() -> Self {
        Self {
            reporter: Mutex::new(None),
            last_emitted: Mutex::new(HashMap::new()),
        }
    }

    fn set_reporter(&self, reporter: ErrorReporter) {
        *self
            .reporter
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(reporter);
    }

    /// 写日志并（去重后）上报 `app://error`。
    fn emit(&self, code: ErrorCode, message: impl Into<String>) {
        let message = message.into();
        log::error!("音频错误 [{}]：{}", code.as_str(), message);

        {
            let now = Instant::now();
            let mut last = self
                .last_emitted
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            last.retain(|_, at| now.duration_since(*at) < REPORT_DEDUP);
            if let Some(at) = last.get(code.as_str()).copied() {
                if now.duration_since(at) < REPORT_DEDUP {
                    return;
                }
            }
            last.insert(code.as_str(), now);
        }

        let callback = self
            .reporter
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(callback) = callback {
            let payload = AppErrorPayload {
                code,
                message,
                scope: ErrorScope::Audio,
                at: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
                event_key: None,
            };
            // 回调属于外部（S5/Tauri），异常不能拖垮音频线程。
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(payload)));
        }
    }
}

/// 一次播放请求。
struct PlayRequest {
    bytes: Arc<[u8]>,
    volume: u8,
    duration: Duration,
    fade: Duration,
}

enum AudioCommand {
    Play(PlayRequest),
    Stop,
    Shutdown,
}

/// 音频引擎。持有常驻播放线程与 `sounds/` 目录。
pub struct AudioEngine {
    sounds_dir: PathBuf,
    sender: Sender<AudioCommand>,
    reports: Arc<ReportState>,
    thread: Option<JoinHandle<()>>,
}

impl AudioEngine {
    /// `sounds_dir` 为 `%APPDATA%\com.classbell.app\sounds`。
    ///
    /// 只在此处创建目录并启动播放线程；输出流在第一次播放时惰性打开，
    /// 因此没有音频设备的测试环境也能构造引擎并做导入/引用检查。
    pub fn new(sounds_dir: PathBuf) -> Result<Self, AudioError> {
        std::fs::create_dir_all(&sounds_dir)?;
        let (sender, receiver) = mpsc::channel();
        let reports = Arc::new(ReportState::new());
        let thread_reports = Arc::clone(&reports);
        let thread = std::thread::Builder::new()
            .name("classbell-audio".to_owned())
            .spawn(move || run_audio_thread(receiver, thread_reports))
            .map_err(|err| AudioError::Device(format!("无法启动音频线程：{err}")))?;

        Ok(Self {
            sounds_dir,
            sender,
            reports,
            thread: Some(thread),
        })
    }

    /// 注册 `app://error` 上报回调；可重复调用覆盖旧回调。
    pub fn set_error_reporter(&self, reporter: ErrorReporter) {
        self.reports.set_reporter(reporter);
    }

    /// 正式打铃：新播放会停止上一段 `Player`。
    pub fn play_sound(&self, options: &PlayOptions) -> Result<(), AudioError> {
        self.start_playback(options)
    }

    /// 试听：与正式打铃共用同一播放路径。
    pub fn preview_sound(&self, options: &PlayOptions) -> Result<(), AudioError> {
        self.start_playback(options)
    }

    /// 立即停止当前音频（总开关关闭、退出、暂停）。
    pub fn stop_current(&self) {
        let _ = self.sender.send(AudioCommand::Stop);
    }

    /// 解码校验后复制到 `sounds_dir`，返回元数据；不修改配置。
    pub fn import_sound(&self, source: &Path) -> Result<SoundMeta, AudioError> {
        library::import_into(&self.sounds_dir, source)
    }

    /// 删除文件；调用前必须用 [`super::find_usage`] 检查引用。
    pub fn delete_sound(&self, sound: &SoundMeta) -> Result<(), AudioError> {
        library::delete_file(&self.sounds_dir, sound)
    }

    /// 删除前检查引用；被默认/课程/间隔使用时返回 [`AudioError::InUse`]。
    ///
    /// 契约的 `delete_sound` 拿不到配置，因此命令层应优先使用本方法，把当前
    /// `AppConfig` 传进来完成「先检查、再删除」。
    pub fn delete_sound_checked(
        &self,
        sound: &SoundMeta,
        config: &AppConfig,
    ) -> Result<(), AudioError> {
        let usage = super::find_usage(config, &sound.id);
        if usage.is_used() {
            return Err(AudioError::InUse { usage });
        }
        self.delete_sound(sound)
    }

    /// 内置铃声静态清单（与 `SoundMeta` 一致）。
    pub fn builtin_sounds() -> &'static [SoundMeta] {
        library::builtin_sounds()
    }

    /// id 是否对应内置或已导入的自定义铃声（`silent` 返回 true）。
    pub fn is_valid_sound_id(&self, id: &str) -> bool {
        library::is_valid_sound_id(&self.sounds_dir, id)
    }

    fn start_playback(&self, options: &PlayOptions) -> Result<(), AudioError> {
        validate_play_options(options)?;
        if options.sound_id == library::SILENT_SOUND_ID_KEY {
            return Ok(());
        }

        let bytes = self.resolve_for_play(&options.sound_id)?;
        let request = PlayRequest {
            bytes,
            volume: options.volume,
            duration: Duration::from_secs(u64::from(options.duration_sec)),
            fade: Duration::from_millis(u64::from(options.fade_out_ms)),
        };
        self.sender
            .send(AudioCommand::Play(request))
            .map_err(|_| AudioError::Device("音频线程已退出".to_owned()))
    }

    /// 解析可播放数据；自定义铃声丢失/损坏时回退到编译期默认铃声并上报错误。
    fn resolve_for_play(&self, id: &str) -> Result<Arc<[u8]>, AudioError> {
        let is_custom = id.starts_with(library::CUSTOM_PREFIX);
        match library::resolve_audio(&self.sounds_dir, id) {
            Ok(bytes) => {
                if is_custom {
                    if let Err(err) = library::validate_audio(&bytes) {
                        self.reports
                            .emit(err.code(), format!("自定义铃声损坏，已回退默认铃声：{err}"));
                        return self.fallback_bytes();
                    }
                }
                Ok(bytes)
            }
            Err(err) if is_custom => {
                self.reports.emit(
                    err.code(),
                    format!("自定义铃声不可用，已回退默认铃声：{err}"),
                );
                self.fallback_bytes()
            }
            Err(err) => Err(err),
        }
    }

    fn fallback_bytes(&self) -> Result<Arc<[u8]>, AudioError> {
        library::resolve_audio(&self.sounds_dir, library::fallback_sound_id())
            .map_err(|err| AudioError::DecodeFailed(format!("内置默认铃声不可用：{err}")))
    }
}

impl Drop for AudioEngine {
    fn drop(&mut self) {
        let _ = self.sender.send(AudioCommand::Shutdown);
        if let Some(thread) = self.thread.take() {
            // 播放线程收到 Shutdown 会立即停止当前音频并退出。
            let _ = thread.join();
        }
    }
}

// ---------------------------------------------------------------------------
// 参数校验
// ---------------------------------------------------------------------------

/// 校验契约范围：音量 0–100、时长 3–120 秒、淡出 0–2000 毫秒。
fn validate_play_options(options: &PlayOptions) -> Result<(), AudioError> {
    if options.sound_id.trim().is_empty() {
        return Err(AudioError::InvalidArgument("sound_id 不能为空".to_owned()));
    }
    if options.volume > 100 {
        return Err(AudioError::InvalidArgument(format!(
            "音量必须在 0–100，当前 {}",
            options.volume
        )));
    }
    if !(3..=120).contains(&options.duration_sec) {
        return Err(AudioError::InvalidArgument(format!(
            "打铃时长必须在 3–120 秒，当前 {}",
            options.duration_sec
        )));
    }
    if options.fade_out_ms > 2_000 {
        return Err(AudioError::InvalidArgument(format!(
            "淡出必须在 0–2000 毫秒，当前 {}",
            options.fade_out_ms
        )));
    }
    Ok(())
}

/// 音量 0–100 感知映射：`(v/100)^2`。
fn perceptual_volume(volume: u8) -> f32 {
    let normalized = f32::from(volume.min(100)) / 100.0;
    normalized * normalized
}

// ---------------------------------------------------------------------------
// 播放线程
// ---------------------------------------------------------------------------

fn run_audio_thread(receiver: Receiver<AudioCommand>, reports: Arc<ReportState>) {
    let device_failed = Arc::new(AtomicBool::new(false));
    let mut sink: Option<MixerDeviceSink> = None;
    let mut player: Option<Player> = None;

    loop {
        let timeout = if player.as_ref().is_some_and(|p| !p.empty()) {
            IDLE_POLL
        } else {
            IDLE_WAIT
        };

        match receiver.recv_timeout(timeout) {
            Ok(AudioCommand::Play(request)) => {
                // 新铃先停旧铃，禁止叠音。
                if let Some(previous) = player.take() {
                    previous.stop();
                }

                if !ensure_sink(&mut sink, &device_failed, &reports) {
                    reports.emit(
                        ErrorCode::AudioDeviceError,
                        "音频输出设备不可用，已改用系统提示音兜底",
                    );
                    system_beep_fallback();
                    continue;
                }

                let sink_ref = sink.as_ref().expect("sink 已在 ensure_sink 中就绪");
                match build_source(&request) {
                    Ok(source) => {
                        let next = Player::connect_new(sink_ref.mixer());
                        next.set_volume(perceptual_volume(request.volume));
                        next.append(source);
                        player = Some(next);
                    }
                    Err(err) => {
                        reports.emit(err.code(), format!("铃声解码失败：{err}"));
                        system_beep_fallback();
                    }
                }
            }
            Ok(AudioCommand::Stop) => {
                if let Some(current) = player.take() {
                    current.stop();
                }
            }
            Ok(AudioCommand::Shutdown) => {
                if let Some(current) = player.take() {
                    current.stop();
                }
                break;
            }
            Err(RecvTimeoutError::Timeout) => {
                if player.as_ref().is_some_and(|p| p.empty()) {
                    player = None;
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }

    if let Some(current) = player.take() {
        current.stop();
    }
}

/// 确保输出流可用：已有流且没有错误回调时直接复用；否则重建并重试一次。
fn ensure_sink(
    sink: &mut Option<MixerDeviceSink>,
    device_failed: &Arc<AtomicBool>,
    reports: &Arc<ReportState>,
) -> bool {
    if sink.is_some() && !device_failed.swap(false, Ordering::SeqCst) {
        return true;
    }

    // 设备切换/拔出：旧流已失效，丢弃后重建。
    *sink = None;
    for attempt in 1..=2 {
        match open_sink(Arc::clone(device_failed), Arc::clone(reports)) {
            Ok(mut opened) => {
                opened.log_on_drop(false);
                *sink = Some(opened);
                return true;
            }
            Err(err) => {
                log::error!("打开音频输出流失败（第 {attempt} 次）：{err}");
                if attempt == 2 {
                    reports.emit(
                        ErrorCode::AudioDeviceError,
                        format!("无法打开音频输出流：{err}"),
                    );
                }
            }
        }
    }
    false
}

/// 打开默认输出流，并安装错误回调：流在播放中出错时标记失效，下次播放重建。
fn open_sink(
    device_failed: Arc<AtomicBool>,
    reports: Arc<ReportState>,
) -> Result<MixerDeviceSink, String> {
    DeviceSinkBuilder::from_default_device()
        .map_err(|err| err.to_string())?
        .with_error_callback(move |err| {
            device_failed.store(true, Ordering::SeqCst);
            reports.emit(
                ErrorCode::AudioDeviceError,
                format!("音频输出流错误：{err}"),
            );
        })
        .open_sink_or_fallback()
        .map_err(|err| err.to_string())
}

/// 系统提示音兜底（Windows：`MessageBeep`）。
fn system_beep_fallback() {
    #[cfg(windows)]
    {
        // MB_ALERT / simple beep；调用失败也无所谓。
        #[link(name = "user32")]
        unsafe extern "system" {
            fn MessageBeep(u_type: u32) -> i32;
        }
        // SAFETY: MessageBeep 只播放系统提示音，线程安全且无内存副作用。
        unsafe {
            MessageBeep(0xFFFF_FFFF);
        }
    }
    #[cfg(not(windows))]
    {
        log::warn!("当前平台没有系统提示音兜底");
    }
}

/// 根据时长决定循环还是截断，并在尾部加淡出。
fn build_source(
    request: &PlayRequest,
) -> Result<Box<dyn Source<Item = Sample> + Send>, AudioError> {
    // 先探测时长：短音频循环，长音频直接截断。unknown 时按长音频处理。
    let probe = library::decoder_for(Arc::clone(&request.bytes))?;
    let known_duration = probe.total_duration();
    let should_repeat = known_duration.is_some_and(|duration| duration < request.duration);
    drop(probe);

    let decoder = library::decoder_for(Arc::clone(&request.bytes))?;
    let rate = decoder.sample_rate().get();
    let channels = decoder.channels().get();

    let source: Box<dyn Source<Item = Sample> + Send> = if should_repeat {
        Box::new(FadeTail::new(
            decoder.repeat_infinite(),
            request.duration,
            request.fade,
            rate,
            channels,
        ))
    } else {
        Box::new(FadeTail::new(
            decoder,
            request.duration,
            request.fade,
            rate,
            channels,
        ))
    };
    Ok(source)
}

/// 截断到指定播放时长，并在最后 `fade` 时间内线性淡出。
struct FadeTail<S> {
    inner: S,
    total_samples: u64,
    fade_samples: u64,
    position: u64,
    rate: u32,
    channels: u16,
}

impl<S: Source> FadeTail<S> {
    fn new(inner: S, duration: Duration, fade: Duration, rate: u32, channels: u16) -> Self {
        let frames = duration.as_nanos().saturating_mul(u128::from(rate)) / 1_000_000_000;
        let total_samples = (frames as u64).saturating_mul(u64::from(channels));
        let fade_frames = fade.as_nanos().saturating_mul(u128::from(rate)) / 1_000_000_000;
        let fade_samples = (fade_frames as u64)
            .saturating_mul(u64::from(channels))
            .min(total_samples);
        Self {
            inner,
            total_samples,
            fade_samples,
            position: 0,
            rate,
            channels,
        }
    }
}

impl<S: Source> Iterator for FadeTail<S> {
    type Item = Sample;

    fn next(&mut self) -> Option<Sample> {
        if self.position >= self.total_samples {
            return None;
        }
        let sample = self.inner.next()?;
        let gain = if self.fade_samples == 0 {
            1.0
        } else {
            let fade_start = self.total_samples - self.fade_samples;
            if self.position >= fade_start {
                let remaining = (self.total_samples - self.position) as f32;
                (remaining / self.fade_samples as f32).clamp(0.0, 1.0)
            } else {
                1.0
            }
        };
        self.position += 1;
        Some(sample * gain)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        let remaining = self.total_samples.saturating_sub(self.position);
        (0, Some(remaining as usize))
    }
}

impl<S: Source> Source for FadeTail<S> {
    fn current_span_len(&self) -> Option<usize> {
        let remaining = self.total_samples.saturating_sub(self.position) as usize;
        match self.inner.current_span_len() {
            Some(span) => Some(span.min(remaining)),
            None => Some(remaining),
        }
    }

    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }

    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        let denominator = u64::from(self.rate) * u64::from(self.channels);
        if denominator == 0 {
            return None;
        }
        Some(Duration::from_secs_f64(
            self.total_samples as f64 / denominator as f64,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::SoundUsage;
    use crate::config::model::{DEFAULT_SOUND_ID, SoundSettings};

    fn options(sound_id: &str) -> PlayOptions {
        PlayOptions {
            sound_id: sound_id.to_owned(),
            volume: 70,
            duration_sec: 8,
            fade_out_ms: 1000,
        }
    }

    #[test]
    fn engine_is_send_and_sync_for_tauri_state() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<AudioEngine>();
        assert_send_sync::<AudioError>();
        assert_send_sync::<ErrorReporter>();
    }

    #[test]
    fn perceptual_volume_is_squared() {
        assert!((perceptual_volume(0) - 0.0).abs() < f32::EPSILON);
        assert!((perceptual_volume(50) - 0.25).abs() < f32::EPSILON);
        assert!((perceptual_volume(70) - 0.49).abs() < 1e-6);
        assert!((perceptual_volume(100) - 1.0).abs() < f32::EPSILON);
        // 越界按 100 处理，不放大。
        assert!((perceptual_volume(200) - 1.0).abs() < f32::EPSILON);
    }

    #[test]
    fn play_options_validate_contract_ranges() {
        assert!(validate_play_options(&options("builtin:classic")).is_ok());

        let mut bad = options("builtin:classic");
        bad.volume = 101;
        assert!(matches!(
            validate_play_options(&bad),
            Err(AudioError::InvalidArgument(_))
        ));

        let mut bad = options("builtin:classic");
        bad.duration_sec = 2;
        assert!(validate_play_options(&bad).is_err());
        bad.duration_sec = 121;
        assert!(validate_play_options(&bad).is_err());
        bad.duration_sec = 120;
        assert!(validate_play_options(&bad).is_ok());

        let mut bad = options("builtin:classic");
        bad.fade_out_ms = 2_001;
        assert!(validate_play_options(&bad).is_err());

        let mut bad = options("   ");
        assert!(validate_play_options(&bad).is_err());
        bad.sound_id = "silent".to_owned();
        assert!(validate_play_options(&bad).is_ok());
    }

    #[test]
    fn silent_play_is_a_no_op() {
        let dir = tempfile::tempdir().unwrap();
        let engine = AudioEngine::new(dir.path().join("sounds")).unwrap();
        assert!(engine.play_sound(&options("silent")).is_ok());
        assert!(engine.preview_sound(&options("silent")).is_ok());
        engine.stop_current();
    }

    #[test]
    fn invalid_options_fail_before_touching_audio_thread() {
        let dir = tempfile::tempdir().unwrap();
        let engine = AudioEngine::new(dir.path().join("sounds")).unwrap();
        let mut bad = options("builtin:classic");
        bad.volume = 200;
        let err = engine.play_sound(&bad).unwrap_err();
        assert!(matches!(err, AudioError::InvalidArgument(_)));
        assert_eq!(err.code(), ErrorCode::InvalidArgument);
    }

    #[test]
    fn missing_custom_sound_falls_back_to_builtin_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let engine = AudioEngine::new(dir.path().join("sounds")).unwrap();
        let bytes = engine
            .resolve_for_play("custom:does-not-exist")
            .expect("应回退到内置默认铃声");
        assert_eq!(
            &*bytes,
            &*library::builtin_data(DEFAULT_SOUND_ID).expect("内置默认铃声")
        );
    }

    #[test]
    fn unknown_builtin_id_is_not_silently_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let engine = AudioEngine::new(dir.path().join("sounds")).unwrap();
        let err = engine
            .resolve_for_play("builtin:not-real")
            .expect_err("未知内置 id 应报错");
        assert!(matches!(err, AudioError::SoundNotFound(_)));
        assert_eq!(err.code(), ErrorCode::SoundNotFound);
    }

    #[test]
    fn checked_delete_refuses_default_and_period_usage() {
        let dir = tempfile::tempdir().unwrap();
        let engine = AudioEngine::new(dir.path().join("sounds")).unwrap();

        // 先导入一个自定义铃声。
        let source = dir.path().join("bell.wav");
        let wav =
            std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/sounds/short.wav"))
                .unwrap();
        std::fs::write(&source, wav).unwrap();
        let meta = engine.import_sound(&source).unwrap();

        let mut config = AppConfig::default();
        config.sound = SoundSettings {
            default_sound_id: meta.id.clone(),
            ..SoundSettings::default()
        };
        let err = engine.delete_sound_checked(&meta, &config).unwrap_err();
        match err {
            AudioError::InUse { usage } => {
                assert!(usage.is_default);
                assert!(usage.used_by.is_empty());
            }
            other => panic!("应为 sound_in_use：{other:?}"),
        }
        assert_eq!(
            AudioError::InUse {
                usage: SoundUsage::default()
            }
            .code(),
            ErrorCode::SoundInUse
        );

        // 不引用时可以删除，且文件被移除。
        let clean = AppConfig::default();
        engine.delete_sound_checked(&meta, &clean).unwrap();
        assert!(!engine.is_valid_sound_id(&meta.id));
    }

    #[test]
    fn builtin_metadata_is_available_without_device() {
        let dir = tempfile::tempdir().unwrap();
        let engine = AudioEngine::new(dir.path().join("sounds")).unwrap();
        assert_eq!(AudioEngine::builtin_sounds().len(), 7);
        assert!(engine.is_valid_sound_id("builtin:classic"));
        assert!(engine.is_valid_sound_id("silent"));
        assert!(!engine.is_valid_sound_id("custom:missing"));
    }

    #[test]
    fn missing_or_corrupt_custom_sound_reports_and_falls_back() {
        let dir = tempfile::tempdir().unwrap();
        let sounds_dir = dir.path().join("sounds");
        let engine = AudioEngine::new(sounds_dir.clone()).unwrap();

        let received: Arc<Mutex<Vec<AppErrorPayload>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&received);
        engine.set_error_reporter(Arc::new(move |payload| {
            sink.lock().unwrap().push(payload);
        }));

        // 文件缺失。
        let fallback = engine.resolve_for_play("custom:missing").unwrap();
        assert_eq!(
            &*fallback,
            &*library::builtin_data(DEFAULT_SOUND_ID).unwrap()
        );

        // 文件存在但内容损坏。
        std::fs::write(sounds_dir.join("broken-uuid.wav"), b"not audio").unwrap();
        let fallback = engine.resolve_for_play("custom:broken-uuid").unwrap();
        assert_eq!(
            &*fallback,
            &*library::builtin_data(DEFAULT_SOUND_ID).unwrap()
        );

        let payloads = received.lock().unwrap();
        assert_eq!(payloads.len(), 2, "{payloads:?}");
        assert_eq!(payloads[0].scope, ErrorScope::Audio);
        assert_eq!(payloads[0].code, ErrorCode::SoundNotFound);
        assert_eq!(payloads[1].code, ErrorCode::SoundDecodeFailed);
    }

    #[test]
    fn reporter_errors_are_deduplicated_by_code() {
        let dir = tempfile::tempdir().unwrap();
        let engine = AudioEngine::new(dir.path().join("sounds")).unwrap();
        let count = Arc::new(Mutex::new(0u32));
        let sink = Arc::clone(&count);
        engine.set_error_reporter(Arc::new(move |_| {
            *sink.lock().unwrap() += 1;
        }));

        engine.reports.emit(ErrorCode::AudioDeviceError, "第一次");
        engine.reports.emit(ErrorCode::AudioDeviceError, "第二次");
        assert_eq!(*count.lock().unwrap(), 1);
    }

    #[test]
    #[ignore = "需要音频输出设备；手动运行 cargo test -- --ignored --nocapture playback_smoke"]
    fn playback_smoke_stops_previous_bell() {
        let dir = tempfile::tempdir().unwrap();
        let engine = AudioEngine::new(dir.path().join("sounds")).unwrap();

        let mut first = options("builtin:classic");
        first.duration_sec = 3;
        first.fade_out_ms = 200;
        engine.play_sound(&first).expect("第一段应能播放");

        std::thread::sleep(Duration::from_millis(600));

        // 播放中触发新铃：应停止上一段，只听到电子提示音。
        let mut second = options("builtin:electronic");
        second.duration_sec = 3;
        second.fade_out_ms = 200;
        engine.play_sound(&second).expect("第二段应能播放");

        std::thread::sleep(Duration::from_millis(600));
        engine.stop_current();
    }

    /// S2-a7 手工试听：在真实输出设备上依次播放全部 7 个内置铃声（含 2 个 MP3），
    /// 确认解码/播放无错误。需要音频设备，默认忽略。
    #[test]
    #[ignore = "需要音频输出设备；手动运行 cargo test -- --ignored --nocapture user_mp3"]
    fn playback_smoke_plays_user_mp3_bells() {
        let dir = tempfile::tempdir().unwrap();
        let engine = AudioEngine::new(dir.path().join("sounds")).unwrap();
        let errors: Arc<Mutex<Vec<AppErrorPayload>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&errors);
        engine.set_error_reporter(Arc::new(move |payload| {
            sink.lock().unwrap().push(payload);
        }));

        for meta in AudioEngine::builtin_sounds() {
            let is_mp3 = matches!(
                meta.id.as_str(),
                "builtin:bell-7054" | "builtin:festive-chime"
            );
            // 两个 MP3 接近完整播放，其余 WAV 各 700ms。
            let (duration_sec, wait_ms) = if is_mp3 {
                ((meta.duration_ms / 1000) as u8, meta.duration_ms + 200)
            } else {
                (3, 700)
            };
            let mut opts = options(&meta.id);
            opts.duration_sec = duration_sec;
            opts.fade_out_ms = 200;
            engine
                .play_sound(&opts)
                .unwrap_or_else(|err| panic!("{} 应能播放：{err}", meta.id));
            std::thread::sleep(Duration::from_millis(wait_ms));
        }
        engine.stop_current();
        std::thread::sleep(Duration::from_millis(100));

        let errors = errors.lock().unwrap();
        assert!(errors.is_empty(), "播放过程不应上报错误：{errors:?}");
    }

    #[test]
    fn fade_tail_truncates_and_ends_silence() {
        // 用 1kHz 方波源验证：8 秒请求 + 末尾淡出后，源恰好结束。
        let source = rodio::source::SineWave::new(1000.0);
        let mut tail = FadeTail::new(
            source,
            Duration::from_millis(300),
            Duration::from_millis(100),
            48_000,
            1,
        );
        let total = 48_000u64 * 300 / 1000;
        let samples: Vec<f32> = (&mut tail).take((total + 1000) as usize).collect();
        assert_eq!(samples.len() as u64, total);
        // 尾部 100ms 应逐渐变轻，最后一帧接近 0。
        let last = samples.last().copied().unwrap().abs();
        assert!(last < 0.05, "尾部应已淡出，实际 {last}");
    }
}
