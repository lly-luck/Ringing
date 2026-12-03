import { beforeEach, describe, expect, it } from "vitest";

import type {
  AppConfig,
  NextEvent,
  RuntimeSnapshot,
  TickPayload,
  TimelineEvent,
  Weekdays,
} from "../lib/types";
import { advanceTimelineStatuses, useAppStore } from "./app";

function event(overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    id: "period-1-start",
    kind: "class_start",
    date: "2026-12-02",
    at: "09:00",
    label: "第 1 节",
    sound_id: null,
    notify: true,
    overlay: false,
    status: "upcoming",
    ...overrides,
  };
}

const WEEKDAYS: Weekdays = [true, true, true, true, true, false, false];

/** 最小合法配置，用于验证 applyTick 对 config 引用的处理。 */
function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    schema_version: 1,
    enabled: true,
    active_mode: "timetable",
    first_run_completed: true,
    timetable: {
      name: "默认课表",
      validity: { weekdays: [...WEEKDAYS] as Weekdays, start_date: null, end_date: null, skip_dates: [] },
      periods: [],
    },
    interval: {
      validity: { weekdays: [...WEEKDAYS] as Weekdays, start_date: null, end_date: null, skip_dates: [] },
      work_min: 45,
      break_min: 10,
      start_time: "08:00",
      end_time: "17:00",
      start_sound_id: null,
      break_sound_id: null,
      resume_sound_id: null,
    },
    sound: {
      master_volume: 80,
      default_sound_id: "builtin:classic",
      ring_duration_sec: 10,
      fade_out_ms: 500,
      sounds: [],
    },
    notifications: {
      enabled: true,
      class_start: true,
      class_end: true,
      break_start: true,
      break_end: true,
      focus_start: true,
      transition: true,
    },
    overlay: {
      enabled: true,
      class_start: true,
      class_end: true,
      break_start: true,
      break_end: true,
      focus_start: true,
      transition: true,
      auto_close_sec: 10,
      health_hints: true,
      max_rest_overlay_min: 60,
      display: "primary_only",
    },
    general: {
      autostart: false,
      start_minimized: false,
      close_to_tray: true,
      theme: "system",
      language: "zh-CN",
    },
    ...overrides,
  };
}

function makeTick(overrides: Partial<TickPayload> = {}): TickPayload {
  return {
    status: "running",
    enabled: true,
    paused: false,
    next_event: null,
    seconds_until: null,
    server_date: "2026-12-03",
    server_time: "09:00:00",
    ...overrides,
  };
}

function makeRuntime(timeline: TimelineEvent[] = []): RuntimeSnapshot {
  return {
    date: "2026-12-03",
    status: "running",
    enabled: true,
    paused_date: null,
    next_event: null,
    timeline,
    missed_today: [],
    last_error: null,
  };
}

const NEXT_EVENT: NextEvent = {
  key: "2026-12-03|period-1-start|09:00",
  kind: "class_start",
  label: "第 1 节",
  date: "2026-12-03",
  at: "09:00",
  seconds_until: 60,
};

describe("advanceTimelineStatuses", () => {
  it("marks due events as fired within grace", () => {
    const result = advanceTimelineStatuses(
      [event()],
      "2026-12-02",
      "09:00:30",
      "running",
    );
    expect(result[0].status).toBe("fired");
  });

  it("marks late events as missed beyond 90 seconds", () => {
    const result = advanceTimelineStatuses(
      [event()],
      "2026-12-02",
      "09:02:00",
      "running",
    );
    expect(result[0].status).toBe("missed");
  });

  it("keeps future events upcoming", () => {
    const original = [event()];
    const result = advanceTimelineStatuses(
      original,
      "2026-12-02",
      "08:59:00",
      "running",
    );
    expect(result).toBe(original);
  });

  it("marks events passed while gated as fired (advanced, not rung)", () => {
    for (const status of ["disabled", "paused_today", "onboarding"] as const) {
      const result = advanceTimelineStatuses(
        [event()],
        "2026-12-02",
        "10:00:00",
        status,
      );
      expect(result[0].status).toBe("fired");
    }
  });

  it("preserves missed status and ignores other dates", () => {
    const missed = event({ status: "missed" });
    expect(
      advanceTimelineStatuses([missed], "2026-12-02", "10:00:00", "running")[0].status,
    ).toBe("missed");

    const otherDay = event({ date: "2026-12-03" });
    expect(
      advanceTimelineStatuses([otherDay], "2026-12-02", "10:00:00", "running")[0].status,
    ).toBe("upcoming");
  });

  it("returns the original array when time is unavailable", () => {
    const original = [event()];
    expect(advanceTimelineStatuses(original, null, null, "running")).toBe(original);
  });
});

describe("applyTick config identity", () => {
  beforeEach(() => {
    useAppStore.setState({ config: null, runtime: null, lastError: null });
  });

  it("keeps the same config object when enabled is unchanged", () => {
    const config = makeConfig({ enabled: true });
    useAppStore.setState({ config });
    const before = useAppStore.getState().config;

    useAppStore.getState().applyTick(makeTick({ enabled: true }));

    const after = useAppStore.getState().config;
    expect(after).toBe(before);
    expect(after).toBe(config);
    expect(after?.timetable).toBe(config.timetable);
  });

  it("creates a new config only when enabled really changes", () => {
    const config = makeConfig({ enabled: true });
    useAppStore.setState({ config });

    useAppStore.getState().applyTick(makeTick({ enabled: false }));

    const after = useAppStore.getState().config;
    expect(after).not.toBe(config);
    expect(after?.enabled).toBe(false);
    // 浅拷贝：其余嵌套配置沿用原引用，页面可继续复用。
    expect(after?.timetable).toBe(config.timetable);
    expect(after?.interval).toBe(config.interval);
    expect(after?.sound).toBe(config.sound);
    expect(after?.general).toBe(config.general);
  });

  it("keeps config reference stable on consecutive ticks", () => {
    const config = makeConfig({ enabled: true });
    useAppStore.setState({ config });

    useAppStore.getState().applyTick(makeTick({ enabled: true, server_time: "09:00:01" }));
    const first = useAppStore.getState().config;
    useAppStore.getState().applyTick(makeTick({ enabled: true, server_time: "09:00:02" }));

    expect(useAppStore.getState().config).toBe(first);
  });

  it("still updates runtime, next event and server time each tick", () => {
    const config = makeConfig({ enabled: true });
    useAppStore.setState({ config, runtime: makeRuntime([event({ date: "2026-12-03" })]) });

    useAppStore
      .getState()
      .applyTick(
        makeTick({ next_event: NEXT_EVENT, seconds_until: 60, server_time: "08:59:00" }),
      );

    let state = useAppStore.getState();
    expect(state.serverDate).toBe("2026-12-03");
    expect(state.serverTime).toBe("08:59:00");
    expect(state.nextEvent).toBe(NEXT_EVENT);
    expect(state.secondsUntil).toBe(60);
    expect(state.runtime?.timeline[0].status).toBe("upcoming");
    expect(state.config).toBe(config);

    // 时间线仍按 tick 推进（S6-a1 行为）。
    useAppStore.getState().applyTick(makeTick({ server_time: "09:00:30" }));
    state = useAppStore.getState();
    expect(state.runtime?.timeline[0].status).toBe("fired");
    expect(state.config).toBe(config);
  });
});
