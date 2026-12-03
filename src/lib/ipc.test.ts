import { describe, expect, it } from "vitest";

import { errorCodeMessage, IpcError, normalizeError, chineseErrorMessage } from "./ipc";

describe("normalizeError", () => {
  it("keeps backend CommandError message and code", () => {
    const normalized = normalizeError({
      code: "sound_in_use",
      message: "铃声正在被「第 3 节」使用",
      details: "custom:abc",
    });
    expect(normalized.code).toBe("sound_in_use");
    expect(normalized.message).toContain("第 3 节");
    expect(normalized.details).toBe("custom:abc");
  });

  it("falls back to the Chinese error map when message is empty", () => {
    const normalized = normalizeError({ code: "io_error", message: "" });
    expect(normalized.code).toBe("io_error");
    expect(normalized.message).toBe("文件操作失败");
  });

  it("maps Tauri argument deserialization errors to invalid_argument", () => {
    const normalized = normalizeError(
      "invalid args `config` for command `save_config`: invalid type: string",
    );
    expect(normalized.code).toBe("invalid_argument");
    expect(normalized.message).toBe("参数不正确");
    expect(normalized.details).toContain("save_config");
  });

  it("wraps IpcError and unknown values without throwing", () => {
    const error = new IpcError("config_invalid", "配置有误");
    expect(chineseErrorMessage(error)).toBe("配置有误");
    const unknown = normalizeError(undefined);
    expect(unknown.code).toBe("internal");
  });
});

describe("errorCodeMessage", () => {
  it("covers every contract code", () => {
    expect(errorCodeMessage("config_schema_unsupported")).toBe("配置来自更高版本");
    expect(errorCodeMessage("notification_unavailable")).toBe("系统通知不可用");
  });
});
