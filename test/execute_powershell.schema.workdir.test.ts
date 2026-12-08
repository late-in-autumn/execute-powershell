import { describe, it, expect, afterEach } from "bun:test";
import path from "node:path";
import { inputSchema } from "../src/tools/execute_powershell.js";
import { parseMetadataFooter } from "../src/tools/metadata.js";
import { createTestTool, mockBunSpawn, TEST_DIR } from "./helpers/v2.js";

const explicitDir =
  process.platform === "win32" ? "C:\\explicit\\path" : "/explicit/path";

describe("workdir argument schema", () => {
  it("accepts workdir when provided", () => {
    const result = inputSchema.parse({
      command: "echo test",
      description: "test command",
      workdir: explicitDir,
    });

    expect(result.workdir).toBe(explicitDir);
  });

  it("accepts omitted workdir", () => {
    const result = inputSchema.parse({
      command: "echo test",
      description: "test command",
    });

    expect(result.workdir).toBeUndefined();
  });
});

describe("workdir runtime default behavior", () => {
  let restoreSpawn: (() => void) | undefined;

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
  });

  it("defaults workdir to the session directory when omitted", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "Executed" });
    const { tool, context } = createTestTool({ directory: TEST_DIR });

    const result = await tool.execute(
      { command: "echo test", description: "test command" },
      context
    );

    expect(result.content).toContain("Executed");

    const metadata = parseMetadataFooter(result.content);
    expect(metadata).not.toBeNull();
    expect(metadata?.resolvedWorkdir).toBe(path.normalize(TEST_DIR));
  });

  it("preserves an explicit workdir argument", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "Executed" });
    const { tool, context } = createTestTool({ directory: TEST_DIR });

    const result = await tool.execute(
      { command: "echo test", description: "test command", workdir: explicitDir },
      context
    );

    expect(result.content).toContain("Executed");

    const metadata = parseMetadataFooter(result.content);
    expect(metadata).not.toBeNull();
    expect(metadata?.resolvedWorkdir).toBe(path.normalize(explicitDir));
  });

  it("resolves a relative workdir against the session directory", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "Executed" });
    const { tool, context } = createTestTool({ directory: TEST_DIR });

    const result = await tool.execute(
      { command: "echo test", description: "test command", workdir: "./src" },
      context
    );

    const metadata = parseMetadataFooter(result.content);
    expect(metadata?.resolvedWorkdir).toBe(path.resolve(TEST_DIR, "src"));
  });
});
