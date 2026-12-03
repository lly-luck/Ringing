/**
 * 铃声库（S6-a4）。
 *
 * 页面结构：
 * - 左侧：内置铃声卡片（后端 `get_builtin_sounds` 动态渲染 + 静音选项）、
 *   自定义铃声卡片（导入 / 试听 / 删除 / 设为默认）；
 * - 右侧：全局音频设置（主音量、打铃时长、淡出）与试听/保存；
 * - 删除前检查默认/课程/间隔引用；被引用时展示可操作提示，不修改配置；
 * - 导入失败（格式/大小/解码）给出可操作提示；后端失败不落盘；
 * - 自定义铃声丢失/损坏时，读取后端 `app://error` 回退事件，每次会话只提示一次。
 *
 * 数据流：
 * - 内置清单来自 `ipc.getBuiltinSounds()`，自定义来自 `config.sound.sounds`；
 * - 全局设置使用本地草稿，保存时 `saveConfig`，成功后 store 更新；
 * - 导入/删除由后端写配置并发送 `config://changed`，前端以事件刷新为准；
 * - 试听与正式打铃共用后端播放路径；淡出由后端读取已保存配置。
 */

import {
  AudioMutedOutlined,
  DeleteOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SaveOutlined,
  SoundOutlined,
  UploadOutlined,
} from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Divider,
  InputNumber,
  Modal,
  Slider,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router-dom";

import { ConfirmDialog, EmptyState, FormFieldError, PageHeader } from "../../components";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import {
  chineseErrorMessage,
  ipc,
  isTauriRuntime,
  normalizeError,
} from "../../lib/ipc";
import { SILENT_SOUND_ID, type SoundMeta } from "../../lib/types";
import { useAppStore } from "../../stores/app";
import "./sounds.css";
import {
  audioSettingsEqual,
  audioSettingsFromConfig,
  audioSettingsIssueFor,
  clampAudioSettings,
  DEFAULT_AUDIO_SETTINGS,
  describeImportFailure,
  fallbackNoticeText,
  fadeMsToSeconds,
  fadeSecondsToMs,
  findInvalidSoundReferences,
  findSoundReferences,
  formatFadeSeconds,
  formatSoundDuration,
  isFallbackError,
  MAX_IMPORT_MB,
  referenceRoutes,
  soundDisplayName,
  validateAudioSettings,
  type AudioSettingsDraft,
  type AudioSettingsIssue,
  type AudioSettingField,
  type ImportFailure,
  type SoundReference,
} from "./soundsModel";

/** 已在本会话提示过的回退错误；后端 60 秒内也会按错误码去重。 */
const reportedFallbackMessages = new Set<string>();

// ---------------------------------------------------------------------------
// 子组件
// ---------------------------------------------------------------------------

type SoundKind = "builtin" | "custom" | "silent";

interface SoundCardProps {
  id: string;
  name: string;
  kind: SoundKind;
  durationMs: number;
  isDefault: boolean;
  previewing: boolean;
  disabled: boolean;
  onPreview?: () => void;
  onSetDefault: () => void;
  onDelete?: () => void;
}

