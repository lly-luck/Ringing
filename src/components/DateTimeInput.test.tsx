/**
 * DateTimeInput 值身份稳定性回归测试（S9-a1）。
 *
 * 模拟“父级每秒 tick 重渲染”：受控 value 的内容不变，但父组件重新渲染。
 * 修复前 rc-picker 每次渲染都拿到新的 Dayjs 引用，会用受控值覆盖选择器里
 * 尚未按 OK / 尚未完成选择的临时状态；修复后临时选择应保持不变。
 *
 * 测试只验证组件行为，不 mock antd；matchMedia / ResizeObserver 兼容与页面测试一致。
 */

import { fireEvent, render } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";

import { DateInput, DateListInput, DateRangeInput, TimeInput } from "./DateTimeInput";

beforeAll(() => {
  if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

/** 点击选择器本体打开面板（rc-picker 的 selector 根节点即 `.ant-picker`）。 */
function openPanel(container: HTMLElement): void {
  const root = container.querySelector<HTMLElement>(".ant-picker");
  if (!root) {
    throw new Error("未找到选择器根节点");
  }
  fireEvent.click(root);
}

/** 时间面板的小时单元格。 */
function hourCell(hour: string): HTMLElement {
  const cell = document.querySelector<HTMLElement>(
    `.ant-picker-time-panel-column[data-type="hour"] li[data-value="${hour}"]`,
  );
  if (!cell) {
    throw new Error(`未找到小时单元格 ${hour}`);
  }
  return cell;
}

/** 日期面板中 title 为 `YYYY-MM-DD` 的单元格。 */
function dateCell(date: string): HTMLElement {
  const cell = document.querySelector<HTMLElement>(`.ant-picker-cell[title="${date}"]`);
  if (!cell) {
    throw new Error(`未找到日期单元格 ${date}`);
  }
  return cell;
}

function singleInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(".ant-picker-input input");
  if (!input) {
    throw new Error("未找到选择器输入框");
  }
  return input;
}

/** 多选 DatePicker 使用独立的只读输入框，展示已选日期。 */
function listInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(".ant-picker-multiple-input");
  if (!input) {
    throw new Error("未找到多选日期输入框");
  }
  return input;
}

describe("DateTimeInput 值身份稳定（父级重渲染不冲掉临时选择）", () => {
  it("TimeInput：未按 OK 的临时小时在父级重渲染后保留", () => {
    const { container, rerender } = render(<TimeInput value="09:50" />);
    const input = singleInput(container);

    openPanel(container);
    fireEvent.click(hourCell("15"));

    // 点小时只更新面板临时值，尚未按 OK 提交。
    expect(input).toHaveValue("15:50");

    // 模拟 tick 导致父组件以相同 value 重渲染。
    rerender(<TimeInput value="09:50" />);

    expect(input).toHaveValue("15:50");
  });

  it("DateRangeInput：只点了起始日期，父级重渲染后起始值保留", () => {
    const { container, rerender } = render(<DateRangeInput value={["2026-12-10", null]} />);
    const inputs = container.querySelectorAll<HTMLInputElement>(".ant-picker-input input");

    openPanel(container);
    fireEvent.click(dateCell("2026-12-15"));

    expect(inputs[0]).toHaveValue("2026-12-15");
    expect(inputs[1]).toHaveValue("");

    rerender(<DateRangeInput value={["2026-12-10", null]} />);

    expect(inputs[0]).toHaveValue("2026-12-15");
    expect(inputs[1]).toHaveValue("");
  });

  it("DateListInput：多选未关闭时，父级重渲染后新增日期保留", () => {
    const { container, rerender } = render(<DateListInput value={["2026-12-10"]} />);

    openPanel(container);
    fireEvent.click(dateCell("2026-12-15"));

    const beforeRerender = listInput(container).value;
    expect(beforeRerender).toContain("2026-12-10");
    expect(beforeRerender).toContain("2026-12-15");

    rerender(<DateListInput value={["2026-12-10"]} />);

    const afterRerender = listInput(container).value;
    expect(afterRerender).toContain("2026-12-10");
    expect(afterRerender).toContain("2026-12-15");
  });

  it("受控值真正变化时仍会同步（防 memo 过期）", () => {
    const { container, rerender } = render(<TimeInput value="09:50" />);
    const timeInput = singleInput(container);

    rerender(<TimeInput value="15:30" />);
    expect(timeInput).toHaveValue("15:30");

    const dateView = render(<DateInput value="2026-12-10" />);
    const dateInput = singleInput(dateView.container);

    dateView.rerender(<DateInput value="2026-12-20" />);
    expect(dateInput).toHaveValue("2026-12-20");
  });
});
