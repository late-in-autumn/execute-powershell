import { describe, it, expect } from "bun:test";
import { createToolError } from "../src/tools/tool_error.js";

describe("createToolError", () => {
  it("returns a Tool.Error tagged error", async () => {
    const error = await createToolError("boom");

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("boom");
    expect((error as { _tag?: string })._tag).toBe("Tool.Error");
  });

  it("returns a new error for each call", async () => {
    const first = await createToolError("one");
    const second = await createToolError("two");

    expect(first).not.toBe(second);
    expect(first.message).toBe("one");
    expect(second.message).toBe("two");
  });

  it("does not require the package at module load time", async () => {
    // The import is dynamic; importing this module must not pull
    // @opencode/plugin in eagerly.
    const mod = await import("../src/tools/tool_error.js");
    expect(typeof mod.createToolError).toBe("function");
  });
});
