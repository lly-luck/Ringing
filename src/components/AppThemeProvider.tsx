/**
 * 主题与 Ant Design 上下文（S5）。
 *
 * - 读取 `config.general.theme`（system/light/dark），跟随系统深色模式；
 * - 尊重 `prefers-reduced-motion`，关闭 Ant Design 动画；
 * - 设置 `zhCN` locale；
 * - 在 Ant Design `App` 上下文中统一弹出命令/事件错误。
 */

import { App as AntdApp, ConfigProvider, theme } from "antd";
import zhCN from "antd/locale/zh_CN";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useAppStore, type UiError } from "../stores/app";

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const media = window.matchMedia(query);
    const handleChange = () => setMatches(media.matches);
    handleChange();
    media.addEventListener("change", handleChange);
    return () => media.removeEventListener("change", handleChange);
  }, [query]);

  return matches;
}

/** `lastError` 变化时统一 toast，避免每个页面各写一遍。 */
function ErrorToastBridge() {
  const { message } = AntdApp.useApp();
  const lastError = useAppStore((state) => state.lastError);
  const shown = useRef<UiError | null>(null);

  useEffect(() => {
    if (lastError && lastError !== shown.current) {
      shown.current = lastError;
      void message.open({
        type: "error",
        content: lastError.message,
        key: "classbell-error",
      });
    }
  }, [lastError, message]);

  return null;
}

export function AppThemeProvider({ children }: { children: ReactNode }) {
  const themeSetting = useAppStore((state) => state.config?.general.theme ?? "system");
  const prefersDark = useMediaQuery("(prefers-color-scheme: dark)");
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const dark = themeSetting === "dark" || (themeSetting === "system" && prefersDark);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.classList.toggle("theme-dark", dark);
  }, [dark]);

  const themeConfig = useMemo(
    () => ({
      algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
      token: {
        colorPrimary: "#0f766e",
        borderRadius: 10,
        motion: !reduceMotion,
      },
    }),
    [dark, reduceMotion],
  );

  return (
    <ConfigProvider locale={zhCN} theme={themeConfig}>
      <AntdApp className="app-root">
        <ErrorToastBridge />
        {children}
      </AntdApp>
    </ConfigProvider>
  );
}
