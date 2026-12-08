import { describe, it, expect } from "bun:test";
import plugin, { ExecutePowerShellPlugin } from "../dist/index.js";

describe("package exports", () => {
  it("default-exports the plugin definition from dist/index.js", () => {
    expect(plugin).toBeDefined();
    expect(plugin).toBe(ExecutePowerShellPlugin);
  });

  it("exposes a stable plugin id", () => {
    expect(plugin.id).toBe("execute-powershell");
  });

  it("exposes a setup function", () => {
    expect(typeof plugin.setup).toBe("function");
  });
});
