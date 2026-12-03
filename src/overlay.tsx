/**
 * 全屏休息提醒页面（独立入口，不进入主路由）。
 *
 * 数据来源：
 * - 首次创建窗口时由 Rust 通过 URL query `payload` 传入完整 `OverlayPayload`；
 * - 重复触发时 Rust 发送 `overlay://update` 事件更新内容；
 * - 用户关闭 / ESC 时前端只发送 `overlay://dismiss-request`，由 Rust 统一关闭窗口
 *   并发送 `overlay://dismissed`。前端不自行决定何时关闭、不做自动关闭计时。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import ReactDOM from "react-dom/client";
import { isTauri } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";

import type { BellEventKind, OverlayPayload } from "./lib/types";
import "./overlay.css";

const UPDATE_EVENT = "overlay://update";
const DISMISS_REQUEST_EVENT = "overlay://dismiss-request";

/** 「跳过」按钮延迟可用秒数，避免休息刚开始就误触。 */
const SKIP_DELAY_SEC = 5;

/** 健康提示轮换间隔。 */
const HEALTH_HINT_ROTATE_MS = 8_000;

const HEALTH_HINTS = [
  "远眺 20 秒，让眼睛离开屏幕",
  "起身走动，活动一下身体",
  "喝一杯水，补充水分",
  "肩颈拉伸，放松肌肉",
  "深呼吸，调整状态",
] as const;

const KIND_TEXT: Record<BellEventKind, string> = {
  class_start: "上课",
  class_end: "下课",
  break_start: "休息开始",
  break_end: "休息结束",
  focus_start: "专注开始",
  transition: "课间转换",
};

const FALLBACK_PAYLOAD: OverlayPayload = {
  kind: "class_end",
  event_key: "overlay:preview",
  label: "下课啦 · 休息 10 分钟",
  next_at: "08:55",
  next_label: "第 2 节",
  health_hint: HEALTH_HINTS[0],
  auto_close_sec: 10,
  skippable: true,
  rest_minutes: 10,
};

function readInitialPayload(): OverlayPayload | null {
  const raw = new URLSearchParams(window.location.search).get("payload");
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as OverlayPayload).label === "string" &&
      typeof (parsed as OverlayPayload).kind === "string"
    ) {
      return parsed as OverlayPayload;
    }
  } catch {
    // 非法 query 时回退到示例内容，保证页面仍可展示。
  }
  return null;
}

/** 计算距离 `"HH:mm"` 还有多少秒；已过时间视为次日。 */
function secondsUntil(time: string | null): number | null {
  if (!time) {
    return null;
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!match) {
    return null;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) {
    return null;
  }

  const now = new Date();
  const target = new Date(now);
  target.setHours(hour, minute, 0, 0);
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return Math.max(0, Math.round((target.getTime() - now.getTime()) / 1000));
}

