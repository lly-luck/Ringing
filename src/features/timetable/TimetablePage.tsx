/**
 * 课表编辑器（S6-a2）。
 *
 * 页面结构：
 * - 左侧：方案信息（名称/生效星期/日期期限/跳过日期）+ 课程表格（行内编辑）；
 * - 右侧：当天时间线实时预览（上课 / 下课 / 合并课间转换），冲突显式标出；
 * - 顶部：保存、撤销更改、未保存状态。
 *
 * 数据流：
 * - `config.timetable` 来自 store，页面使用本地草稿编辑，不直接改 store；
 * - 保存时先跑前端 zod + 业务校验，全部通过后才调用 `saveConfig`；
 *   后端再次校验失败时显示后端中文错误，且不落盘；
 * - 保存成功后 store 更新，草稿重新与已保存配置对齐。
 */

import {
  CalendarOutlined,
  DownOutlined,
  PlusOutlined,
  SaveOutlined,
} from "@ant-design/icons";
import { Alert, App as AntdApp, Button, Card, Dropdown, Space, Tag, Typography } from "antd";
import dayjs from "dayjs";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { ConfirmDialog, EmptyState, PageHeader } from "../../components";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { chineseErrorMessage, ipc, isTauriRuntime } from "../../lib/ipc";
import type { Period, ScheduleValidity, SoundMeta, TimetablePlan } from "../../lib/types";
import { useAppStore } from "../../stores/app";
import PeriodTable from "./PeriodTable";
import TimelinePreview from "./TimelinePreview";
import ValidityForm from "./ValidityForm";
import "./timetable.css";
import {
  appendReferencedSoundChoices,
  buildPreviewEvents,
  buildSoundChoices,
  copyPeriodSeed,
  createPeriodId,
  createTemplatePeriods,
  describeDayStatus,
  draftFromPlan,
  findUnknownSoundIds,
  getTemplate,
  MAX_PERIODS,
  nextPeriodSeed,
  normalizeDraft,
  serializePlan,
  sortPeriods,
  TIMETABLE_TEMPLATES,
  validateTimetableDraft,
  type TimetableDraft,
  type TimetableTemplateId,
} from "./timetable";

interface TimetableEditorProps {
  timetable: TimetablePlan;
  customSounds: SoundMeta[];
  defaultSoundId: string;
  today: string;
}