function SoundCard({
  name,
  kind,
  durationMs,
  isDefault,
  previewing,
  disabled,
  onPreview,
  onSetDefault,
  onDelete,
}: SoundCardProps) {
  const meta =
    kind === "silent"
      ? "只发通知 / 全屏提醒，不播放音频"
      : `${kind === "builtin" ? "内置铃声" : "自定义"} · ${formatSoundDuration(durationMs)}`;
  return (
    <div className={`sound-card${isDefault ? " sound-card-default" : ""}`}>
      <div className="sound-card-head">
        <span className="sound-card-icon" aria-hidden>
          {kind === "silent" ? <AudioMutedOutlined /> : <SoundOutlined />}
        </span>
        <div className="sound-card-title">
          <Typography.Text strong ellipsis={{ tooltip: name }} className="sound-card-name">
            {name}
          </Typography.Text>
          <span className="sound-card-meta">{meta}</span>
        </div>
        {isDefault ? <Tag color="green">默认</Tag> : null}
      </div>
      <div className="sound-card-actions">
        {kind !== "silent" ? (
          <Button
            size="small"
            icon={previewing ? <SoundOutlined /> : <PlayCircleOutlined />}
            aria-label={`试听${name}`}
            disabled={disabled}
            className={previewing ? "sound-previewing" : undefined}
            onClick={onPreview}
          >
            {previewing ? "试听中" : "试听"}
          </Button>
        ) : null}
        <Button
          size="small"
          type={isDefault ? "default" : "primary"}
          aria-label={`将${name}设为默认`}
          disabled={disabled || isDefault}
          onClick={onSetDefault}
        >
          {isDefault ? "当前默认" : "设为默认"}
        </Button>
        {kind === "custom" ? (
          <Tooltip title="删除铃声">
            <Button
              size="small"
              type="text"
              danger
              icon={<DeleteOutlined />}
              aria-label={`删除${name}`}
              disabled={disabled}
              onClick={onDelete}
            />
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
}

interface AudioSettingRowProps {
  label: string;
  hint: string;
  slider: ReactNode;
  input: ReactNode;
  issue?: AudioSettingsIssue;
}

function AudioSettingRow({ label, hint, slider, input, issue }: AudioSettingRowProps) {
  return (
    <div className="sounds-setting-field">
      <div className="sounds-setting-head">
        <Typography.Text strong>{label}</Typography.Text>
        <Typography.Text type="secondary" className="sounds-setting-hint-inline">
          {hint}
        </Typography.Text>
      </div>
      <div className="sounds-setting-control">
        {slider}
        {input}
      </div>
      <FormFieldError message={issue?.message} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 页面
// ---------------------------------------------------------------------------

export function SoundsPage() {
  const { message } = AntdApp.useApp();
  const navigate = useNavigate();
  const config = useAppStore((state) => state.config);
  const lastError = useAppStore((state) => state.lastError);
  const saveConfig = useAppStore((state) => state.saveConfig);

  const importAction = useAsyncAction("sounds-import");
  const previewAction = useAsyncAction("sounds-preview");
  const saveAction = useAsyncAction("sounds-save");
  const defaultAction = useAsyncAction("sounds-default");
  const deleteAction = useAsyncAction("sounds-delete");

  const [builtins, setBuiltins] = useState<SoundMeta[]>([]);
  const [builtinLoading, setBuiltinLoading] = useState(true);
  const [builtinLoaded, setBuiltinLoaded] = useState(false);
  const [builtinError, setBuiltinError] = useState<string | null>(null);

  const [draft, setDraft] = useState<AudioSettingsDraft>(() =>
    config ? audioSettingsFromConfig(config) : { ...DEFAULT_AUDIO_SETTINGS },
  );
  const [backendError, setBackendError] = useState<string | null>(null);
  const [importFailure, setImportFailure] = useState<ImportFailure | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SoundMeta | null>(null);
  const [blockedDelete, setBlockedDelete] = useState<{
    sound: SoundMeta;
    references: SoundReference[];
    backendMessage?: string;
  } | null>(null);

  const previewTimer = useRef<number | null>(null);
  const lastSavedAudio = useRef<AudioSettingsDraft | null>(
    config ? audioSettingsFromConfig(config) : null,
  );

  const savedAudio = useMemo<AudioSettingsDraft | null>(
    () =>
      config
        ? {
            master_volume: config.sound.master_volume,
            ring_duration_sec: config.sound.ring_duration_sec,
            fade_out_ms: config.sound.fade_out_ms,
          }
        : null,
    // 只依赖三个基础字段，避免每秒 tick 都重置草稿。
    [config?.sound.master_volume, config?.sound.ring_duration_sec, config?.sound.fade_out_ms],
  );

  // 外部（设置页/导入/默认选择）修改了已保存的音频设置：没有本地未保存改动时同步草稿。
  useEffect(() => {
    const previous = lastSavedAudio.current;
    lastSavedAudio.current = savedAudio;
    if (!savedAudio) {
      return;
    }
    setDraft((current) => {
      if (!previous) {
        return savedAudio;
      }
      return audioSettingsEqual(current, previous) ? savedAudio : current;
    });
  }, [savedAudio]);

  const loadBuiltins = useCallback(async () => {
    setBuiltinLoading(true);
    setBuiltinError(null);
    if (!isTauriRuntime()) {
      setBuiltinLoaded(false);
      setBuiltinLoading(false);
      setBuiltinError(
        "未连接 Tauri 后端，无法加载内置铃声清单；仍可管理已有自定义铃声与静音。",
      );
      return;
    }
    try {
      const sounds = await ipc.getBuiltinSounds();
      setBuiltins(sounds);
      setBuiltinLoaded(true);
    } catch (error) {
      setBuiltinLoaded(false);
      setBuiltinError(`内置铃声清单加载失败：${chineseErrorMessage(error)}`);
    } finally {
      setBuiltinLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBuiltins();
  }, [loadBuiltins]);

  // 卸载时清除试听状态计时器。
  useEffect(
    () => () => {
      if (previewTimer.current !== null) {
        window.clearTimeout(previewTimer.current);
      }
    },
    [],
  );

  // 自定义铃声丢失/损坏：后端在播放时回退默认铃声并发送 app://error。
  // 同一错误信息在一次会话内只提示一次。
  useEffect(() => {
    if (!lastError || !isFallbackError(lastError)) {
      return;
    }
    const text = fallbackNoticeText(lastError);
    if (reportedFallbackMessages.has(text)) {
      return;
    }
    reportedFallbackMessages.add(text);
    setFallbackNotice(text);
  }, [lastError]);

  const customSounds = config?.sound.sounds ?? [];
  const defaultSoundId = config?.sound.default_sound_id ?? "";
  const dirty = savedAudio ? !audioSettingsEqual(draft, savedAudio) : false;
  const settingsIssues = useMemo(() => validateAudioSettings(draft), [draft]);

  const knownSoundIds = useMemo(
    () =>
      new Set<string>([
        ...builtins.map((sound) => sound.id),
        ...customSounds.map((sound) => sound.id),
        SILENT_SOUND_ID,
      ]),
    [builtins, customSounds],
  );

  const invalidReferences = useMemo(
    () =>
      config && builtinLoaded
        ? findInvalidSoundReferences(config, knownSoundIds)
        : null,
    [builtinLoaded, config, knownSoundIds],
  );
  const defaultInvalid = invalidReferences?.defaultInvalid ?? null;
  const invalidRefs = invalidReferences?.references ?? [];
  const invalidPreview = invalidRefs.slice(0, 5);
  const invalidHasTimetable = invalidRefs.some((ref) => ref.route === "/timetable");
  const invalidHasInterval = invalidRefs.some((ref) => ref.route === "/interval");

  const defaultSound = [...builtins, ...customSounds].find(
    (sound) => sound.id === defaultSoundId,
  );
  const defaultLabel =
    defaultSoundId === SILENT_SOUND_ID
      ? "静音（只发通知 / 全屏）"
      : defaultSound
        ? soundDisplayName(defaultSound)
        : !builtinLoaded && defaultSoundId
          ? defaultSoundId
          : defaultSoundId
            ? `${defaultSoundId}（已失效）`
            : "未设置";

  const soundNameById = (soundId: string): string => {
    if (soundId === SILENT_SOUND_ID) {
      return "静音";
    }
    const sound = [...builtins, ...customSounds].find((item) => item.id === soundId);
    return sound ? soundDisplayName(sound) : soundId;
  };

  const updateDraft = (patch: Partial<AudioSettingsDraft>) => {
    setBackendError(null);
    setDraft((previous) => ({ ...previous, ...patch }));
  };

  const updateNumber = (field: AudioSettingField, value: number | null) => {
    if (value === null) {
      return;
    }
    updateDraft({ [field]: value } as Partial<AudioSettingsDraft>);
  };

  const ensurePreviewable = (): boolean => {
    if (!isTauriRuntime()) {
      message.error("试听需要在桌面应用中完成。");
      return false;
    }
    if (settingsIssues.length > 0) {
      message.error("请先修正音频设置的数值范围，再试听。");
      return false;
    }
    return true;
  };

  const handlePreview = async (soundId: string) => {
    if (!ensurePreviewable()) {
      return;
    }
    const settings = clampAudioSettings(draft);
    const started = await previewAction.run(() =>
      ipc.previewSound({
        sound_id: soundId,
        volume: settings.master_volume,
        duration_sec: settings.ring_duration_sec,
      }),
    );
    if (started === undefined) {
      return;
    }
    setPreviewingId(soundId);
    if (previewTimer.current !== null) {
      window.clearTimeout(previewTimer.current);
    }
    previewTimer.current = window.setTimeout(
      () => setPreviewingId(null),
      Math.max(1, settings.ring_duration_sec) * 1000,
    );
  };

  const handleImport = async () => {
    if (!isTauriRuntime()) {
      message.error("导入铃声需要在桌面应用中完成。");
      return;
    }
    setImportFailure(null);
    const result = await importAction.run(async () => {
      try {
        return await ipc.importSound();
      } catch (error) {
        const normalized = normalizeError(error);
        setImportFailure(describeImportFailure(normalized));
        throw error;
      }
    });
    if (result) {
      message.success(`已导入「${soundDisplayName(result)}」，可在自定义铃声中使用。`);
    }
  };

  const handleSave = async () => {
    setBackendError(null);
    if (settingsIssues.length > 0) {
      message.error("音频设置超出允许范围，请先修正。");
      return;
    }
    const latest = useAppStore.getState().config;
    if (!latest) {
      message.error("配置尚未加载，请稍后重试。");
      return;
    }
    const normalized = clampAudioSettings(draft);
    const saved = await saveAction.run(async () => {
      try {
        return await saveConfig({
          ...latest,
          sound: { ...latest.sound, ...normalized },
        });
      } catch (error) {
        setBackendError(chineseErrorMessage(error));
        throw error;
      }
    });
    if (saved) {
      setDraft(audioSettingsFromConfig(saved));
      message.success("音频设置已保存，正式打铃将使用新参数。");
    }
  };

  const handleSetDefault = async (soundId: string) => {
    setBackendError(null);
    if (settingsIssues.length > 0) {
      message.error("音频设置超出允许范围，请先修正再设为默认。");
      return;
    }
    const latest = useAppStore.getState().config;
    if (!latest) {
      message.error("配置尚未加载，请稍后重试。");
      return;
    }
    const normalized = clampAudioSettings(draft);
    const wasDirty = dirty;
    const saved = await defaultAction.run(async () => {
      try {
        return await saveConfig({
          ...latest,
          sound: {
            ...latest.sound,
            ...normalized,
            default_sound_id: soundId,
          },
        });
      } catch (error) {
        setBackendError(chineseErrorMessage(error));
        throw error;
      }
    });
    if (saved) {
      setDraft(audioSettingsFromConfig(saved));
      message.success(
        soundId === SILENT_SOUND_ID
          ? `已将默认铃声设为静音${wasDirty ? "，音频设置已一并保存" : ""}。`
          : `已将「${soundNameById(soundId)}」设为默认铃声${wasDirty ? "，音频设置已一并保存" : ""}。`,
      );
    }
  };

  const requestDelete = (sound: SoundMeta) => {
    const latest = useAppStore.getState().config;
    if (!latest) {
      return;
    }
    const references = findSoundReferences(latest, sound.id);
    if (references.length > 0) {
      setBlockedDelete({ sound, references });
      return;
    }
    setDeleteTarget(sound);
  };

  const handleDelete = async () => {
    const target = deleteTarget;
    if (!target) {
      return;
    }
    const result = await deleteAction.run(async () => {
      try {
        await ipc.deleteSound(target.id);
        return "deleted" as const;
      } catch (error) {
        const normalized = normalizeError(error);
        if (normalized.code === "sound_in_use") {
          const latest = useAppStore.getState().config;
          setBlockedDelete({
            sound: target,
            references: latest ? findSoundReferences(latest, target.id) : [],
            backendMessage: normalized.message,
          });
          return "in_use" as const;
        }
        throw error;
      }
    });
    if (result === "deleted") {
      setDeleteTarget(null);
      if (previewingId === target.id) {
        setPreviewingId(null);
      }
      message.success(`已删除「${soundDisplayName(target)}」。`);
    } else if (result === "in_use") {
      setDeleteTarget(null);
    }
  };

  const navigateFromBlocked = (route: "/timetable" | "/interval") => {
    setBlockedDelete(null);
    navigate(route);
  };

  if (!config) {
    return null;
  }

  const blockedRoutes = blockedDelete ? referenceRoutes(blockedDelete.references) : [];
  const blockedHasTimetable = blockedRoutes.includes("/timetable");
  const blockedHasInterval = blockedRoutes.includes("/interval");

  const settingsDisabled = saveAction.pending || defaultAction.pending;
  const volumeIssue = audioSettingsIssueFor(settingsIssues, "master_volume");
  const durationIssue = audioSettingsIssueFor(settingsIssues, "ring_duration_sec");
  const fadeIssue = audioSettingsIssueFor(settingsIssues, "fade_out_ms");
  const previewDefaultDisabled =
    defaultInvalid !== null || defaultSoundId === SILENT_SOUND_ID;
  const previewDefaultReason = defaultInvalid
    ? "默认铃声已失效，请先重新选择默认铃声"
    : defaultSoundId === SILENT_SOUND_ID
      ? "当前默认铃声为静音，试听不会发声"
      : undefined;

  return (
    <div className="sounds-page-root">
      <PageHeader
        title="铃声"
        description="内置与自定义铃声可试听、设为默认；删除前会检查课程与间隔的引用，避免打铃失效。"
        icon={<SoundOutlined />}
        extra={
          <Space wrap>
            <Tag color={dirty ? "warning" : "success"}>
              {dirty ? "有未保存的音频设置" : "音频设置已保存"}
            </Tag>
            <Button
              type="primary"
              icon={<UploadOutlined />}
              aria-label="导入铃声"
              loading={importAction.pending}
              onClick={() => void handleImport()}
            >
              {importAction.pending ? "导入中…" : "导入铃声"}
            </Button>
          </Space>
        }
      />

      {fallbackNotice ? (
        <Alert
          type="warning"
          showIcon
          closable
          className="sounds-alert"
          message="自定义铃声不可用，已回退到默认铃声"
          description={
            <span>
              {fallbackNotice}
              <br />
              请重新导入该文件，或删除对应的自定义铃声条目。
            </span>
          }
          onClose={() => setFallbackNotice(null)}
        />
      ) : null}

      {defaultInvalid ? (
        <Alert
          type="warning"
          showIcon
          className="sounds-alert"
          message="默认铃声已失效"
          description={`配置中的默认铃声「${defaultInvalid}」不在铃声库中，播放时会回退到内置默认铃声。请在下方重新选择默认铃声。`}
        />
      ) : null}

      {invalidPreview.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          className="sounds-alert"
          message={`有 ${invalidRefs.length} 处铃声引用已失效`}
          description={
            <div>
              <ul className="sounds-usage-list">
                {invalidPreview.map((reference) => (
                  <li key={`${reference.route}-${reference.label}-${reference.soundId}`}>
                    {reference.label}：{reference.soundId}
                  </li>
                ))}
              </ul>
              {invalidRefs.length > invalidPreview.length ? (
                <Typography.Text type="secondary">
                  等 {invalidRefs.length} 处；其余可在对应页面查看。
                </Typography.Text>
              ) : null}
            </div>
          }
          action={
            <Space direction="vertical" size={4}>
              {invalidHasTimetable ? (
                <Button size="small" onClick={() => navigate("/timetable")}>
                  去课表替换
                </Button>
              ) : null}
              {invalidHasInterval ? (
                <Button size="small" onClick={() => navigate("/interval")}>
                  去间隔替换
                </Button>
              ) : null}
            </Space>
          }
        />
      ) : null}

      {importFailure ? (
        <Alert
          type="error"
          showIcon
          closable
          className="sounds-alert"
          message={`导入失败：${importFailure.message}`}
          description={
            <span>
              {importFailure.hint}
              <br />
              <Typography.Text type="secondary">
                配置未被修改；错误码：{importFailure.code}
              </Typography.Text>
            </span>
          }
          onClose={() => setImportFailure(null)}
        />
      ) : null}

      {backendError ? (
        <Alert
          type="error"
          showIcon
          closable
          className="sounds-alert"
          message="保存失败"
          description={backendError}
          onClose={() => setBackendError(null)}
        />
      ) : null}

      <div className="sounds-page">
        <div className="sounds-main">
          <Card
            className="sounds-section"
            title={
              <Space size={8}>
                内置铃声
                <Tag>{builtinLoaded ? builtins.length : "—"}</Tag>
              </Space>
            }
            extra={
              <Typography.Text type="secondary" className="sounds-section-note">
                来自后端 builtin_sounds()
              </Typography.Text>
            }
          >
            {builtinLoading ? (
              <div className="sounds-loading" role="status" aria-live="polite">
                <Spin />
                <span>正在加载内置铃声…</span>
              </div>
            ) : (
              <>
                {builtinError ? (
                  <Alert
                    type="warning"
                    showIcon
                    className="sounds-inline-alert"
                    message="内置铃声清单不可用"
                    description={builtinError}
                    action={
                      <Button
                        size="small"
                        icon={<ReloadOutlined />}
                        onClick={() => void loadBuiltins()}
                      >
                        重试
                      </Button>
                    }
                  />
                ) : null}
                <div className="sounds-grid">
                  {builtins.map((sound) => (
                    <SoundCard
                      key={sound.id}
                      id={sound.id}
                      name={soundDisplayName(sound)}
                      kind="builtin"
                      durationMs={sound.duration_ms}
                      isDefault={sound.id === defaultSoundId}
                      previewing={previewingId === sound.id}
                      disabled={settingsDisabled}
                      onPreview={() => void handlePreview(sound.id)}
                      onSetDefault={() => void handleSetDefault(sound.id)}
                    />
                  ))}
                  <SoundCard
                    id={SILENT_SOUND_ID}
                    name="静音"
                    kind="silent"
                    durationMs={0}
                    isDefault={defaultSoundId === SILENT_SOUND_ID}
                    previewing={false}
                    disabled={settingsDisabled}
                    onSetDefault={() => void handleSetDefault(SILENT_SOUND_ID)}
                  />
                </div>
              </>
            )}
          </Card>

          <Card
            className="sounds-section"
            title={
              <Space size={8}>
                自定义铃声
                <Tag>{customSounds.length}</Tag>
              </Space>
            }
            extra={
              <Button
                size="small"
                icon={<UploadOutlined />}
                loading={importAction.pending}
                onClick={() => void handleImport()}
              >
                导入
              </Button>
            }
          >
            {customSounds.length === 0 ? (
              <EmptyState
                title="还没有自定义铃声"
                description={`支持 mp3 / wav / ogg / flac，单个文件不超过 ${MAX_IMPORT_MB}MB；导入时会校验能否解码。`}
                action={
                  <Button
                    type="primary"
                    icon={<UploadOutlined />}
                    aria-label="导入铃声"
                    loading={importAction.pending}
                    onClick={() => void handleImport()}
                  >
                    导入铃声
                  </Button>
                }
              />
            ) : (
              <div className="sounds-grid">
                {customSounds.map((sound) => (
                  <SoundCard
                    key={sound.id}
                    id={sound.id}
                    name={soundDisplayName(sound)}
                    kind="custom"
                    durationMs={sound.duration_ms}
                    isDefault={sound.id === defaultSoundId}
                    previewing={previewingId === sound.id}
                    disabled={settingsDisabled || deleteAction.pending}
                    onPreview={() => void handlePreview(sound.id)}
                    onSetDefault={() => void handleSetDefault(sound.id)}
                    onDelete={() => requestDelete(sound)}
                  />
                ))}
              </div>
            )}
          </Card>
        </div>

        <div className="sounds-side">
          <Card className="sounds-settings-card" title="全局音频设置">
            <div className="sounds-default-box">
              <Typography.Text type="secondary" className="sounds-default-label">
                当前默认铃声
              </Typography.Text>
              <div className="sounds-default-value">
                <SoundOutlined />
                <Typography.Text strong ellipsis={{ tooltip: defaultLabel }}>
                  {defaultLabel}
                </Typography.Text>
              </div>
              {defaultInvalid ? (
                <Typography.Text type="danger" className="sounds-default-warning">
                  该铃声已失效，播放时会回退到内置默认铃声。
                </Typography.Text>
              ) : null}
            </div>

            <Divider className="sounds-divider" />

            <AudioSettingRow
              label="主音量"
              hint="0–100，默认 70"
              issue={volumeIssue}
              slider={
                <Slider
                  min={0}
                  max={100}
                  value={draft.master_volume}
                  disabled={settingsDisabled}
                  aria-label="主音量"
                  onChange={(value) => updateNumber("master_volume", value)}
                />
              }
              input={
                <InputNumber
                  min={0}
                  max={100}
                  precision={0}
                  value={draft.master_volume}
                  disabled={settingsDisabled}
                  aria-label="主音量数值"
                  onChange={(value) => updateNumber("master_volume", value)}
                />
              }
            />

            <AudioSettingRow
              label="打铃时长"
              hint="3–120 秒，默认 8"
              issue={durationIssue}
              slider={
                <Slider
                  min={3}
                  max={120}
                  value={draft.ring_duration_sec}
                  disabled={settingsDisabled}
                  aria-label="打铃时长"
                  onChange={(value) => updateNumber("ring_duration_sec", value)}
                />
              }
              input={
                <InputNumber
                  min={3}
                  max={120}
                  precision={0}
                  value={draft.ring_duration_sec}
                  disabled={settingsDisabled}
                  aria-label="打铃时长数值"
                  onChange={(value) => updateNumber("ring_duration_sec", value)}
                />
              }
            />

            <AudioSettingRow
              label="淡出"
              hint="0–2 秒，默认 1"
              issue={fadeIssue}
              slider={
                <Slider
                  min={0}
                  max={2}
                  step={0.1}
                  value={fadeMsToSeconds(draft.fade_out_ms)}
                  disabled={settingsDisabled}
                  aria-label="淡出时长"
                  tooltip={{ formatter: (value) => formatFadeSeconds((value ?? 0) * 1000) }}
                  onChange={(value) =>
                    updateNumber("fade_out_ms", fadeSecondsToMs(value))
                  }
                />
              }
              input={
                <InputNumber
                  min={0}
                  max={2}
                  step={0.1}
                  precision={1}
                  value={fadeMsToSeconds(draft.fade_out_ms)}
                  disabled={settingsDisabled}
                  aria-label="淡出时长数值"
                  onChange={(value) =>
                    updateNumber("fade_out_ms", fadeSecondsToMs(value ?? 0))
                  }
                />
              }
            />

            <Divider className="sounds-divider" />

            <Space wrap>
              <Tooltip title={previewDefaultReason}>
                <span>
                  <Button
                    icon={<PlayCircleOutlined />}
                    aria-label="试听默认铃声"
                    disabled={previewDefaultDisabled || settingsDisabled}
                    onClick={() => void handlePreview(defaultSoundId)}
                  >
                    试听默认铃声
                  </Button>
                </span>
              </Tooltip>
              <Button
                type="primary"
                icon={<SaveOutlined />}
                aria-label="保存设置"
                loading={saveAction.pending}
                disabled={!dirty || settingsIssues.length > 0 || settingsDisabled}
                onClick={() => void handleSave()}
              >
                保存设置
              </Button>
            </Space>

            <Typography.Text type="secondary" className="sounds-settings-hint">
              试听使用当前音量与时长；淡出以已保存设置为准。正式打铃在保存后使用新参数。
            </Typography.Text>
          </Card>
        </div>
      </div>

      <ConfirmDialog
        open={deleteTarget !== null}
        title={`删除铃声「${deleteTarget ? soundDisplayName(deleteTarget) : ""}」？`}
        content="删除后会同时移除已复制的音频文件，且不可撤销。"
        danger
        confirmText="删除"
        loading={deleteAction.pending}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleteTarget(null)}
      />

      <Modal
        open={blockedDelete !== null}
        title="无法删除：铃声仍在使用中"
        centered
        onCancel={() => setBlockedDelete(null)}
        footer={
          <Space wrap>
            {blockedHasTimetable ? (
              <Button type="primary" onClick={() => navigateFromBlocked("/timetable")}>
                去课表替换
              </Button>
            ) : null}
            {blockedHasInterval ? (
              <Button type="primary" onClick={() => navigateFromBlocked("/interval")}>
                去间隔替换
              </Button>
            ) : null}
            <Button onClick={() => setBlockedDelete(null)}>知道了</Button>
          </Space>
        }
      >
        <Alert
          type="warning"
          showIcon
          className="sounds-inline-alert"
          message="该铃声仍被引用，删除会破坏打铃配置"
          description={
            blockedDelete?.backendMessage ??
            "后端会拒绝删除被默认设置、课程或间隔引用的铃声；配置不会被自动修改。"
          }
        />
        <Typography.Paragraph className="sounds-blocked-text">
          请先在以下位置替换为其他铃声，再回来删除：
        </Typography.Paragraph>
        <ul className="sounds-usage-list">
          {blockedDelete?.references.map((reference) => (
            <li key={`${reference.scope}-${reference.label}`}>{reference.label}</li>
          ))}
        </ul>
        <Typography.Text type="secondary" className="sounds-blocked-hint">
          课程铃声在「课表」修改，间隔铃声在「间隔」修改；全局默认铃声可在本页其他铃声卡片上重新选择。
        </Typography.Text>
      </Modal>
    </div>
  );
}

export default SoundsPage;
