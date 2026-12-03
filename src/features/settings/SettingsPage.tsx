/**
 * 设置页（S6-a5）。
 *
 * 分区：通用 / 通知 / 全屏 / 时间表 / 数据 / 关于。
 *
 * 保存策略（与 S5 store 约定一致）：
 * - 所有表单使用本地草稿，不直接改 store；顶部「保存」一次性调用
 *   `saveConfig(mergeDraft(latestConfig, draft))`，只覆盖设置页负责的字段；
 * - 有未保存改动时离开页面会二次确认；
 * - 外部变更（导入、其他页面/托盘）导致 `config` 更新时，仅在本地没有未保存
 *   改动时同步草稿，避免覆盖正在编辑的内容；
 * - 命令失败通过 `useAsyncAction` 写入全局错误 toast，同时在对应分区保留
 *   可操作的本地提示，不静默失败。
 */

import {
  BellOutlined,
  CalendarOutlined,
  DatabaseOutlined,
  DesktopOutlined,
  InfoCircleOutlined,
  ReloadOutlined,
  SaveOutlined,
  SettingOutlined,
} from "@ant-design/icons";
import { Alert, App as AntdApp, Button, Card, Space, Tag, Typography } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";

import { ConfirmDialog, PageHeader } from "../../components";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import {
  chineseErrorMessage,
  ipc,
  IpcError,
  isTauriRuntime,
  normalizeError,
} from "../../lib/ipc";
import type { ActiveMode, AppConfig, ScheduleValidity } from "../../lib/types";
import { useAppStore } from "../../stores/app";
import { AboutSection } from "./AboutSection";
import { DataSection } from "./DataSection";
import { GeneralSection } from "./GeneralSection";
import { NotificationSection } from "./NotificationSection";
import { OverlaySection } from "./OverlaySection";
import { ScheduleSection } from "./ScheduleSection";
import {
  buildDefaultConfig,
  draftFromConfig,
  mergeDraft,
  serializeDraft,
  validateDraft,
  type SettingsDraft,
} from "./settingsModel";
import { useUnsavedLeaveGuard } from "./useUnsavedLeaveGuard";
import "./settings.css";

/** 通知失败时给出可操作提示；命令名称与 S2-a5 的 AUMID 限制对应。 */
function notificationIssueMessage(error: unknown): string {
  const normalized = normalizeError(error);
  if (normalized.code === "notification_unavailable") {
    return "系统通知不可用。请确认使用 NSIS 安装版运行，并在 Windows 设置 → 系统 → 通知中允许课间铃；「专注助手 / 勿扰」也可能拦截。铃声与全屏提醒不受影响。";
  }
  return `发送失败：${normalized.message}。可检查系统通知权限，或改用安装版后再试。`;
}

/** 全屏预览失败时的可操作提示。 */
function overlayIssueMessage(error: unknown): string {
  const normalized = normalizeError(error);
  if (normalized.code === "overlay_unavailable") {
    return `${normalized.message}。可先保存设置并确认全屏总开关已开启后重试；若仍无响应，请重启应用并查看日志（preview_overlay 联调项）。`;
  }
  return `预览失败：${normalized.message}。可先保存设置，再检查全屏总开关与系统显示状态。`;
}

/**
 * 给系统预览命令加超时。
 *
 * 全屏预览的窗口创建在部分环境下可能长时间不返回（dev 下观察到主线程阻塞）；
 * 这里保证按钮不会无限 loading，并把可操作提示交给本地 Alert。
 */
function withPreviewTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(
        new IpcError(
          "overlay_unavailable",
          "全屏预览请求超时：后端未返回，预览窗口可能未显示",
        ),
      );
    }, ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface SettingsEditorProps {
  config: AppConfig;
}

