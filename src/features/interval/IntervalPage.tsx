/**
 * 间隔编辑器（S6-a3，阶段 8b）。
 *
 * 单日单时段的「专注 → 休息 → 专注」循环：
 * - 左侧编辑专注/休息时长、每日时段、生效规则与三种铃声；
 * - 右侧实时预览当天时间线、总轮数、总专注/休息时长；
 * - 预览使用本地镜像（`intervalModel.ts`），规则与后端 S2-a1 一致；
 * - 保存调用 `save_config`，后端仍会二次校验，失败不落盘。
 *
 * 与固定课表的关系：同一时间只启用一种模式（`active_mode`）；本页切换模式
 * 只改 `active_mode`，另一套配置原样保留。
 */

import {
  ClockCircleOutlined,
  FieldTimeOutlined,
  ReloadOutlined,
  SaveOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Checkbox,
  Col,
  Descriptions,
  Divider,
  InputNumber,
  List,
  Row,
  Segmented,
  Select,
  Space,
  Statistic,
  Tag,
  Typography,
} from "antd";
import dayjs from "dayjs";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import {
  ConfirmDialog,
  DateListInput,
  DateRangeInput,
  EmptyState,
  FormFieldError,
  PageHeader,
  TimeInput,
} from "../../components";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { eventKindLabel, WEEKDAY_LABELS } from "../../lib/format";
import { ipc, isTauriRuntime } from "../../lib/ipc";
import type {
  ActiveMode,
  AppConfig,
  IntervalPlan,
  ScheduleValidity,
  SoundMeta,
  Weekdays,
} from "../../lib/types";
import { useAppStore } from "../../stores/app";
import {
  buildIntervalPreview,
  formatDuration,
  isDateActive,
  MAX_INTERVAL_EVENTS,
  validateIntervalPlan,
} from "./intervalModel";
import { useUnsavedLeaveGuard } from "./useUnsavedLeaveGuard";
import "./IntervalPage.css";

/** Select 中表示「跟随全局默认铃声」的哨兵值（配置里存 null）。 */
const DEFAULT_SOUND_VALUE = "__default__";

interface SoundOption {
  value: string;
  label: string;
}

interface SoundOptionGroup {
  label: string;
  options: SoundOption[];
}

function clonePlan(plan: IntervalPlan): IntervalPlan {
  return {
    ...plan,
    validity: {
      ...plan.validity,
      weekdays: [...plan.validity.weekdays] as Weekdays,
      skip_dates: [...plan.validity.skip_dates],
    },
  };
}

interface FieldProps {
  label: ReactNode;
  required?: boolean;
  hint?: ReactNode;
  error?: string;
  children: ReactNode;
}

/** 表单字段：标签 + 控件 + 可选说明 + 校验错误。 */
function Field({ label, required, hint, error, children }: FieldProps) {
  return (
    <div className="interval-field">
      <div className="interval-field-label">
        <span>
          {label}
          {required ? (
            <span className="interval-required" aria-hidden>
              *
            </span>
          ) : null}
        </span>
      </div>
      {children}
      {hint ? (
        <Typography.Text type="secondary" className="interval-field-hint">
          {hint}
        </Typography.Text>
      ) : null}
      <FormFieldError message={error} />
    </div>
  );
}

/** 页面入口：只在 config 就绪后渲染编辑器。 */
export function IntervalPage() {
  const config = useAppStore((state) => state.config);
  if (!config) {
    return null;
  }
  return <IntervalEditor config={config} />;
}

