/**
 * 后端事件订阅（S5）。
 *
 * 契约第 5 节的事件在 `bootstrap` 后订阅；窗口隐藏只隐藏 WebView，不销毁，
 * 因此订阅会一直存活。返回的函数统一取消全部监听。
 *
 * `tray://hidden` 无 payload：首次关闭到托盘时提示「打铃仍会继续」。
 */

import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import { useAppStore } from "../stores/app";
import type {
  AppErrorPayload,
  BellRingingPayload,
  ConfigChangedPayload,
  OverlayDismissedPayload,
  TickPayload,
  TimelinePayload,
} from "./types";
import { isTauriRuntime } from "./ipc";

/** 首次隐藏到托盘的提示文案。 */
export const TRAY_HIDDEN_NOTICE = "已隐藏到托盘，打铃仍会继续。";

/**
 * 订阅契约中的全部后端事件。非 Tauri 环境（浏览器预览/测试）直接返回空清理函数。
 */
export async function subscribeBackendEvents(): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }

  const unlisteners: UnlistenFn[] = await Promise.all([
    listen<TickPayload>("runtime://tick", (event) => {
      useAppStore.getState().applyTick(event.payload);
    }),
    listen<TimelinePayload>("runtime://timeline", (event) => {
      useAppStore.getState().applyTimeline(event.payload);
    }),
    listen<ConfigChangedPayload>("config://changed", (event) => {
      useAppStore.getState().applyConfigChanged(event.payload);
    }),
    listen<AppErrorPayload>("app://error", (event) => {
      useAppStore.getState().applyAppError(event.payload);
    }),
    listen<BellRingingPayload>("bell://ringing", (event) => {
      useAppStore.getState().applyRinging(event.payload);
    }),
    listen<OverlayDismissedPayload>("overlay://dismissed", (event) => {
      useAppStore.getState().applyOverlayDismissed(event.payload);
    }),
    listen("tray://hidden", () => {
      useAppStore.getState().showNotice(TRAY_HIDDEN_NOTICE);
    }),
  ]);

  return () => {
    for (const unlisten of unlisteners) {
      try {
        unlisten();
      } catch (error) {
        console.warn("取消事件订阅失败", error);
      }
    }
  };
}
