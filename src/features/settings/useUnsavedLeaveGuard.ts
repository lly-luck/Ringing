/**
 * 设置页未保存变更的离开确认（S6-a5，页面内使用）。
 *
 * 应用使用非 data router 的 `<HashRouter>`，无法使用 `useBlocker`；这里拦截
 * 左侧导航点击，确认放弃后重放同一次点击。`beforeunload` 覆盖刷新/关闭窗口。
 * Tauri 的「关闭到托盘」只隐藏窗口，不会卸载页面，草稿保持不变。
 */

import { useCallback, useEffect, useRef, useState } from "react";

export interface UnsavedLeaveGuard {
  open: boolean;
  confirmLeave: () => void;
  cancelLeave: () => void;
}

export function useUnsavedLeaveGuard(
  dirty: boolean,
  onDiscard: () => void,
): UnsavedLeaveGuard {
  const [pendingElement, setPendingElement] = useState<HTMLElement | null>(null);
  /** 确认后重新派发点击时放行一次，避免又被自己拦截。 */
  const allowNextClick = useRef(false);

  useEffect(() => {
    if (!dirty) {
      return;
    }

    const handleClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      const item = target?.closest?.(".app-nav .ant-menu-item") as HTMLElement | null;
      if (!item || item.classList.contains("ant-menu-item-selected")) {
        return;
      }

      if (allowNextClick.current) {
        allowNextClick.current = false;
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      setPendingElement(item);
    };

    document.addEventListener("click", handleClick, true);
    return () => document.removeEventListener("click", handleClick, true);
  }, [dirty]);

  useEffect(() => {
    if (!dirty) {
      return;
    }
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [dirty]);

  const confirmLeave = useCallback(() => {
    const element = pendingElement;
    setPendingElement(null);
    if (!element) {
      return;
    }
    allowNextClick.current = true;
    onDiscard();
    // 等 React 提交「不再 dirty」的状态后，再重放菜单点击。
    window.setTimeout(() => element.click(), 0);
  }, [onDiscard, pendingElement]);

  const cancelLeave = useCallback(() => setPendingElement(null), []);

  return { open: pendingElement !== null, confirmLeave, cancelLeave };
}
