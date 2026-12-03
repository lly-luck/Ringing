import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/**
 * S5 前端单元测试配置。
 *
 * - `jsdom` 环境用于 Ant Design 组件测试；
 * - `src/test/setup.ts` 注册 jest-dom 断言与 `cleanup`；
 * - 只收集 `src/**\/*.test.ts(x)`，不触碰 Tauri 构建配置。
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    css: false,
  },
});
