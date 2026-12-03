import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { StatusBadge, TimelineStatusTag } from "./StatusBadge";

describe("StatusBadge", () => {
  it("renders text and accessible label, not only color", () => {
    render(<StatusBadge status="running" />);
    expect(screen.getByText("运行中")).toBeTruthy();
    expect(screen.getByLabelText("调度状态：运行中")).toBeTruthy();
  });

  it("renders paused state distinctly", () => {
    render(<StatusBadge status="paused_today" />);
    expect(screen.getByText("暂停今天")).toBeTruthy();
  });
});

describe("TimelineStatusTag", () => {
  it("renders missed with text and icon label", () => {
    render(<TimelineStatusTag status="missed" />);
    expect(screen.getByText("已错过")).toBeTruthy();
    expect(screen.getByLabelText("事件状态：已错过")).toBeTruthy();
  });
});
