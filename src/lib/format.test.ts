import { describe, expect, it } from "vitest";

import {
  eventKindLabel,
  formatCountdown,
  formatCountdownClock,
  formatDateLabel,
  runtimeStatusLabel,
  timelineStatusLabel,
} from "./format";

describe("formatCountdown", () => {
  it("handles null, imminent and zero", () => {
    expect(formatCountdown(null)).toBe("暂无");
    expect(formatCountdown(0)).toBe("即将");
    expect(formatCountdown(-5)).toBe("即将");
  });

  it("formats seconds, minutes and hours", () => {
    expect(formatCountdown(3)).toBe("3 秒");
    expect(formatCountdown(125)).toBe("2 分 5 秒");
    expect(formatCountdown(3723)).toBe("1 小时 2 分 3 秒");
  });
});

describe("formatCountdownClock", () => {
  it("pads minutes and seconds", () => {
    expect(formatCountdownClock(null)).toBe("--:--");
    expect(formatCountdownClock(5)).toBe("00:05");
    expect(formatCountdownClock(125)).toBe("02:05");
    expect(formatCountdownClock(3723)).toBe("01:02:03");
  });
});

describe("labels", () => {
  it("maps statuses and event kinds to Chinese", () => {
    expect(runtimeStatusLabel("running")).toBe("运行中");
    expect(runtimeStatusLabel("paused_today")).toBe("暂停今天");
    expect(timelineStatusLabel("missed")).toBe("已错过");
    expect(eventKindLabel("class_start")).toBe("上课");
  });

  it("formats date labels", () => {
    expect(formatDateLabel("2026-12-02")).toBe("12 月 2 日");
    expect(formatDateLabel(null)).toBe("未设置");
  });
});