function TimetableEditor({
  timetable,
  customSounds,
  defaultSoundId,
  today,
}: TimetableEditorProps) {
  const { message } = AntdApp.useApp();
  const navigate = useNavigate();
  const saveConfig = useAppStore((state) => state.saveConfig);
  const saveAction = useAsyncAction("timetable-save");

  const [draft, setDraft] = useState<TimetableDraft>(() => draftFromPlan(timetable));
  const [builtinSounds, setBuiltinSounds] = useState<SoundMeta[]>([]);
  const [builtinSoundsReady, setBuiltinSoundsReady] = useState(false);
  const [soundLoadError, setSoundLoadError] = useState<string | null>(null);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [templateToApply, setTemplateToApply] = useState<TimetableTemplateId | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [leaveTarget, setLeaveTarget] = useState<string | null>(null);
  const bypassGuard = useRef(false);

  const savedSignature = useMemo(() => serializePlan(timetable), [timetable]);
  const draftSignature = useMemo(() => serializePlan(draft), [draft]);
  const dirty = draftSignature !== savedSignature;

  const validation = useMemo(() => validateTimetableDraft(draft), [draft]);
  const conflictIdSet = useMemo(
    () => new Set(validation.conflictPeriodIds),
    [validation.conflictPeriodIds],
  );
  const previewEvents = useMemo(() => buildPreviewEvents(draft.periods), [draft.periods]);
  const dayStatus = useMemo(
    () => describeDayStatus(draft.validity, today),
    [draft.validity, today],
  );

  const baseSoundChoices = useMemo(
    () => buildSoundChoices(builtinSounds, customSounds, defaultSoundId),
    [builtinSounds, customSounds, defaultSoundId],
  );
  const soundChoices = useMemo(
    () =>
      builtinSoundsReady
        ? appendReferencedSoundChoices(baseSoundChoices, draft.periods)
        : baseSoundChoices,
    [baseSoundChoices, builtinSoundsReady, draft.periods],
  );
  const unknownSoundIds = useMemo(() => {
    if (!builtinSoundsReady) {
      return [];
    }
    const known = new Set([
      ...builtinSounds.map((sound) => sound.id),
      ...customSounds.map((sound) => sound.id),
    ]);
    return findUnknownSoundIds(draft.periods, known);
  }, [builtinSounds, builtinSoundsReady, customSounds, draft.periods]);

  // 内置铃声清单来自后端，不在前端硬编码。
  useEffect(() => {
    let cancelled = false;
    if (!isTauriRuntime()) {
      setSoundLoadError(
        "未连接 Tauri 后端，无法加载内置铃声清单；仍可选择「默认」「静音」和已有自定义铃声。",
      );
      return;
    }
    void ipc
      .getBuiltinSounds()
      .then((sounds) => {
        if (!cancelled) {
          setBuiltinSounds(sounds);
          setBuiltinSoundsReady(true);
          setSoundLoadError(null);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setSoundLoadError(`内置铃声清单加载失败：${chineseErrorMessage(error)}`);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 外部（导入/其他页面/托盘）修改了已保存课表：仅在当前没有未保存改动时同步草稿。
  const lastSavedSignature = useRef(savedSignature);
  useEffect(() => {
    if (lastSavedSignature.current === savedSignature) {
      return;
    }
    const previousSaved = lastSavedSignature.current;
    lastSavedSignature.current = savedSignature;
    setDraft((previous) =>
      serializePlan(previous) === previousSaved ? draftFromPlan(timetable) : previous,
    );
  }, [savedSignature, timetable]);

  // 浏览器级离开提示（刷新/关闭窗口）。
  useEffect(() => {
    if (!dirty) {
      return;
    }
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  // 应用内离开提示：S5 的 HashRouter 不是 data router，无法使用 useBlocker，
  // 因此在有未保存改动时拦截侧边导航（.app-nav）与 hash 链接的点击。
  useEffect(() => {
    if (!dirty) {
      return;
    }
    const handler = (event: MouseEvent) => {
      if (bypassGuard.current) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (!target) {
        return;
      }
      let path: string | null = null;
      const anchor = target.closest<HTMLAnchorElement>("a[href^='#/']");
      if (anchor) {
        path = anchor.getAttribute("href")?.replace(/^#/, "") ?? null;
      } else {
        const menuItem = target.closest<HTMLElement>(".app-nav .ant-menu-item");
        const menuId = menuItem?.getAttribute("data-menu-id") ?? "";
        path = /(\/[a-z][a-z-]*)$/.exec(menuId)?.[1] ?? null;
      }
      if (!path || path === window.location.hash.replace(/^#/, "")) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setLeaveTarget(path);
    };
    document.addEventListener("click", handler, true);
    return () => document.removeEventListener("click", handler, true);
  }, [dirty]);

  const updateDraft = (updater: (previous: TimetableDraft) => TimetableDraft) => {
    setBackendError(null);
    setDraft((previous) => updater(previous));
  };

  const handleUpdatePeriod = (
    id: string,
    patch: Partial<Pick<Period, "name" | "start" | "end" | "start_sound_id" | "end_sound_id">>,
  ) => {
    updateDraft((previous) => ({
      ...previous,
      periods: sortPeriods(
        previous.periods.map((period) =>
          period.id === id ? { ...period, ...patch } : period,
        ),
      ),
    }));
  };

  const handleAddPeriod = () => {
    if (draft.periods.length >= MAX_PERIODS) {
      message.warning(`最多 ${MAX_PERIODS} 节课`);
      return;
    }
    const seed = nextPeriodSeed(draft.periods);
    updateDraft((previous) => ({
      ...previous,
      periods: sortPeriods([
        ...previous.periods,
        {
          id: createPeriodId(),
          name: seed.name,
          start: seed.start,
          end: seed.end,
          start_sound_id: null,
          end_sound_id: null,
        },
      ]),
    }));
  };

  const handleDuplicatePeriod = (id: string) => {
    if (draft.periods.length >= MAX_PERIODS) {
      message.warning(`最多 ${MAX_PERIODS} 节课`);
      return;
    }
    const source = draft.periods.find((period) => period.id === id);
    if (!source) {
      return;
    }
    const seed = copyPeriodSeed(source, draft.periods);
    if (!seed) {
      message.warning("当天剩余时间不足，无法复制该课程；可手动调整时间后再复制。");
      return;
    }
    updateDraft((previous) => ({
      ...previous,
      periods: sortPeriods([
        ...previous.periods,
        {
          id: createPeriodId(),
          name: seed.name,
          start: seed.start,
          end: seed.end,
          start_sound_id: source.start_sound_id,
          end_sound_id: source.end_sound_id,
        },
      ]),
    }));
  };

  const handleDeletePeriod = (id: string) => {
    updateDraft((previous) => ({
      ...previous,
      periods: previous.periods.filter((period) => period.id !== id),
    }));
  };

  const applyTemplate = (id: TimetableTemplateId) => {
    const periods = createTemplatePeriods(id);
    updateDraft((previous) => ({ ...previous, periods }));
    setTemplateToApply(null);
    message.success(`已生成${getTemplate(id).title}课表，可继续修改后保存`);
  };

  const requestTemplate = (id: TimetableTemplateId) => {
    if (draft.periods.length === 0) {
      applyTemplate(id);
      return;
    }
    setTemplateToApply(id);
  };

  const handleReset = () => {
    setDraft(draftFromPlan(timetable));
    setBackendError(null);
    setResetOpen(false);
    message.info("已恢复到上次保存的版本");
  };

  const handleSave = async () => {
    setBackendError(null);
    if (!validation.valid) {
      const first = validation.errors[0];
      message.error(
        `还有 ${validation.errors.length} 处问题，修复后才能保存${
          first ? `：${first.message}` : ""
        }`,
      );
      return;
    }
    const latestConfig = useAppStore.getState().config;
    if (!latestConfig) {
      message.error("配置尚未加载，请稍后重试");
      return;
    }
    const normalized = normalizeDraft(draft);
    const saved = await saveAction.run(async () => {
      try {
        return await saveConfig({ ...latestConfig, timetable: normalized });
      } catch (error) {
        setBackendError(chineseErrorMessage(error));
        throw error;
      }
    });
    if (saved) {
      setDraft(draftFromPlan(saved.timetable));
      message.success("课表已保存，之后会按新时间打铃");
    }
  };

  const handleConfirmLeave = () => {
    const target = leaveTarget;
    bypassGuard.current = true;
    setLeaveTarget(null);
    if (target) {
      navigate(target);
    }
  };

  const templateInfo = templateToApply ? getTemplate(templateToApply) : null;
  const previewWarnings = [
    ...(soundLoadError
      ? [`${soundLoadError}（配置值不会被修改，稍后重新进入页面可再试）`]
      : []),
  ];

  return (
    <div className="timetable-page-root">
      <PageHeader
        title="课表"
        description="按星期编排课程，上下课自动打铃；首尾相接的课程会合并为一次课间转换。"
        icon={<CalendarOutlined />}
        extra={
          <Space wrap>
            <Tag color={dirty ? "warning" : "success"}>
              {dirty ? "有未保存的更改" : "已保存"}
            </Tag>
            <Button disabled={!dirty || saveAction.pending} onClick={() => setResetOpen(true)}>
              撤销更改
            </Button>
            <Button
              type="primary"
              icon={<SaveOutlined />}
              loading={saveAction.pending}
              onClick={() => void handleSave()}
            >
              保存
            </Button>
          </Space>
        }
      />

      <div className="timetable-page">
        <div className="timetable-main">
          <ValidityForm
            name={draft.name}
            validity={draft.validity}
            errors={validation.errors}
            warnings={validation.warnings}
            disabled={saveAction.pending}
            onNameChange={(name) => updateDraft((previous) => ({ ...previous, name }))}
            onValidityChange={(patch: Partial<ScheduleValidity>) =>
              updateDraft((previous) => ({
                ...previous,
                validity: { ...previous.validity, ...patch },
              }))
            }
          />

          <Card
            className="timetable-card"
            title="课程"
            extra={
              <Space wrap>
                <Dropdown
                  trigger={["click"]}
                  menu={{
                    items: TIMETABLE_TEMPLATES.map((template) => ({
                      key: template.id,
                      label: `${template.title} · ${template.description}`,
                    })),
                    onClick: ({ key }) => requestTemplate(key as TimetableTemplateId),
                  }}
                >
                  <Button size="small" icon={<DownOutlined />}>
                    生成模板
                  </Button>
                </Dropdown>
                <Button
                  size="small"
                  type="primary"
                  ghost
                  icon={<PlusOutlined />}
                  disabled={draft.periods.length >= MAX_PERIODS}
                  onClick={handleAddPeriod}
                >
                  新增课程
                </Button>
              </Space>
            }
          >
            {soundLoadError ? (
              <Alert
                type="warning"
                showIcon
                className="timetable-inline-alert"
                message="内置铃声清单未完整加载"
                description={soundLoadError}
              />
            ) : null}

            {unknownSoundIds.length > 0 ? (
              <Alert
                type="warning"
                showIcon
                className="timetable-inline-alert"
                message="有课程引用了已不存在的铃声"
                description={`${unknownSoundIds.join("、")} 已不在铃声库中；后端会回退默认铃声，请在表格中重新选择。`}
              />
            ) : null}

            {validation.errors.length > 0 ? (
              <Alert
                type="error"
                showIcon
                className="timetable-inline-alert"
                message={`还有 ${validation.errors.length} 处问题，修复后才能保存`}
                description={
                  <ul className="timetable-issue-list">
                    {validation.errors.map((issue, index) => (
                      <li key={`${issue.key}-${index}`}>{issue.message}</li>
                    ))}
                  </ul>
                }
              />
            ) : null}

            {backendError ? (
              <Alert
                type="error"
                showIcon
                closable
                className="timetable-inline-alert"
                message="后端校验未通过，配置未保存"
                description={backendError}
                onClose={() => setBackendError(null)}
              />
            ) : null}

            {draft.periods.length === 0 ? (
              <EmptyState
                title="还没有课程"
                description="使用模板快速开始，或按自己的时间手动添加第一节课。"
                action={
                  <Space wrap>
                    <Button type="primary" onClick={() => requestTemplate("student")}>
                      使用学生版模板
                    </Button>
                    <Button onClick={() => requestTemplate("work")}>使用工作版模板</Button>
                    <Button onClick={handleAddPeriod}>手动添加</Button>
                  </Space>
                }
              />
            ) : (
              <PeriodTable
                periods={draft.periods}
                issues={validation.errors}
                conflictPeriodIds={conflictIdSet}
                soundChoices={soundChoices}
                disabled={saveAction.pending}
                onUpdate={handleUpdatePeriod}
                onDuplicate={handleDuplicatePeriod}
                onDelete={handleDeletePeriod}
              />
            )}

            <Typography.Text type="secondary" className="timetable-table-hint">
              生成模板会替换当前课程列表；保存前都可以继续修改。
            </Typography.Text>
          </Card>
        </div>

        <div className="timetable-side">
          <TimelinePreview
            today={today}
            dayStatus={dayStatus}
            events={previewEvents}
            periodCount={draft.periods.length}
            valid={validation.valid}
            conflictMessages={validation.conflicts.map((conflict) => conflict.message)}
            soundChoices={soundChoices}
            warnings={previewWarnings}
          />
        </div>
      </div>

      <ConfirmDialog
        open={templateInfo !== null}
        title={`生成${templateInfo?.title ?? ""}课表？`}
        content={
          <span>
            将替换当前 {draft.periods.length} 节课，生成后仍可继续修改。
            已保存的配置不会立即改变，需要点击「保存」。
          </span>
        }
        confirmText="生成模板"
        onConfirm={() => {
          if (templateToApply) {
            applyTemplate(templateToApply);
          }
        }}
        onCancel={() => setTemplateToApply(null)}
      />

      <ConfirmDialog
        open={resetOpen}
        title="撤销未保存的更改？"
        content="将恢复到上次保存的课表内容，未保存的修改会丢失。"
        confirmText="撤销更改"
        danger
        onConfirm={handleReset}
        onCancel={() => setResetOpen(false)}
      />

      <ConfirmDialog
        open={leaveTarget !== null}
        title="有未保存的更改"
        content="离开此页面会丢失尚未保存的修改。建议先点击「取消」留在此页保存。"
        confirmText="放弃修改并离开"
        cancelText="留在此页"
        danger
        onConfirm={handleConfirmLeave}
        onCancel={() => setLeaveTarget(null)}
      />
    </div>
  );
}

export function TimetablePage() {
  const timetable = useAppStore((state) => state.config?.timetable);
  const customSounds = useAppStore((state) => state.config?.sound.sounds);
  const defaultSoundId = useAppStore((state) => state.config?.sound.default_sound_id);
  const serverDate = useAppStore((state) => state.serverDate);

  if (!timetable || !customSounds || !defaultSoundId) {
    return null;
  }

  return (
    <TimetableEditor
      timetable={timetable}
      customSounds={customSounds}
      defaultSoundId={defaultSoundId}
      today={serverDate ?? dayjs().format("YYYY-MM-DD")}
    />
  );
}

export default TimetablePage;
