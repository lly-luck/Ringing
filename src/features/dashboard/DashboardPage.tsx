/**
 * 仪表盘（S6-a1）。
 *
 * 数据全部来自 S5 的 store / 后端事件：
 * - 倒计时来自 `runtime://tick`（每秒刷新，不使用前端定时器）；
 * - 时间线来自 `runtime://timeline`，并由 tick 补齐实时状态；
 * - 当前/下一节用 tick 的服务器时间推导，避免浏览器时钟偏差。
 *
 * 窗口隐藏再显示时，通过 `bootstrap` 立即重新对齐（tick 在下一秒继续）。
 */

import {
  CalendarOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  DashboardOutlined,
  HeartOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SettingOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import { Alert, App as AntdApp, Button, Card, Col, List, Row, Space, Switch, Tag, Typography } from "antd";
import { useEffect } from "react";
import { useNavigate } from "react-router-dom";

import { EmptyState, PageHeader, StatusBadge, TimelineStatusTag } from "../../components";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import {
  eventKindLabel,
  formatCountdown,
  formatCountdownClock,
  formatDateLabel,
  runtimeStatusDescription,
  runtimeStatusLabel,
} from "../../lib/format";
import type { RuntimeStatus, TimelineEvent } from "../../lib/types";
import { useAppStore } from "../../stores/app";
import {
  describeConfigProblem,
  describeCurrentNext,
  describeInactiveReason,
  isGatedStatus,
  pickHealthHint,
  summarizeTimeline,
} from "./dashboardModel";
import "./dashboard.css";

function describeSound(soundId: string | null): string {
  if (soundId === null) {
    return "默认铃声";
  }
  if (soundId === "silent") {
    return "静音";
  }
  if (soundId.startsWith("custom:")) {
    return "自定义铃声";
  }
  if (soundId.startsWith("builtin:")) {
    return "内置铃声";
  }
  return soundId;
}

function timelineKey(event: TimelineEvent): string {
  return `${event.date}|${event.id}|${event.at}`;
}

interface StatusAlertProps {
  status: RuntimeStatus;
  inactiveReason: string | null;
  errorMessage: string | null;
}

/** 运行状态的大字/彩色提示；状态变化立即可见，不只靠颜色。 */
function StatusAlert({ status, inactiveReason, errorMessage }: StatusAlertProps) {
  switch (status) {
    case "running":
      // 运行中的大号状态文字已足够，避免同一状态重复三次。
      return null;
    case "disabled":
      return (
        <Alert
          type="warning"
          showIcon
          icon={<WarningOutlined />}
          message="打铃已关闭"
          description="不会响铃或弹提示。重新开启后从下一个未来事件开始，不补响关闭期间的铃声。"
        />
      );
    case "paused_today":
      return (
        <Alert
          type="warning"
          showIcon
          icon={<PauseCircleOutlined />}
          message="已暂停今天"
          description="今天剩余时间不会打铃，明天自动恢复；恢复后不会补响暂停期间的铃声。"
        />
      );
    case "inactive_day":
      return (
        <Alert
          type="info"
          showIcon
          icon={<CalendarOutlined />}
          message="今天未生效"
          description={inactiveReason ?? "今天不在课表/间隔的生效范围内。"}
        />
      );
    case "onboarding":
      return (
        <Alert
          type="info"
          showIcon
          icon={<ClockCircleOutlined />}
          message="等待完成首次设置"
          description="向导完成前不会打铃，避免配置时突然响铃。"
        />
      );
    case "error":
      return (
        <Alert
          type="error"
          showIcon
          icon={<WarningOutlined />}
          message="运行异常"
          description={errorMessage ?? "调度遇到问题，请检查配置或日志。"}
        />
      );
  }
}

export function DashboardPage() {
  const config = useAppStore((state) => state.config);
  const runtime = useAppStore((state) => state.runtime);
  const status = useAppStore((state) => state.status);
  const nextEvent = useAppStore((state) => state.nextEvent);
  const secondsUntil = useAppStore((state) => state.secondsUntil);
  const pausedToday = useAppStore((state) => state.pausedToday);
  const serverDate = useAppStore((state) => state.serverDate);
  const serverTime = useAppStore((state) => state.serverTime);
  const refresh = useAppStore((state) => state.refresh);
  const setEnabled = useAppStore((state) => state.setEnabled);
  const setPausedToday = useAppStore((state) => state.setPausedToday);

  const enabledAction = useAsyncAction("dashboard-enabled");
  const pauseAction = useAsyncAction("dashboard-pause");
  const { message } = AntdApp.useApp();
  const navigate = useNavigate();

  // 窗口隐藏到托盘再打开时，立即用 bootstrap 对齐，避免依赖前端定时器。
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [refresh]);

  const timeline = runtime?.timeline ?? [];
  const summary = summarizeTimeline(timeline);
  const gated = isGatedStatus(status);
  const healthHint = pickHealthHint(serverTime);
  const currentNext = describeCurrentNext(config, serverDate, serverTime, nextEvent);
  const inactiveReason =
    status === "inactive_day" ? describeInactiveReason(config, serverDate) : null;
  const configProblem = describeConfigProblem(config);
  const fixPath = config?.active_mode === "interval" ? "/interval" : "/timetable";
  const fixLabel = config?.active_mode === "interval" ? "去调整间隔" : "去调整课表";

  if (!config) {
    return (
      <div className="dashboard-page">
        <PageHeader
          title="仪表盘"
          description="查看当前状态、下一铃倒计时与今日时间线。"
          icon={<DashboardOutlined />}
        />
        <EmptyState
          title="配置尚未加载"
          description="请重新加载配置；如果问题持续，请检查数据目录中的 config.json。"
          action={
            <Button type="primary" icon={<ReloadOutlined />} onClick={() => void refresh()}>
              重新加载
            </Button>
          }
        />
      </div>
    );
  }

  const toggleEnabled = async (checked: boolean) => {
    await enabledAction.run(async () => {
      await setEnabled(checked);
      void message.success(
        checked
          ? "打铃总开关已开启，将按计划打铃。"
          : "打铃总开关已关闭，不会响铃或弹提示。",
      );
    });
  };

  const togglePaused = async () => {
    const nextPaused = !pausedToday;
    await pauseAction.run(async () => {
      await setPausedToday(nextPaused);
      void message.success(
        nextPaused
          ? "已暂停今天，明天自动恢复；暂停期间不会补响。"
          : "已恢复今天，从下一个未来事件开始打铃。",
      );
    });
  };

  const nextDateLabel =
    nextEvent && serverDate && nextEvent.date !== serverDate
      ? formatDateLabel(nextEvent.date)
      : null;

  const renderNextEmpty = () => {
    if (configProblem) {
      return (
        <EmptyState
          title="配置不完整"
          description={configProblem}
          action={
            <Button type="primary" onClick={() => navigate(fixPath)}>
              {fixLabel}
            </Button>
          }
        />
      );
    }
    if (status === "inactive_day") {
      return (
        <EmptyState
          title="今天未生效"
          description={inactiveReason ?? "今天不在课表/间隔的生效范围内。"}
          action={
            <Button type="primary" onClick={() => navigate(fixPath)}>
              {fixLabel}
            </Button>
          }
        />
      );
    }
    if (summary.total > 0 && summary.upcoming === 0) {
      const missedOnly = summary.fired === 0 && summary.missed > 0;
      return (
        <EmptyState
          title={missedOnly ? "今天的铃声已错过" : "今天的铃声已全部过去"}
          description={`已响铃 ${summary.fired} 个，已错过 ${summary.missed} 个。错过的铃声不会补响；明天会按配置继续。`}
          action={
            <Button onClick={() => navigate("/settings")} icon={<SettingOutlined />}>
              查看设置
            </Button>
          }
        />
      );
    }
    return (
      <EmptyState
        title="未来 7 天没有安排"
        description="检查课表/间隔的生效星期、日期范围，或先完成首次设置。"
        action={
          <Button type="primary" onClick={() => navigate(fixPath)}>
            {fixLabel}
          </Button>
        }
      />
    );
  };

  return (
    <div className="dashboard-page">
      <PageHeader
        title="仪表盘"
        description="查看当前状态、下一铃倒计时与今日时间线。"
        icon={<DashboardOutlined />}
        extra={
          <Space wrap>
            <Space size={8} className="dashboard-switch">
              <Typography.Text>打铃总开关</Typography.Text>
              <Switch
                checked={config.enabled}
                loading={enabledAction.pending}
                onChange={(checked) => {
                  void toggleEnabled(checked);
                }}
                aria-label="打铃总开关"
              />
              <Typography.Text strong>{config.enabled ? "开" : "关"}</Typography.Text>
            </Space>
            <Button
              icon={pausedToday ? <PlayCircleOutlined /> : <PauseCircleOutlined />}
              loading={pauseAction.pending}
              onClick={() => {
                void togglePaused();
              }}
            >
              {pausedToday ? "恢复今天" : "暂停今天"}
            </Button>
          </Space>
        }
      />

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={9}>
          <Card
            className="dashboard-stat-card dashboard-status-card"
            title="运行状态"
            extra={<StatusBadge status={status} />}
          >
            <Space direction="vertical" size={12} style={{ width: "100%" }}>
              <div className="dashboard-status-lead" aria-live="polite">
                <span className="dashboard-status-label">{runtimeStatusLabel(status)}</span>
              </div>
              <Typography.Paragraph type="secondary" className="dashboard-hint">
                {runtimeStatusDescription(status)}
              </Typography.Paragraph>
              <StatusAlert
                status={status}
                inactiveReason={inactiveReason}
                errorMessage={runtime?.last_error?.message ?? null}
              />
              {status === "onboarding" ? (
                <Button type="primary" onClick={() => navigate("/onboarding")}>
                  继续首次设置
                </Button>
              ) : null}
              {status === "inactive_day" ? (
                <Button onClick={() => navigate(fixPath)}>{fixLabel}</Button>
              ) : null}
            </Space>
          </Card>
        </Col>

        <Col xs={24} lg={15}>
          <Card
            className="dashboard-stat-card dashboard-next-card"
            title="下一铃"
            extra={
              gated ? (
                <Tag color="warning" icon={<PauseCircleOutlined />}>
                  当前不会响铃
                </Tag>
              ) : (
                <Tag color="success" icon={<CheckCircleOutlined />}>
                  会按时响铃
                </Tag>
              )
            }
          >
            {nextEvent ? (
              <div className="dashboard-next">
                <div
                  className="dashboard-next-clock"
                  role="timer"
                  aria-label={`距离下一铃还有 ${formatCountdown(secondsUntil)}`}
                >
                  {formatCountdownClock(secondsUntil ?? nextEvent.seconds_until)}
                </div>
                <div className="dashboard-next-title">
                  <Typography.Text strong>
                    {eventKindLabel(nextEvent.kind)} · {nextEvent.label}
                  </Typography.Text>
                  <Tag>{nextDateLabel ? `${nextDateLabel} ${nextEvent.at}` : nextEvent.at}</Tag>
                </div>
                <Typography.Text type="secondary">
                  还有 {formatCountdown(secondsUntil ?? nextEvent.seconds_until)}
                  {gated ? `；当前状态为「${runtimeStatusLabel(status)}」，不会响铃。` : "。"}
                </Typography.Text>
              </div>
            ) : (
              renderNextEmpty()
            )}
          </Card>
        </Col>
      </Row>

      <Row gutter={[16, 16]} className="dashboard-context-row">
        <Col xs={24} lg={15}>
          <Card
            className="dashboard-context-card"
            title="当前 / 下一节"
            extra={
              <Tag icon={<CalendarOutlined />}>
                {config.active_mode === "timetable" ? "固定课表" : "间隔模式"}
              </Tag>
            }
          >
            <Space direction="vertical" size={10} style={{ width: "100%" }}>
              <Typography.Text strong className="dashboard-context-current">
                {currentNext.current ?? "正在同步当前时间…"}
              </Typography.Text>
              <Typography.Text type={currentNext.next ? undefined : "secondary"}>
                {currentNext.next ?? "完成首次设置后显示下一节。"}
              </Typography.Text>
            </Space>
          </Card>
        </Col>
        <Col xs={24} lg={9}>
          <Card
            className="dashboard-context-card dashboard-health-card"
            title={
              <Space size={8}>
                <HeartOutlined />
                <span>健康提示</span>
              </Space>
            }
          >
            <Typography.Paragraph className="dashboard-health-text" strong>
              {healthHint}
            </Typography.Paragraph>
            <Typography.Text type="secondary">
              每 30 秒轮换一条；上完一节课记得起身活动。
            </Typography.Text>
          </Card>
        </Col>
      </Row>

      <Card
        className="dashboard-timeline"
        title={`今日时间线 · ${formatDateLabel(runtime?.date ?? serverDate)}`}
        extra={
          <Typography.Text type="secondary">
            {summary.upcoming} 个待响铃 · {summary.total} 个事件
          </Typography.Text>
        }
      >
        {summary.missed > 0 ? (
          <Alert
            type="warning"
            showIcon
            className="dashboard-timeline-alert"
            message={`有 ${summary.missed} 个提醒已错过`}
            description="应用未运行、睡眠或系统卡顿超过 90 秒时不会补响；可查看日志或调整时间表。"
          />
        ) : null}

        {timeline.length === 0 ? (
          status === "inactive_day" ? (
            <EmptyState
              title="今天未生效"
              description={inactiveReason ?? "今天不在课表/间隔的生效范围内。"}
              action={<Button onClick={() => navigate(fixPath)}>{fixLabel}</Button>}
            />
          ) : configProblem ? (
            <EmptyState
              title="配置不完整"
              description={configProblem}
              action={<Button onClick={() => navigate(fixPath)}>{fixLabel}</Button>}
            />
          ) : (
            <EmptyState
              title="今天没有事件"
              description="检查课表/间隔是否在今天生效，或先完成首次设置。"
              action={
                <Button type="primary" onClick={() => navigate(fixPath)}>
                  {fixLabel}
                </Button>
              }
            />
          )
        ) : (
          <List
            dataSource={timeline}
            renderItem={(event) => {
              const key = timelineKey(event);
              const isNext = nextEvent?.key === key;
              return (
                <List.Item
                  key={key}
                  className={isNext ? "dashboard-timeline-next" : undefined}
                  actions={[<TimelineStatusTag key="status" status={event.status} />]}
                >
                  <List.Item.Meta
                    avatar={<span className="timeline-time">{event.at}</span>}
                    title={
                      <span className="timeline-event-label">
                        {eventKindLabel(event.kind)} · {event.label}
                        {isNext ? (
                          <Tag color="processing" className="timeline-next-tag">
                            下一铃
                          </Tag>
                        ) : null}
                      </span>
                    }
                    description={`${describeSound(event.sound_id)} · ${
                      event.notify ? "通知" : "无通知"
                    }${event.overlay ? " · 全屏" : ""}`}
                  />
                </List.Item>
              );
            }}
          />
        )}
      </Card>
    </div>
  );
}

export default DashboardPage;