function IntervalEditor({ config }: { config: AppConfig }) {
  const saveConfig = useAppStore((state) => state.saveConfig);
  const reportError = useAppStore((state) => state.reportError);
  const serverDate = useAppStore((state) => state.serverDate);
  const saveAction = useAsyncAction("interval-save");
  const { message } = AntdApp.useApp();

  const [draft, setDraft] = useState<IntervalPlan>(() => clonePlan(config.interval));
  const [modeEnabled, setModeEnabled] = useState(config.active_mode === "interval");
  const [builtinSounds, setBuiltinSounds] = useState<SoundMeta[]>([]);
  const [saveAttempted, setSaveAttempted] = useState(false);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);

  const baselineKey = useMemo(() => JSON.stringify(config.interval), [config.interval]);
  const draftKey = JSON.stringify(draft);
  const baselineMode = config.active_mode === "interval";
  const dirty = draftKey !== baselineKey || modeEnabled !== baselineMode;

  const preview = useMemo(() => buildIntervalPreview(draft), [draft]);
  const validation = useMemo(() => validateIntervalPlan(draft), [draft]);
  const showValidation = saveAttempted || dirty;
  const previewDate = serverDate ?? dayjs().format("YYYY-MM-DD");
  const activeToday = isDateActive(draft.validity, previewDate);

  // 外部配置变化（导入/其他页面保存）时，只在没有未保存草稿的情况下同步。
  useEffect(() => {
    if (dirty) {
      return;
    }
    setDraft(clonePlan(config.interval));
    setModeEnabled(config.active_mode === "interval");
  }, [baselineKey, baselineMode, config.interval, config.active_mode, dirty]);

  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }
    let cancelled = false;
    void ipc
      .getBuiltinSounds()
      .then((sounds) => {
        if (!cancelled) {
          setBuiltinSounds(sounds);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          reportError(error);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [reportError]);

  const updateValidity = useCallback((patch: Partial<ScheduleValidity>) => {
    setDraft((current) => ({
      ...current,
      validity: { ...current.validity, ...patch },
    }));
    setBackendError(null);
  }, []);

  const updatePlan = useCallback((patch: Partial<IntervalPlan>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setBackendError(null);
  }, []);

  const resetDraft = useCallback(() => {
    setDraft(clonePlan(config.interval));
    setModeEnabled(config.active_mode === "interval");
    setSaveAttempted(false);
    setBackendError(null);
  }, [config.active_mode, config.interval]);

  const guard = useUnsavedLeaveGuard(dirty, resetDraft);

  /** 铃声下拉：默认 + 静音 + 后端内置 + 自定义 + 当前未知 id。 */
  const soundOptions = useMemo<SoundOptionGroup[]>(() => {
    const known = new Set<string>([DEFAULT_SOUND_VALUE, "silent"]);
    const groups: SoundOptionGroup[] = [
      {
        label: "通用",
        options: [
          { value: DEFAULT_SOUND_VALUE, label: "跟随全局默认铃声" },
          { value: "silent", label: "静音（只发通知/全屏）" },
        ],
      },
    ];
    if (builtinSounds.length > 0) {
      groups.push({
        label: "内置铃声",
        options: builtinSounds.map((sound) => {
          known.add(sound.id);
          return { value: sound.id, label: sound.name };
        }),
      });
    }
    if (config.sound.sounds.length > 0) {
      groups.push({
        label: "自定义铃声",
        options: config.sound.sounds.map((sound) => {
          known.add(sound.id);
          return { value: sound.id, label: sound.name };
        }),
      });
    }
    const unknown = Array.from(
      new Set(
        [draft.start_sound_id, draft.break_sound_id, draft.resume_sound_id].filter(
          (id): id is string => Boolean(id) && !known.has(id as string),
        ),
      ),
    );
    if (unknown.length > 0) {
      groups.push({
        label: "当前配置中但不可用的铃声",
        options: unknown.map((id) => ({ value: id, label: `${id}（未找到）` })),
      });
    }
    return groups;
  }, [builtinSounds, config.sound.sounds, draft.start_sound_id, draft.break_sound_id, draft.resume_sound_id]);

  const soundLabel = useCallback(
    (soundId: string | null): string => {
      if (soundId === null) {
        return "默认铃声";
      }
      if (soundId === "silent") {
        return "静音";
      }
      const match =
        builtinSounds.find((sound) => sound.id === soundId) ??
        config.sound.sounds.find((sound) => sound.id === soundId);
      return match?.name ?? soundId;
    },
    [builtinSounds, config.sound.sounds],
  );

  const weekdayValues = draft.validity.weekdays
    .map((enabled, index) => (enabled ? index : -1))
    .filter((index) => index >= 0);

  const fieldError = (key: keyof typeof validation.fieldErrors): string | undefined =>
    showValidation ? validation.fieldErrors[key] : undefined;

  const handleSave = async () => {
    setSaveAttempted(true);
    setBackendError(null);

    if (!validation.ok) {
      message.error("配置有误，请先修正标记的问题");
      return;
    }
    if (preview.exceedsLimit) {
      message.error(
        `单日事件数 ${preview.eventCount} 超过上限 ${MAX_INTERVAL_EVENTS}，请缩短时段或增大专注/休息时长`,
      );
      return;
    }

    const nextMode: ActiveMode = modeEnabled
      ? "interval"
      : config.active_mode === "interval"
        ? "timetable"
        : config.active_mode;
    const nextConfig: AppConfig = {
      ...config,
      active_mode: nextMode,
      interval: draft,
    };

    const saved = await saveAction.run(() => saveConfig(nextConfig));
    if (!saved) {
      const error = useAppStore.getState().lastError;
      setBackendError(error?.message ?? "保存失败，请稍后重试");
      return;
    }

    setDraft(clonePlan(saved.interval));
    setModeEnabled(saved.active_mode === "interval");
    setSaveAttempted(false);
    message.success(
      saved.active_mode === "interval"
        ? "间隔配置已保存，当前启用间隔模式"
        : "间隔配置已保存（当前启用固定课表）",
    );
  };

  const modeSummary = modeEnabled
    ? config.active_mode === "interval"
      ? "间隔模式正在启用"
      : "保存后启用间隔模式"
    : config.active_mode === "interval"
      ? "保存后切换到固定课表"
      : "固定课表正在启用";

  return (
    <div className="interval-page">
      <PageHeader
        title="间隔"
        description="在单日时段内按「专注 → 休息 → 专注」循环，适合番茄工作法。"
        icon={<FieldTimeOutlined />}
        extra={
          <Space wrap>
            <Tag color={dirty ? "orange" : "green"}>{dirty ? "有未保存修改" : "已保存"}</Tag>
            <Button
              icon={<ReloadOutlined />}
              onClick={() => setResetOpen(true)}
              disabled={!dirty || saveAction.pending}
            >
              重新载入
            </Button>
            <Button
              type="primary"
              icon={<SaveOutlined />}
              loading={saveAction.pending}
              onClick={() => {
                void handleSave();
              }}
            >
              保存配置
            </Button>
          </Space>
        }
      />

      <Alert
        type="info"
        showIcon
        className="interval-relation-alert"
        message="间隔模式与固定课表二选一启用"
        description="同一时间只会按一种模式打铃。切换模式只改变 active_mode，不会删除另一套配置；课表始终保留，可随时切回。"
      />

      {backendError ? (
        <Alert
          type="error"
          showIcon
          closable
          className="interval-message-alert"
          message="后端未接受本次保存"
          description={backendError}
          onClose={() => setBackendError(null)}
        />
      ) : null}

      {showValidation && !validation.ok ? (
        <Alert
          type="error"
          showIcon
          className="interval-message-alert"
          message="请修正以下配置问题后再保存"
          description={
            <ul className="interval-error-list">
              {validation.messages.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          }
        />
      ) : null}

      {modeEnabled !== baselineMode ? (
        <Alert
          type="warning"
          showIcon
          className="interval-message-alert"
          message="模式切换尚未保存"
          description={
            modeEnabled
              ? "保存后开始启用间隔模式；固定课表的课程、铃声与生效规则都会保留。"
              : "保存后开始启用固定课表；间隔模式的全部参数都会保留，可随时切回。"
          }
        />
      ) : null}

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={14}>
          <Card
            title="模式与节奏"
            className="interval-card"
            extra={<Tag color={modeEnabled ? "blue" : "default"}>{modeSummary}</Tag>}
          >
            <Field
              label="启用的时间模式"
              hint="切换后需点击「保存配置」才会生效。"
            >
              <Segmented
                block
                value={modeEnabled ? "interval" : "timetable"}
                onChange={(value) => {
                  setModeEnabled(value === "interval");
                  setBackendError(null);
                }}
                options={[
                  { label: "固定课表", value: "timetable" },
                  { label: "间隔模式", value: "interval" },
                ]}
              />
            </Field>

            <Divider className="interval-divider" />

            <Row gutter={16}>
              <Col xs={24} sm={12}>
                <Field
                  label="专注时长"
                  required
                  hint="1–180 分钟，默认 45。"
                  error={fieldError("work_min")}
                >
                  <InputNumber
                    aria-label="专注时长（分钟）"
                    min={1}
                    max={180}
                    step={1}
                    precision={0}
                    value={draft.work_min}
                    onChange={(value) =>
                      updatePlan({ work_min: typeof value === "number" ? value : 0 })
                    }
                    addonAfter="分钟"
                    style={{ width: "100%" }}
                  />
                </Field>
              </Col>
              <Col xs={24} sm={12}>
                <Field
                  label="休息时长"
                  required
                  hint="1–60 分钟，默认 10。"
                  error={fieldError("break_min")}
                >
                  <InputNumber
                    aria-label="休息时长（分钟）"
                    min={1}
                    max={60}
                    step={1}
                    precision={0}
                    value={draft.break_min}
                    onChange={(value) =>
                      updatePlan({ break_min: typeof value === "number" ? value : 0 })
                    }
                    addonAfter="分钟"
                    style={{ width: "100%" }}
                  />
                </Field>
              </Col>
            </Row>

            <Space wrap size={8} className="interval-presets">
              <Typography.Text type="secondary">快捷节奏：</Typography.Text>
              <Button size="small" onClick={() => updatePlan({ work_min: 25, break_min: 5 })}>
                番茄 25 / 5
              </Button>
              <Button size="small" onClick={() => updatePlan({ work_min: 45, break_min: 10 })}>
                课堂 45 / 10
              </Button>
              <Button size="small" onClick={() => updatePlan({ work_min: 50, break_min: 10 })}>
                工作 50 / 10
              </Button>
            </Space>
          </Card>

          <Card title="每日时段" className="interval-card">
            <Row gutter={16}>
              <Col xs={24} sm={12}>
                <Field label="开始时间" required error={fieldError("start_time")}>
                  <TimeInput
                    value={draft.start_time}
                    onChange={(value) => updatePlan({ start_time: value ?? "" })}
                    minuteStep={1}
                  />
                </Field>
              </Col>
              <Col xs={24} sm={12}>
                <Field
                  label="结束时间"
                  required
                  hint="必须晚于开始时间；v0.1 不支持跨午夜。"
                  error={fieldError("end_time")}
                >
                  <TimeInput
                    value={draft.end_time}
                    onChange={(value) => updatePlan({ end_time: value ?? "" })}
                    minuteStep={1}
                  />
                </Field>
              </Col>
            </Row>
            <Typography.Text type="secondary">
              单日单时段。上午/下午、午休等复杂安排请使用固定课表表达。
            </Typography.Text>
          </Card>

          <Card title="生效规则" className="interval-card">
            <Field
              label="生效星期"
              required
              hint="至少选择一天；默认周一至周五。"
              error={fieldError("validity.weekdays")}
            >
              <Checkbox.Group
                value={weekdayValues}
                options={WEEKDAY_LABELS.map((label, index) => ({ label, value: index }))}
                onChange={(values) => {
                  const selected = new Set(values.map((value) => Number(value)));
                  const weekdays = [0, 1, 2, 3, 4, 5, 6].map((index) =>
                    selected.has(index),
                  ) as Weekdays;
                  updateValidity({ weekdays });
                }}
              />
            </Field>

            <Divider className="interval-divider" />

            <Field
              label="日期期限"
              hint="可选；起止日期均包含当天，留空表示长期有效。"
              error={fieldError("validity.start_date") ?? fieldError("validity.end_date")}
            >
              <DateRangeInput
                value={[draft.validity.start_date, draft.validity.end_date]}
                onChange={([start, end]) =>
                  updateValidity({ start_date: start, end_date: end })
                }
              />
            </Field>

            <Divider className="interval-divider" />

            <Field
              label="跳过日期"
              hint="节假日、临时请假等；这些日期不会打铃。"
              error={fieldError("validity.skip_dates")}
            >
              <DateListInput
                value={draft.validity.skip_dates}
                onChange={(dates) => updateValidity({ skip_dates: dates })}
              />
            </Field>
          </Card>

          <Card title="铃声" className="interval-card">
            <Field
              label="开始专注铃声"
              hint="每轮专注开始时播放；null = 跟随全局默认。"
            >
              <Select
                aria-label="开始专注铃声"
                value={draft.start_sound_id ?? DEFAULT_SOUND_VALUE}
                options={soundOptions}
                onChange={(value) =>
                  updatePlan({
                    start_sound_id: value === DEFAULT_SOUND_VALUE ? null : value,
                  })
                }
                style={{ width: "100%" }}
              />
            </Field>

            <Divider className="interval-divider" />

            <Field label="休息开始铃声" hint="每轮休息开始时播放。">
              <Select
                aria-label="休息开始铃声"
                value={draft.break_sound_id ?? DEFAULT_SOUND_VALUE}
                options={soundOptions}
                onChange={(value) =>
                  updatePlan({
                    break_sound_id: value === DEFAULT_SOUND_VALUE ? null : value,
                  })
                }
                style={{ width: "100%" }}
              />
            </Field>

            <Divider className="interval-divider" />

            <Field
              label="继续专注铃声"
              hint="休息结束与下一轮专注同一分钟；预览按契约合并为一次「专注开始」事件。"
            >
              <Select
                aria-label="继续专注铃声"
                value={draft.resume_sound_id ?? DEFAULT_SOUND_VALUE}
                options={soundOptions}
                onChange={(value) =>
                  updatePlan({
                    resume_sound_id: value === DEFAULT_SOUND_VALUE ? null : value,
                  })
                }
                style={{ width: "100%" }}
              />
            </Field>
          </Card>
        </Col>

        <Col xs={24} lg={10}>
          <Card
            title="当天预览"
            className="interval-preview-card"
            extra={<Tag icon={<ClockCircleOutlined />}>{previewDate}</Tag>}
          >
            {!preview.ok ? (
              <Alert
                type="error"
                showIcon
                message="无法生成时间线"
                description={preview.error}
              />
            ) : (
              <>
                {!activeToday ? (
                  <Alert
                    type="warning"
                    showIcon
                    className="interval-preview-alert"
                    message="今天不在生效范围"
                    description="预览仍按配置展示，但今天不会打铃；可在左侧调整星期、日期期限或跳过日期。"
                  />
                ) : null}

                {preview.exceedsLimit ? (
                  <Alert
                    type="error"
                    showIcon
                    className="interval-preview-alert"
                    message={`事件数 ${preview.eventCount} 超过上限 ${MAX_INTERVAL_EVENTS}`}
                    description="保存会被拒绝。请缩短时段，或增大专注/休息时长。"
                  />
                ) : null}

                <Row gutter={12}>
                  <Col span={12}>
                    <Statistic title="总轮数" value={preview.rounds} suffix="轮" />
                  </Col>
                  <Col span={12}>
                    <Statistic
                      title="事件数"
                      value={`${preview.eventCount} / ${MAX_INTERVAL_EVENTS}`}
                      valueStyle={preview.exceedsLimit ? { color: "var(--app-danger)" } : undefined}
                    />
                  </Col>
                </Row>

                <Descriptions size="small" column={1} className="interval-preview-summary">
                  <Descriptions.Item label="总专注时长">
                    {formatDuration(preview.focusMinutes)}
                  </Descriptions.Item>
                  <Descriptions.Item label="总休息时长">
                    {formatDuration(preview.breakMinutes)}
                  </Descriptions.Item>
                  <Descriptions.Item label="每日时段">
                    {draft.start_time}–{draft.end_time}
                  </Descriptions.Item>
                </Descriptions>

                <Typography.Text type="secondary" className="interval-preview-note">
                  最后不足一轮时按契约截断，不生成残缺事件；休息结束与下一轮专注同分钟时只保留一次事件。
                </Typography.Text>

                <Divider className="interval-divider" />

                {preview.events.length === 0 ? (
                  <EmptyState
                    title="没有生成任何事件"
                    description="请检查时段是否过短，或专注/休息时长是否超过时段长度。"
                  />
                ) : (
                  <List
                    size="small"
                    className="interval-preview-list"
                    dataSource={preview.events.slice(0, MAX_INTERVAL_EVENTS)}
                    renderItem={(event) => (
                      <List.Item
                        className="interval-preview-item"
                        actions={[
                          <Typography.Text key="sound" type="secondary">
                            {soundLabel(event.sound_id)}
                          </Typography.Text>,
                        ]}
                      >
                        <Space size={8} wrap>
                          <Tag
                            className="interval-time-tag"
                            color={event.kind === "focus_start" ? "blue" : "green"}
                          >
                            {event.at}
                          </Tag>
                          <span>
                            {eventKindLabel(event.kind)} · {event.label}
                          </span>
                        </Space>
                      </List.Item>
                    )}
                  />
                )}
                {preview.events.length > MAX_INTERVAL_EVENTS ? (
                  <Typography.Text type="secondary">
                    仅显示前 {MAX_INTERVAL_EVENTS} 条事件。
                  </Typography.Text>
                ) : null}
              </>
            )}
          </Card>

          {!preview.ok ? (
            <Alert
              type="info"
              showIcon
              className="interval-preview-alert"
              icon={<WarningOutlined />}
              message="修改左侧参数后，这里会实时更新"
            />
          ) : null}
        </Col>
      </Row>

      <ConfirmDialog
        open={guard.open}
        title="放弃未保存的更改？"
        content="当前间隔配置有未保存的修改，离开本页后这些修改会丢失。"
        confirmText="放弃并离开"
        cancelText="继续编辑"
        danger
        onConfirm={guard.confirmLeave}
        onCancel={guard.cancelLeave}
      />

      <ConfirmDialog
        open={resetOpen}
        title="重新载入已保存的配置？"
        content="当前未保存的修改会被丢弃，表单恢复为最近一次保存的内容。"
        confirmText="重新载入"
        cancelText="取消"
        danger
        onConfirm={() => {
          resetDraft();
          setResetOpen(false);
        }}
        onCancel={() => setResetOpen(false)}
      />
    </div>
  );
}

export default IntervalPage;
