/**
 * 应用入口（S5）：主题 → 路由 → bootstrap/事件桥接。
 *
 * 启动流程：
 * 1. 订阅全部后端事件（`runtime://tick` 等），避免错过第一秒 tick；
 * 2. 调用 `bootstrap` 写入 store；
 * 3. `first_run_completed=false` 进入 `/onboarding`，否则进入 `/dashboard`；
 * 4. 路由骨架与占位页齐全，S6-a1–S6-a5 只需替换 `src/features/*` 内容。
 */

import { Button, Result, Spin } from "antd";
import { lazy, Suspense, useEffect } from "react";
import { HashRouter, Navigate, Route, Routes } from "react-router-dom";

import { AppLayout, AppThemeProvider } from "./components";
import { subscribeBackendEvents } from "./lib/events";
import { useAppStore } from "./stores/app";

// S8：按路由懒加载，避免首屏一次性加载全部页面。共享的 antd/React 仍由主包承载。
const DashboardPage = lazy(() => import("./features/dashboard/DashboardPage"));
const IntervalPage = lazy(() => import("./features/interval/IntervalPage"));
const OnboardingPage = lazy(() => import("./features/onboarding/OnboardingPage"));
const SettingsPage = lazy(() => import("./features/settings/SettingsPage"));
const SoundsPage = lazy(() => import("./features/sounds/SoundsPage"));
const TimetablePage = lazy(() => import("./features/timetable/TimetablePage"));

/** 页面懒加载期间的占位，保持布局稳定。 */
function PageFallback() {
  return (
    <div className="app-loading" role="status" aria-live="polite">
      <Spin size="large" />
      <span className="app-loading-text">正在加载页面…</span>
    </div>
  );
}

/** 订阅后端事件并执行一次 bootstrap。 */
function BackendBridge() {
  const initialize = useAppStore((state) => state.initialize);

  useEffect(() => {
    let cancelled = false;
    let cleanup = () => {};

    void (async () => {
      try {
        const unlisten = await subscribeBackendEvents();
        if (cancelled) {
          unlisten();
        } else {
          cleanup = unlisten;
        }
      } catch (error) {
        console.error("订阅后端事件失败", error);
      }
      if (!cancelled) {
        await initialize();
      }
    })();

    return () => {
      cancelled = true;
      cleanup();
    };
  }, [initialize]);

  return null;
}

/** `/` 或其他未知路径：按首次向导状态选择落地页。 */
function RootRedirect() {
  // S9-a2：只订阅“是否已加载”与 `first_run_completed`，config 其他字段变化时不重渲染。
  const hasConfig = useAppStore((state) => Boolean(state.config));
  const firstRunCompleted = useAppStore(
    (state) => state.config?.first_run_completed ?? false,
  );
  if (!hasConfig) {
    return null;
  }
  return <Navigate to={firstRunCompleted ? "/dashboard" : "/onboarding"} replace />;
}

function AppRoutes() {
  const starting = useAppStore((state) => state.starting);
  // S9-a2：路由树只关心 config 是否存在，真实配置变化（开关/保存/主题）由
  // 各自页面或事件处理，不再让整棵路由树随 config 引用变化而重渲染。
  const hasConfig = useAppStore((state) => Boolean(state.config));
  const lastError = useAppStore((state) => state.lastError);
  const refresh = useAppStore((state) => state.refresh);

  if (starting && !hasConfig) {
    return (
      <div className="app-loading" role="status" aria-live="polite">
        <Spin size="large" />
        <span className="app-loading-text">正在启动课间铃…</span>
      </div>
    );
  }

  if (!hasConfig) {
    return (
      <div className="app-loading">
        <Result
          status="error"
          title="无法加载应用"
          subTitle={lastError?.message ?? "请确认应用已正确安装，然后重试。"}
          extra={
            <Button type="primary" onClick={() => void refresh()}>
              重试
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <Suspense fallback={<PageFallback />}>
      <Routes>
        <Route path="/onboarding" element={<OnboardingPage />} />
        <Route element={<AppLayout />}>
          <Route path="/dashboard" element={<DashboardPage />} />
          <Route path="/timetable" element={<TimetablePage />} />
          <Route path="/interval" element={<IntervalPage />} />
          <Route path="/sounds" element={<SoundsPage />} />
          <Route path="/settings" element={<SettingsPage />} />
        </Route>
        <Route path="*" element={<RootRedirect />} />
      </Routes>
    </Suspense>
  );
}

export default function App() {
  return (
    <AppThemeProvider>
      <HashRouter>
        <BackendBridge />
        <AppRoutes />
      </HashRouter>
    </AppThemeProvider>
  );
}
