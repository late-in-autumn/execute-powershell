import { describe, it, expect, afterEach, spyOn } from "bun:test";
import path from "node:path";
import { parseMetadataFooter } from "../src/tools/metadata.js";
import * as powershellExe from "../src/tools/powershell_exe.js";
import { EXECUTE_POWERSHELL_DESCRIPTION } from "../src/tools/execute_powershell.js";
import { createTestTool, mockBunSpawn, TEST_DIR } from "./helpers/v2.js";

describe("tool registration", () => {
  let restoreSpawn: (() => void) | undefined;

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
  });

  it("registers execute_powershell with name, description and input schema", () => {
    const { tool } = createTestTool();

    expect(tool.name).toBe("execute_powershell");
    expect(tool.description).toBe(EXECUTE_POWERSHELL_DESCRIPTION);
    // The description documents PowerShell 7 semantics at the tool boundary.
    expect(tool.description).toContain("pwsh 7.4+");
    expect(tool.description).toContain("-EncodedCommand");
    expect(tool.description).toContain("$ErrorActionPreference='Stop'");
    expect(tool.description).toContain("ParseInput");
    expect(tool.description).toContain("not Bash");
    expect(tool.input).toBeDefined();
    expect(typeof tool.execute).toBe("function");
  });

  it("input schema applies the timeout default and keeps workdir optional", () => {
    const { tool } = createTestTool();

    const parsed = tool.input.parse({ command: "Get-Date", description: "date" });

    expect(parsed.timeout_ms).toBe(120000);
    expect(parsed.workdir).toBeUndefined();
  });

  it("execute returns content with a metadata footer", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "Executed" });
    const { tool, context } = createTestTool({ directory: TEST_DIR });

    const result = await tool.execute(
      { command: "Write-Output test", description: "test", timeout_ms: 5000 },
      context
    );

    expect(result.content).toContain("Executed");

    const metadata = parseMetadataFooter(result.content);
    expect(metadata).not.toBeNull();
    expect(metadata?.exitCode).toBe(0);
    expect(metadata?.endedBy).toBe("exit");
    expect(metadata?.resolvedWorkdir).toBe(path.normalize(TEST_DIR));
    expect(metadata?.shell).toBeDefined();

    // The structured result metadata mirrors the footer.
    expect(result.metadata).toEqual(metadata);
  });

  it("returns error output with metadata when executable resolution fails", async () => {
    const resolverSpy = spyOn(powershellExe, "resolvePowerShellExecutable").mockImplementation(() => {
      throw new Error("PowerShell not found");
    });

    try {
      const { tool, context } = createTestTool({ directory: TEST_DIR });

      const result = await tool.execute(
        { command: "echo test", description: "test", timeout_ms: 5000 },
        context
      );

      expect(result.content).toContain("PowerShell not found");

      const metadata = parseMetadataFooter(result.content);
      expect(metadata).not.toBeNull();
      expect(metadata?.exitCode).toBe(-1);
      expect(metadata?.shell).toBe("unknown");
    } finally {
      resolverSpy.mockRestore();
    }
  });
});
