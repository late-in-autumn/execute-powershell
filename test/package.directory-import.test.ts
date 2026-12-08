import { describe, it, expect } from "bun:test";

describe("package directory import", () => {
  it("loads the plugin definition from an absolute package directory path", async () => {
    const mod = await import(process.cwd());

    expect(mod.default).toBeDefined();
    expect(mod.default.id).toBe("execute-powershell");
    expect(typeof mod.default.setup).toBe("function");
  });
});
