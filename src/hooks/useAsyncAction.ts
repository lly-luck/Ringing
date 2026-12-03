/**
 * 把异步命令包装成「pending + 统一错误 toast」的操作。
 *
 * S6 页面示例：
 * ```tsx
 * const { pending, run } = useAsyncAction("settings-save");
 * <Button loading={pending} onClick={() => run(() => saveConfig(next))}>保存</Button>
 * ```
 *
 * 失败时错误写入 store.lastError，由 `ErrorToastBridge` 统一提示；`run` 返回
 * `undefined`，调用方可据此停止后续流程。
 */

import { useCallback } from "react";

import { useAppStore } from "../stores/app";

export interface AsyncAction {
  /** 该操作键是否进行中。 */
  pending: boolean;
  /** 执行 action；失败时记录错误并返回 undefined。 */
  run: <T>(action: () => Promise<T>) => Promise<T | undefined>;
}

export function useAsyncAction(key: string): AsyncAction {
  const pending = useAppStore((state) => Boolean(state.pending[key]));

  const run = useCallback(
    async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
      const store = useAppStore.getState();
      store.setPending(key, true);
      try {
        return await action();
      } catch (error) {
        store.reportError(error);
        return undefined;
      } finally {
        useAppStore.getState().setPending(key, false);
      }
    },
    [key],
  );

  return { pending, run };
}
