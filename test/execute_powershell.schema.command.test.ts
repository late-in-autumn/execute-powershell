import { describe, it, expect } from "bun:test";
import { inputSchema } from "../src/tools/execute_powershell.js";

describe("command argument schema", () => {
  it("accepts a normal command", () => {
    const result = inputSchema.safeParse({
      command: "Get-Date",
      description: "date",
    });

    expect(result.success).toBe(true);
  });

  it("rejects an empty command", () => {
    const result = inputSchema.safeParse({ command: "", description: "d" });

    expect(result.success).toBe(false);
  });

  it("rejects a missing command", () => {
    const result = inputSchema.safeParse({ description: "d" });

    expect(result.success).toBe(false);
  });

  it("still accepts whitespace-only commands, which the runtime guard rejects", () => {
    // `.min(1)` guards the empty string; a command with no derivable permission
    // pattern is refused at runtime with a Tool.Error.
    const result = inputSchema.safeParse({ command: "   ", description: "d" });

    expect(result.success).toBe(true);
  });
});