function SettingsEditor({ config }: SettingsEditorProps) {
  const { message } = AntdApp.useApp();
  const saveConfig = useAppStore((state) => state.saveConfig);
  const applyConfig = useAppStore((state) => state.applyConfig);
  const setPausedToday = useAppStore((state) => state.setPausedToday);
  const pausedToday = useAppStore((state) => state.pausedToday);
  const status = useAppStore((state) => state.status);
  const version = useAppStore((state) => state.version);
  const dataDir = useAppStore((state) => state.dataDir);

  const saveAction = useAsyncAction("settings-save");
  const pauseAction = useAsyncAction("settings-pause");
  const exportAction = useAsyncAction("settings-export");
  const importAction = useAsyncAction("settings-import");
  const openDataAction = useAsyncAction("settings-open-data");
  const openLogAction = useAsyncAction("settings-open-log");
  const resetAction = useAsyncAction("settings-reset");
  const testAction = useAsyncAction("settings-test-notification");
  const previewAction = useAsyncAction("settings-preview-overlay");

  const [draft, setDraft] = useState<SettingsDraft>(() => draftFromConfig(config));
  const [saveError, setSaveError] = useState<string | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const [notificationIssue, setNotificationIssue] = useState<string | null>(null);
  const [overlayIssue, setOverlayIssue] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);

  const savedSignature = useMemo(() => serializeDraft(draftFromConfig(config)), [config]);
  const draftSignature = useMemo(() => serializeDraft(draft), [draft]);
  const dirty = draftSignature !== savedSignature;
  const validation = useMemo(() => validateDraft(draft), [draft]);

  // 外部（导入/其他页面/托盘）修改已保存配置：仅在本地没有未保存改动时同步。
  const lastSavedSignature = useRef(savedSignature);
  useEffect(() => {
    if (lastSavedSignature.current === savedSignature) {
      return;
    }
    const previousSaved = lastSavedSignature.current;
    lastSavedSignature.current = savedSignature;
    setDraft((previous) =>
      serializeDraft(previous) === previousSaved ? draftFromConfig(config) : previous,
    );
  }, [config, savedSignature]);

  const resetLocal = () => {
    setDraft(draftFromConfig(config));
    setSaveError(null);
    setDataError(null);
  };

  const leaveGuard = useUnsavedLeaveGuard(dirty, resetLocal);

  const updateDraft = (updater: (previous: SettingsDraft) => SettingsDraft) => {
    setSaveError(null);
    setDataError(null);
    setDraft((previous) => updater(previous));
  };

  const handleValidityChange = (mode: ActiveMode, next: ScheduleValidity) => {
    updateDraft((previous) =>
      mode === "timetable"
        ? { ...previous, timetableValidity: next }
        : { ...previous, intervalValidity: next },
    );
  };

  const handleSave = async () => {
    setSaveError(null);
    if (!validation.valid) {
      message.warning("请先修正时间表生效规则中的问题再保存");
      return;
    }
    const latest = useAppStore.getState().config;
    if (!latest) {
      message.error("配置尚未加载，请稍后重试");
      return;
    }
    const next = mergeDraft(latest, draft);
    const saved = await saveAction.run(async () => {
      try {
        return await saveConfig(next);
      } catch (error) {
        setSaveError(chineseErrorMessage(error));
        throw error;
      }
    });
    if (saved) {
      setDraft(draftFromConfig(saved));
      void message.success("设置已保存");
    }
  };

  const handleDiscard = () => {
    resetLocal();
    setDiscardOpen(false);
    void message.info("已撤销未保存的更改");
  };

  const handleTogglePause = async () => {
    const next = !pausedToday;
    const done = await pauseAction.run(async () => {
      await setPausedToday(next);
      return true;
    });
    if (done) {
      void message.success(next ? "今天已暂停，次日自动恢复" : "今天已恢复打铃");
    }
  };

  const handleExport = async () => {
    setDataError(null);
    const result = await exportAction.run(async () => {
      try {
        return await ipc.exportConfig();
      } catch (error) {
        setDataError(
          `导出失败：${chineseErrorMessage(error)}。当前配置不会被修改；可稍后重试或直接复制数据目录。`,
        );
        throw error;
      }
    });
    if (result === undefined) {
      return;
    }
    if (result === null) {
      void message.info("已取消导出");
      return;
    }
    void message.success(`配置已导出：${result}`);
  };

  const handleImport = async () => {
    setImportOpen(false);
    setDataError(null);
    const result = await importAction.run(async () => {
      try {
        return await ipc.importConfig();
      } catch (error) {
        setDataError(
          `导入失败，当前配置未被修改：${chineseErrorMessage(error)}。请确认文件是课间铃导出的 JSON 且未损坏。`,
        );
        throw error;
      }
    });
    if (result === undefined) {
      return;
    }
    if (result === null) {
      void message.info("已取消导入");
      return;
    }
    applyConfig(result);
    setDraft(draftFromConfig(result));
    void message.success("配置已导入并生效");
  };

  const handleOpenDataDir = async () => {
    setDataError(null);
    const done = await openDataAction.run(async () => {
      try {
        await ipc.openDataDir();
        return true;
      } catch (error) {
        setDataError(
          `无法打开数据目录：${chineseErrorMessage(error)}。可在「数据目录」路径中手动打开。`,
        );
        throw error;
      }
    });
    if (done) {
      void message.success("已打开数据目录");
    }
  };

  const handleOpenLogDir = async () => {
    setDataError(null);
    const done = await openLogAction.run(async () => {
      try {
        await ipc.openLogDir();
        return true;
      } catch (error) {
        setDataError(
          `无法打开日志目录：${chineseErrorMessage(error)}。可在数据目录下手动查找 logs/。`,
        );
        throw error;
      }
    });
    if (done) {
      void message.success("已打开日志目录");
    }
  };

  const handleRestoreDefaults = async () => {
    setResetOpen(false);
    setDataError(null);
    const latest = useAppStore.getState().config;
    if (!latest) {
      message.error("配置尚未加载，请稍后重试");
      return;
    }
    const defaults = buildDefaultConfig(latest);
    const saved = await resetAction.run(async () => {
      try {
        return await saveConfig(defaults);
      } catch (error) {
        setDataError(
          `恢复默认失败，当前配置保持不变：${chineseErrorMessage(error)}。可稍后重试。`,
        );
        throw error;
      }
    });
    if (saved) {
      setDraft(draftFromConfig(saved));
      void message.success("已恢复默认设置");
    }
  };

  const handleTestNotification = async () => {
    setNotificationIssue(null);
    const done = await testAction.run(async () => {
      try {
        await ipc.testNotification();
        return true;
      } catch (error) {
        setNotificationIssue(notificationIssueMessage(error));
        throw error;
      }
    });
    if (done) {
      void message.success("已发送测试通知；若未看到，请检查系统通知与专注助手设置");
    }
  };

  const handlePreviewOverlay = async () => {
    setOverlayIssue(null);
    const done = await previewAction.run(async () => {
      try {
        await withPreviewTimeout(ipc.previewOverlay(), 8000);
        return true;
      } catch (error) {
        setOverlayIssue(overlayIssueMessage(error));
        throw error;
      }
    });
    if (done) {
      void message.success("已触发全屏预览");
    }
  };

  const saving = saveAction.pending;

  return (
    <div className="settings-page-root">
      <PageHeader
        title="设置"
        description="通用、通知、全屏、时间表、数据与关于。保存后写入本机配置，系统能力异常会在顶部提示。"
        icon={<SettingOutlined />}
        extra={
          <Space wrap>
            <Tag color={dirty ? "warning" : "success"}>
              {dirty ? "有未保存的更改" : "已保存"}
            </Tag>
            <Button
              icon={<ReloadOutlined />}
              disabled={!dirty || saving}
              onClick={() => setDiscardOpen(true)}
            >
              撤销更改
            </Button>
            <Button
              type="primary"
              icon={<SaveOutlined />}
              loading={saving}
              disabled={!dirty || !validation.valid}
              onClick={() => void handleSave()}
            >
              保存
            </Button>
          </Space>
        }
      />

      {!isTauriRuntime() ? (
        <Alert
          type="warning"
          showIcon
          className="settings-banner"
          message="当前为浏览器预览，系统能力不可用"
          description="自启、通知、全屏、导入导出等命令需要桌面应用。请在课间铃应用中打开设置页。"
        />
      ) : null}

      {!validation.valid ? (
        <Alert
          type="error"
          showIcon
          className="settings-banner"
          message={`还有 ${validation.issues.length} 处问题，修复后才能保存`}
          description={
            <ul className="settings-issue-list">
              {validation.issues.map((issue) => (
                <li key={issue.field}>{issue.message}</li>
              ))}
            </ul>
          }
        />
      ) : null}

      {saveError ? (
        <Alert
          type="error"
          showIcon
          closable
          className="settings-banner"
          message="设置保存失败，配置未写入"
          description={saveError}
          onClose={() => setSaveError(null)}
        />
      ) : null}

      <div className="settings-page">
        <Card
          title={
            <span className="settings-card-title">
              <SettingOutlined /> 通用
            </span>
          }
          className="settings-card"
        >
          <GeneralSection
            value={draft.general}
            disabled={saving}
            onChange={(general) => updateDraft((previous) => ({ ...previous, general }))}
          />
        </Card>

        <Card
          title={
            <span className="settings-card-title">
              <BellOutlined /> 通知
            </span>
          }
          className="settings-card"
        >
          <NotificationSection
            value={draft.notifications}
            disabled={saving}
            testing={testAction.pending}
            issue={notificationIssue}
            onChange={(notifications) =>
              updateDraft((previous) => ({ ...previous, notifications }))
            }
            onTest={() => void handleTestNotification()}
            onDismissIssue={() => setNotificationIssue(null)}
          />
        </Card>

        <Card
          title={
            <span className="settings-card-title">
              <DesktopOutlined /> 全屏
            </span>
          }
          className="settings-card"
        >
          <OverlaySection
            value={draft.overlay}
            disabled={saving}
            previewing={previewAction.pending}
            issue={overlayIssue}
            onChange={(overlay) => updateDraft((previous) => ({ ...previous, overlay }))}
            onPreview={() => void handlePreviewOverlay()}
            onDismissIssue={() => setOverlayIssue(null)}
          />
        </Card>

        <Card
          title={
            <span className="settings-card-title">
              <CalendarOutlined /> 时间表
            </span>
          }
          className="settings-card"
        >
          <ScheduleSection
            activeMode={config.active_mode}
            status={status}
            pausedToday={pausedToday}
            pausePending={pauseAction.pending}
            timetableValidity={draft.timetableValidity}
            intervalValidity={draft.intervalValidity}
            validation={validation}
            disabled={saving}
            onValidityChange={handleValidityChange}
            onTogglePause={() => void handleTogglePause()}
          />
        </Card>

        <Card
          title={
            <span className="settings-card-title">
              <DatabaseOutlined /> 数据
            </span>
          }
          className="settings-card"
        >
          <DataSection
            dataDir={dataDir}
            exporting={exportAction.pending}
            importing={importAction.pending}
            openingData={openDataAction.pending}
            openingLog={openLogAction.pending}
            resetting={resetAction.pending}
            error={dataError}
            onExport={() => void handleExport()}
            onImport={() => setImportOpen(true)}
            onOpenData={() => void handleOpenDataDir()}
            onOpenLog={() => void handleOpenLogDir()}
            onRestoreDefaults={() => setResetOpen(true)}
            onDismissError={() => setDataError(null)}
          />
        </Card>

        <Card
          title={
            <span className="settings-card-title">
              <InfoCircleOutlined /> 关于
            </span>
          }
          className="settings-card"
        >
          <AboutSection version={version} dataDir={dataDir} />
        </Card>
      </div>

      <Typography.Text type="secondary" className="settings-footnote">
        设置保存在本机数据目录，不上传任何数据。修改系统能力（自启/通知/全屏）后，建议在安装版中再次确认。
      </Typography.Text>

      <ConfirmDialog
        open={discardOpen}
        title="撤销未保存的更改？"
        content="将恢复到上次保存的设置，未保存的修改会丢失。"
        confirmText="撤销更改"
        danger
        onConfirm={handleDiscard}
        onCancel={() => setDiscardOpen(false)}
      />

      <ConfirmDialog
        open={importOpen}
        title="导入配置？"
        content="导入会替换当前配置（后端会先备份当前配置）；已导入的自定义音频文件不会被删除。确定后请在文件对话框中选择 JSON 文件。"
        confirmText="选择文件并导入"
        loading={importAction.pending}
        onConfirm={() => void handleImport()}
        onCancel={() => setImportOpen(false)}
      />

      <ConfirmDialog
        open={resetOpen}
        title="恢复默认设置？"
        content="将重置课表、间隔、铃声、通知、全屏与通用设置并立即保存。已导入的自定义铃声条目会保留，音频文件不会删除。此操作不可撤销。"
        confirmText="恢复默认"
        danger
        loading={resetAction.pending}
        onConfirm={() => void handleRestoreDefaults()}
        onCancel={() => setResetOpen(false)}
      />

      <ConfirmDialog
        open={leaveGuard.open}
        title="有未保存的更改"
        content="离开此页面会丢失尚未保存的设置修改。建议先点击「取消」留在此页保存。"
        confirmText="放弃修改并离开"
        cancelText="留在此页"
        danger
        onConfirm={leaveGuard.confirmLeave}
        onCancel={leaveGuard.cancelLeave}
      />
    </div>
  );
}

export function SettingsPage() {
  const config = useAppStore((state) => state.config);

  if (!config) {
    return null;
  }

  return <SettingsEditor config={config} />;
}

export default SettingsPage;
