/**
 * 未保存离开确认（S6-a3）。
 *
 * 覆盖：有未保存修改时拦截左侧导航点击；确认放弃后重放点击；无修改时直接放行。
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import { useUnsavedLeaveGuard } from "./useUnsavedLeaveGuard";

function Harness({ initialDirty }: { initialDirty: boolean }) {
  const [dirty, setDirty] = useState(initialDirty);
  const [clicks, setClicks] = useState(0);
  const guard = useUnsavedLeaveGuard(dirty, () => setDirty(false));

  return (
    <div>
      <nav className="app-nav">
        <button
          type="button"
          className="ant-menu-item"
          onClick={() => setClicks((value) => value + 1)}
        >
          仪表盘
        </button>
      </nav>
      <output data-testid="clicks">{clicks}</output>
      <output data-testid="open">{String(guard.open)}</output>
      <button type="button" onClick={guard.confirmLeave}>
        确认离开
      </button>
      <button type="button" onClick={guard.cancelLeave}>
        取消
      </button>
    </div>
  );
}

describe("useUnsavedLeaveGuard", () => {
  it("拦截导航点击并显示确认，确认后重放点击", async () => {
    render(<Harness initialDirty />);

    fireEvent.click(screen.getByRole("button", { name: "仪表盘" }));
    expect(screen.getByTestId("clicks").textContent).toBe("0");
    expect(screen.getByTestId("open").textContent).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "确认离开" }));
    await waitFor(() => expect(screen.getByTestId("clicks").textContent).toBe("1"));
    expect(screen.getByTestId("open").textContent).toBe("false");
  });

  it("取消后不离开，导航点击仍被拦截", () => {
    render(<Harness initialDirty />);

    fireEvent.click(screen.getByRole("button", { name: "仪表盘" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    expect(screen.getByTestId("open").textContent).toBe("false");
    expect(screen.getByTestId("clicks").textContent).toBe("0");
  });

  it("没有未保存修改时不拦截", () => {
    render(<Harness initialDirty={false} />);

    fireEvent.click(screen.getByRole("button", { name: "仪表盘" }));

    expect(screen.getByTestId("clicks").textContent).toBe("1");
    expect(screen.getByTestId("open").textContent).toBe("false");
  });
});
