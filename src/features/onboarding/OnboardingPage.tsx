/**
 * 首次向导（S6-a1）：5 步完成设置并开始打铃。
 *
 * 步骤：欢迎 → 选择预设 → 铃声试听与音量 → 通知/全屏 → 开机自启/启动最小化。
 * 完成或跳过都写入 `first_run_completed=true`；在此之前调度器状态为
 * `onboarding`，会推进事件但不触发（S5 附录 D 约定，不使用 `set_paused_today`
 * 以免把暂停持久化到当天）。
 */

import {
  BellOutlined,
  CheckCircleOutlined,
  DesktopOutlined,
  NotificationOutlined,
  PlayCircleOutlined,
  RocketOutlined,
} from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Descriptions,
  Form,
  Radio,
  Select,
  Slider,
  Space,
  Steps,
  Switch,
  Tag,
  Typography,
} from "antd";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";

import { ipc } from "../../lib/ipc";
import { DEFAULT_SOUND_ID, type SoundMeta } from "../../lib/types";
import { useAppStore } from "../../stores/app";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import {
  PRESET_OPTIONS,
  buildOnboardingConfig,
  buildSafeConfig,
  type PresetKey,
} from "./presets";
import "./onboarding.css";

const STEP_ITEMS = [
  { title: "欢迎" },
  { title: "预设" },
  { title: "铃声" },
  { title: "提醒" },
  { title: "启动" },
];

const SAFE_DEFAULT_NOTES = [
  "打铃总开关开启，按当前课表/间隔运行",
  "铃声与系统通知开启",
  "全屏提醒关闭，避免突然打断",
  "开机自启关闭，可稍后在设置页开启",
];