function formatCountdown(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${minutes}:${pad(seconds)}`;
}

function OverlayApp() {
  const [payload, setPayload] = useState<OverlayPayload>(
    () => readInitialPayload() ?? FALLBACK_PAYLOAD,
  );
  const [countdown, setCountdown] = useState<number | null>(() =>
    secondsUntil((readInitialPayload() ?? FALLBACK_PAYLOAD).next_at),
  );
  const [skipRemaining, setSkipRemaining] = useState(
    payload.skippable ? SKIP_DELAY_SEC : 0,
  );
  const [hintIndex, setHintIndex] = useState(0);

  /** 只发请求，由 Rust 关闭窗口并广播结果。 */
  const requestDismiss = useCallback((reason: "user" | "escape") => {
    if (!isTauri()) {
      return;
    }
    void emit(DISMISS_REQUEST_EVENT, { reason }).catch((error: unknown) => {
      console.warn("发送 overlay 关闭请求失败", error);
    });
  }, []);

  // 重复触发时更新内容。
  useEffect(() => {
    if (!isTauri()) {
      return undefined;
    }

    let disposed = false;
    let unlisten: (() => void) | undefined;

    void listen<OverlayPayload>(UPDATE_EVENT, (event) => {
      if (!disposed && event.payload) {
        setPayload(event.payload);
      }
    })
      .then((disposeListener) => {
        if (disposed) {
          disposeListener();
        } else {
          unlisten = disposeListener;
        }
      })
      .catch((error: unknown) => {
        console.warn("监听 overlay 更新事件失败", error);
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // ESC 立即关闭（仍由 Rust 执行）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        requestDismiss("escape");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [requestDismiss]);

  // 下一铃倒计时（仅展示，不触发任何动作）。
  useEffect(() => {
    const update = () => setCountdown(secondsUntil(payload.next_at));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [payload.next_at, payload.event_key]);

  // 「跳过」延迟 5 秒可用；每次新事件重新计时。
  useEffect(() => {
    if (!payload.skippable) {
      setSkipRemaining(0);
      return undefined;
    }
    setSkipRemaining(SKIP_DELAY_SEC);
    const timer = window.setInterval(() => {
      setSkipRemaining((remaining) => Math.max(0, remaining - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [payload.event_key, payload.skippable]);

  // 健康提示轮换：payload 给出的提示作为第一条，之后循环内置文案。
  const hints = useMemo(() => {
    if (!payload.health_hint) {
      return [];
    }
    const rest = HEALTH_HINTS.filter((hint) => hint !== payload.health_hint);
    return [payload.health_hint, ...rest];
  }, [payload.health_hint]);

  useEffect(() => {
    setHintIndex(0);
    if (hints.length <= 1) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      setHintIndex((index) => (index + 1) % hints.length);
    }, HEALTH_HINT_ROTATE_MS);
    return () => window.clearInterval(timer);
  }, [hints, payload.event_key]);

  const currentHint = hints.length > 0 ? hints[hintIndex % hints.length] : null;
  const skipLabel = skipRemaining > 0 ? `跳过（${skipRemaining}）` : "跳过";

  return (
    <div className="overlay" role="dialog" aria-label="课间铃休息提醒">
      <div className="overlay-glow" aria-hidden="true" />
      <main className="overlay-content">
        <p className="overlay-kind">{KIND_TEXT[payload.kind] ?? "提醒"}</p>
        <h1 className="overlay-label">{payload.label}</h1>

        {payload.rest_minutes != null && (
          <p className="overlay-rest">本次休息 {payload.rest_minutes} 分钟</p>
        )}

        {payload.next_at && (
          <section className="overlay-next" aria-label="下一铃">
            <span className="overlay-next-title">
              {payload.next_label ? `下一铃 · ${payload.next_label}` : "下一铃"}
            </span>
            <strong className="overlay-next-time">{payload.next_at}</strong>
            <span className="overlay-next-count" aria-live="off">
              {countdown === null ? "" : countdown > 0 ? formatCountdown(countdown) : "即将"}
            </span>
          </section>
        )}

        {currentHint && (
          <p className="overlay-hint" aria-live="polite">
            {currentHint}
          </p>
        )}

        <div className="overlay-actions">
          {payload.skippable && (
            <button
              type="button"
              className="overlay-btn overlay-btn-ghost"
              disabled={skipRemaining > 0}
              onClick={() => requestDismiss("user")}
            >
              {skipLabel}
            </button>
          )}
          <button
            type="button"
            className="overlay-btn overlay-btn-primary"
            onClick={() => requestDismiss("user")}
          >
            关闭提醒
          </button>
        </div>

        <p className="overlay-footnote">
          {payload.auto_close_sec > 0
            ? `${payload.auto_close_sec} 秒后自动关闭 · 按 ESC 立即关闭`
            : "按 ESC 或点击关闭"}
        </p>
      </main>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <OverlayApp />,
);
