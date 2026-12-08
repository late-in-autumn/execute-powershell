import { describe, it, expect } from "bun:test";
import plugin from "../src/index";

describe("smoke test", () => {
  it("default-exports a V2 plugin definition", () => {
    expect(plugin).toBeDefined();
    expect(plugin.id).toBe("execute-powershell");
    expect(typeof plugin.setup).toBe("function");
  });
});