export function OnboardingPage() {
  const config = useAppStore((state) => state.config);
  const saveConfig = useAppStore((state) => state.saveConfig);
  const reportError = useAppStore((state) => state.reportError);
  const { message } = AntdApp.useApp();
  const navigate = useNavigate();

  const finishAction = useAsyncAction("onboarding-finish");
  const skipAction = useAsyncAction("onboarding-skip");
  const previewAction = useAsyncAction("onboarding-preview");

  const [current, setCurrent] = useState(0);
  const [preset, setPreset] = useState<PresetKey>("student");
  const [soundId, setSoundId] = useState(() =>
    config && config.sound.default_sound_id !== "silent"
      ? config.sound.default_sound_id
      : DEFAULT_SOUND_ID,
  );
  const [volume, setVolume] = useState(() => config?.sound.master_volume ?? 70);
  const [notificationsEnabled, setNotificationsEnabled] = useState(
    () => config?.notifications.enabled ?? true,
  );
  const [overlayEnabled, setOverlayEnabled] = useState(() => config?.overlay.enabled ?? false);
  const [autostart, setAutostart] = useState(() => config?.general.autostart ?? false);
  const [startMinimized, setStartMinimized] = useState(
    () => config?.general.start_minimized ?? false,
  );
  const [builtinSounds, setBuiltinSounds] = useState<SoundMeta[]>([]);

  // 已完成的配置不应再停留在向导页；也避免“向导打开但调度未暂停”的情况。
  useEffect(() => {
    if (config?.first_run_completed) {
      navigate("/dashboard", { replace: true });
    }
  }, [config?.first_run_completed, navigate]);

  useEffect(() => {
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

  const soundOptions = useMemo(() => {
    const merged: SoundMeta[] = [...builtinSounds];
    for (const sound of config?.sound.sounds ?? []) {
      if (!merged.some((item) => item.id === sound.id)) {
        merged.push(sound);
      }
    }
    return merged;
  }, [builtinSounds, config?.sound.sounds]);

  // 配置中的默认铃声可能已被删除或是静音；回退到第一个可用选项。
  useEffect(() => {
    if (soundOptions.length > 0 && !soundOptions.some((sound) => sound.id === soundId)) {
      setSoundId(soundOptions[0].id);
    }
  }, [soundOptions, soundId]);

  if (!config) {
    return null;
  }

  const selectedPreset = PRESET_OPTIONS.find((option) => option.key === preset) ?? PRESET_OPTIONS[0];
  const selectedSound = soundOptions.find((sound) => sound.id === soundId);
  const soundLabel = selectedSound?.name ?? "默认铃声";
  const isLastStep = current === STEP_ITEMS.length - 1;

  const goNext = () => {
    if (!isLastStep) {
      setCurrent((value) => value + 1);
    }
  };

  const goBack = () => {
    setCurrent((value) => Math.max(0, value - 1));
  };

  const previewSound = async () => {
    await previewAction.run(async () => {
      await ipc.previewSound({ sound_id: soundId, volume, duration_sec: 5 });
      void message.success(`正在试听「${soundLabel}」…`);
    });
  };

  const finish = async () => {
    const saved = await finishAction.run(async () => {
      const next = buildOnboardingConfig({
        base: config,
        preset,
        soundId,
        volume,
        notificationsEnabled,
        overlayEnabled,
        autostart,
        startMinimized,
      });
      const result = await saveConfig(next);
      void message.success("设置完成，已开始按计划打铃。");
      return result;
    });
    if (saved) {
      navigate("/dashboard", { replace: true });
    }
  };

  const skip = async () => {
    const saved = await skipAction.run(async () => {
      const result = await saveConfig(buildSafeConfig(config));
      void message.success("已使用安全默认值开始，可随时在设置中修改。");
      return result;
    });
    if (saved) {
      navigate("/dashboard", { replace: true });
    }
  };

  const renderStep = () => {
    switch (current) {
      case 0:
        return (
          <div className="onboarding-welcome">
            <div className="onboarding-hero" aria-hidden>
              铃
            </div>
            <Typography.Title level={2} className="onboarding-title">
              像学校一样，到点提醒你上课和休息
            </Typography.Title>
            <Typography.Paragraph type="secondary" className="onboarding-lead">
              两分钟内完成设置，下一铃会显示在仪表盘。所有数据保存在本机，离线可用。
            </Typography.Paragraph>
            <Alert
              type="info"
              showIcon
              icon={<BellOutlined />}
              message="向导期间不会打铃"
              description="完成或跳过向导后才会开始调度，避免配置时突然响铃。"
            />
          </div>
        );

      case 1:
        return (
          <div className="onboarding-step">
            <div>
              <Typography.Title level={4} className="onboarding-step-title">
                选择适合你的节奏
              </Typography.Title>
              <Typography.Text type="secondary">
                预设会生成一套可继续修改的课表或间隔计划。
              </Typography.Text>
            </div>
            <Radio.Group
              value={preset}
              onChange={(event) => setPreset(event.target.value as PresetKey)}
              aria-label="选择预设"
              className="preset-group"
            >
              <Space direction="vertical" size={10} className="preset-list">
                {PRESET_OPTIONS.map((option) => (
                  <Radio key={option.key} value={option.key} className="preset-option">
                    <span className="preset-option-text">
                      <span className="preset-option-head">
                        <Typography.Text strong>{option.title}</Typography.Text>
                        <Tag color={option.mode === "interval" ? "geekblue" : "cyan"}>
                          {option.mode === "interval" ? "间隔模式" : "固定课表"}
                        </Tag>
                      </span>
                      <span className="preset-option-desc">{option.description}</span>
                    </span>
                  </Radio>
                ))}
              </Space>
            </Radio.Group>
            <Alert
              type="success"
              showIcon
              icon={<CheckCircleOutlined />}
              message={`已选择：${selectedPreset.title}`}
              description={selectedPreset.summary}
            />
          </div>
        );

      case 2:
        return (
          <div className="onboarding-step">
            <div>
              <Typography.Title level={4} className="onboarding-step-title">
                选择铃声并试听
              </Typography.Title>
              <Typography.Text type="secondary">
                正式打铃与试听使用相同音量；之后可在铃声页更换。
              </Typography.Text>
            </div>
            <Form layout="vertical" className="onboarding-form">
              <Form.Item label="默认铃声">
                <Select
                  value={soundId}
                  onChange={(value: string) => setSoundId(value)}
                  options={soundOptions.map((sound) => ({
                    value: sound.id,
                    label: sound.name,
                  }))}
                  placeholder="使用默认铃声"
                  aria-label="默认铃声"
                  notFoundContent="暂无可用铃声"
                />
              </Form.Item>
              <Form.Item label={`主音量：${volume}%`}>
                <Slider
                  min={0}
                  max={100}
                  value={volume}
                  onChange={(value: number) => setVolume(value)}
                  tooltip={{ formatter: (value) => `${value}%` }}
                  aria-label="主音量"
                  ariaLabelForHandle="主音量"
                  ariaValueTextFormatterForHandle={(value: number) => `${value}%`}
                />
              </Form.Item>
            </Form>
            <Space wrap>
              <Button
                icon={<PlayCircleOutlined />}
                loading={previewAction.pending}
                onClick={() => {
                  void previewSound();
                }}
              >
                试听「{soundLabel}」
              </Button>
              <Typography.Text type="secondary">
                音量 0 时仅静音播放，可随时调整。
              </Typography.Text>
            </Space>
            {soundOptions.length === 0 ? (
              <Alert
                type="warning"
                showIcon
                message="铃声清单暂时不可用"
                description="仍会使用配置中的默认铃声；如果试听没有声音，请稍后在铃声页检查。"
              />
            ) : null}
          </div>
        );

      case 3:
        return (
          <div className="onboarding-step">
            <div>
              <Typography.Title level={4} className="onboarding-step-title">
                选择提醒方式
              </Typography.Title>
              <Typography.Text type="secondary">
                铃声始终按计划播放；系统通知与全屏提醒可独立开关。
              </Typography.Text>
            </div>
            <Space direction="vertical" size={12} className="onboarding-switch-list">
              <div className="onboarding-switch-row">
                <div className="onboarding-switch-text">
                  <Typography.Text strong>
                    <NotificationOutlined /> 系统通知
                  </Typography.Text>
                  <Typography.Text type="secondary">
                    打铃时发送静音通知，不与应用铃声叠音。
                  </Typography.Text>
                </div>
                <Switch
                  checked={notificationsEnabled}
                  onChange={setNotificationsEnabled}
                  aria-label="系统通知"
                />
              </div>
              <div className="onboarding-switch-row">
                <div className="onboarding-switch-text">
                  <Typography.Text strong>
                    <DesktopOutlined /> 全屏休息提醒
                  </Typography.Text>
                  <Typography.Text type="secondary">
                    默认关闭；开启后在下课/休息开始时显示全屏倒计时，可按 ESC 关闭。
                  </Typography.Text>
                </div>
                <Switch
                  checked={overlayEnabled}
                  onChange={setOverlayEnabled}
                  aria-label="全屏休息提醒"
                />
              </div>
            </Space>
            <Alert
              type="info"
              showIcon
              message="全屏提醒默认关闭"
              description="避免突然打断；需要时可在设置页按事件类型单独开启。"
            />
          </div>
        );

      default:
        return (
          <div className="onboarding-step">
            <div>
              <Typography.Title level={4} className="onboarding-step-title">
                启动选项
              </Typography.Title>
              <Typography.Text type="secondary">
                两项都可以在设置页随时修改。
              </Typography.Text>
            </div>
            <Space direction="vertical" size={12} className="onboarding-switch-list">
              <div className="onboarding-switch-row">
                <div className="onboarding-switch-text">
                  <Typography.Text strong>
                    <RocketOutlined /> 开机自启
                  </Typography.Text>
                  <Typography.Text type="secondary">
                    默认关闭；开启后登录 Windows 时自动启动课间铃。
                  </Typography.Text>
                </div>
                <Switch checked={autostart} onChange={setAutostart} aria-label="开机自启" />
              </div>
              <div className="onboarding-switch-row">
                <div className="onboarding-switch-text">
                  <Typography.Text strong>
                    <DesktopOutlined /> 启动时最小化
                  </Typography.Text>
                  <Typography.Text type="secondary">
                    启动后直接进入托盘；左键单击托盘可打开主界面。
                  </Typography.Text>
                </div>
                <Switch
                  checked={startMinimized}
                  onChange={setStartMinimized}
                  aria-label="启动时最小化"
                />
              </div>
            </Space>

            <Descriptions
              size="small"
              column={1}
              bordered
              className="onboarding-summary"
              title="即将使用"
              items={[
                { key: "preset", label: "预设", children: selectedPreset.title },
                {
                  key: "sound",
                  label: "铃声",
                  children: `${soundLabel} · 音量 ${volume}%`,
                },
                {
                  key: "notify",
                  label: "系统通知",
                  children: notificationsEnabled ? "开启" : "关闭",
                },
                {
                  key: "overlay",
                  label: "全屏提醒",
                  children: overlayEnabled ? "开启（下课/休息开始）" : "关闭",
                },
                {
                  key: "autostart",
                  label: "开机自启",
                  children: autostart ? "开启" : "关闭",
                },
                {
                  key: "minimized",
                  label: "启动最小化",
                  children: startMinimized ? "开启" : "关闭",
                },
              ]}
            />
            <Alert
              type="success"
              showIcon
              icon={<CheckCircleOutlined />}
              message="完成后立即开始调度"
              description="总开关会开启，仪表盘会显示下一铃倒计时。"
            />
          </div>
        );
    }
  };

  return (
    <main className="onboarding-shell">
      <Card className="onboarding-card">
        <div className="onboarding-brand">
          <span className="app-brand-mark" aria-hidden>
            铃
          </span>
          <div>
            <Typography.Title level={3} className="onboarding-brand-title">
              欢迎使用课间铃
            </Typography.Title>
            <Typography.Text type="secondary">首次设置 · 约 2 分钟</Typography.Text>
          </div>
        </div>

        <nav aria-label="首次设置步骤">
          <Steps
            current={current}
            items={STEP_ITEMS}
            size="small"
            className="onboarding-steps"
          />
        </nav>

        <div className="onboarding-step-body" aria-live="polite">
          {renderStep()}
        </div>

        <div className="onboarding-actions">
          <Button
            type="link"
            className="onboarding-skip"
            loading={skipAction.pending}
            onClick={() => {
              void skip();
            }}
          >
            跳过向导，使用安全默认值
          </Button>
          <Space wrap>
            {current > 0 ? <Button onClick={goBack}>上一步</Button> : null}
            {isLastStep ? (
              <Button
                type="primary"
                icon={<CheckCircleOutlined />}
                loading={finishAction.pending}
                onClick={() => {
                  void finish();
                }}
              >
                完成并开始
              </Button>
            ) : (
              <Button type="primary" onClick={goNext}>
                {current === 0 ? "开始设置" : "下一步"}
              </Button>
            )}
          </Space>
        </div>

        <Typography.Text type="secondary" className="onboarding-skip-note">
          跳过将使用安全默认值：{SAFE_DEFAULT_NOTES.join("；")}。
        </Typography.Text>
      </Card>
    </main>
  );
}

export default OnboardingPage;
