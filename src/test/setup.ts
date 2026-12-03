/** Vitest 测试初始化：jest-dom 断言 + React Testing Library 清理。 */

import "@testing-library/jest-dom/vitest";

import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => {
  cleanup();
});
