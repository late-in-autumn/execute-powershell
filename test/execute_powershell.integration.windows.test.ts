import { describe, it, expect, spyOn, afterEach } from "bun:test";
import { parseMetadataFooter } from "../src/tools/metadata.js";
import * as powershellExe from "../src/tools/powershell_exe.js";
import { createTestTool } from "./helpers/v2.js";

describe("execute_powershell Windows Integration", () => {
  // Skip all tests on non-Windows platforms
  if (process.platform !== "win32") {
    it.skip("skipped on non-Windows platform", () => {});
    return;
  }

  const workdir = process.cwd();

  function createTool() {
    return createTestTool({ directory: workdir });
  }

  describe("stdin-driven execution", () => {
    it("validates combined stdout and stderr output", async () => {
      const { tool, context } = createTool();

      const result = await tool.execute(
        {
          command: "Write-Host 'STDOUT_LINE'; Write-Error 'STDERR_LINE' 2>&1",
          description: "Test combined output capture",
          timeout_ms: 30000,
        },
        context
      );

      const content = result.content;
      expect(typeof content).toBe("string");

      // Assert both stdout and stderr markers are present
      expect(content).toContain("STDOUT_LINE");
      expect(content).toContain("STDERR_LINE");

      // Verify metadata footer is present
      expect(content).toContain("<powershell_metadata>");

      const metadata = parseMetadataFooter(content);
      expect(metadata).not.toBeNull();
      // PowerShell exits non-zero as soon as an error record is written, even
      // with 2>&1 and even though the command itself "succeeded".
      expect(metadata?.exitCode).toBe(1);
      expect(metadata?.endedBy).toBe("exit");
      expect(metadata?.shell).toMatch(/^(pwsh|powershell)$/);
      expect(metadata?.resolvedWorkdir).toBe(workdir);
    });

    it("handles multi-line output from stdin command", async () => {
      const { tool, context } = createTool();

      const result = await tool.execute(
        {
          command: "Write-Host 'Line1'; Write-Host 'Line2'; Write-Host 'Line3'",
          description: "Test multi-line output",
          timeout_ms: 30000,
        },
        context
      );

      const metadata = parseMetadataFooter(result.content);
      expect(metadata).not.toBeNull();
      expect(metadata?.exitCode).toBe(0);

      const contentOnly = result.content.replace(
        /<powershell_metadata>.*<\/powershell_metadata>/s,
        ""
      );
      expect(contentOnly).toContain("Line1");
      expect(contentOnly).toContain("Line2");
      expect(contentOnly).toContain("Line3");
      expect(contentOnly.split("\n").length).toBeGreaterThanOrEqual(3);
    });
  });

  describe("exit code propagation", () => {
    it("propagates non-zero exit code in metadata footer", async () => {
      const { tool, context } = createTool();

      const result = await tool.execute(
        { command: "exit 42", description: "Test non-zero exit code", timeout_ms: 30000 },
        context
      );

      const metadata = parseMetadataFooter(result.content);
      expect(metadata).not.toBeNull();
      expect(metadata?.exitCode).toBe(42);
      expect(metadata?.endedBy).toBe("exit");
    });

    it("handles exit code 1 for failed commands", async () => {
      const { tool, context } = createTool();

      const result = await tool.execute(
        {
          command: "throw 'Intentional error'",
          description: "Test error exit code",
          timeout_ms: 30000,
        },
        context
      );

      const metadata = parseMetadataFooter(result.content);
      expect(metadata).not.toBeNull();
      expect(metadata?.exitCode).toBe(1);
      expect(metadata?.endedBy).toBe("exit");
    });

    it("captures various non-zero exit codes", async () => {
      const exitCodes = [1, 2, 5, 255];
      // Each call spawns a version probe (cached), an AST pre-check process
      // and the command process, so allow generous time per iteration.

      for (const expectedCode of exitCodes) {
        const { tool, context } = createTool();

        const result = await tool.execute(
          {
            command: `exit ${expectedCode}`,
            description: `Test exit code ${expectedCode}`,
            timeout_ms: 30000,
          },
          context
        );

        const metadata = parseMetadataFooter(result.content);
        expect(metadata).not.toBeNull();
        expect(metadata?.exitCode).toBe(expectedCode);
      }
    }, 60000);
  });

  describe("missing executable error", () => {
    let resolveSpy: ReturnType<typeof spyOn<typeof powershellExe, "resolvePowerShellExecutable">>;

    afterEach(() => {
      if (resolveSpy) {
        resolveSpy.mockRestore();
      }
    });

    it("handles missing executable error through resolver override", async () => {
      resolveSpy = spyOn(powershellExe, "resolvePowerShellExecutable");
      resolveSpy.mockImplementation(() => {
        throw new Error(
          "PowerShell not found. Please install PowerShell (pwsh) or Windows PowerShell (powershell.exe)."
        );
      });

      const { tool, context } = createTool();

      const result = await tool.execute(
        {
          command: "Get-Date",
          description: "Test missing executable handling",
          timeout_ms: 30000,
        },
        context
      );

      expect(result.content).toContain("PowerShell not found");

      const metadata = parseMetadataFooter(result.content);
      expect(metadata).not.toBeNull();
      expect(metadata?.exitCode).toBe(-1);
    });

    it("provides clear error message when resolver fails", async () => {
      resolveSpy = spyOn(powershellExe, "resolvePowerShellExecutable");
      resolveSpy.mockImplementation(() => {
        throw new Error("Custom resolver error message");
      });

      const { tool, context } = createTool();

      const result = await tool.execute(
        {
          command: "echo test",
          description: "Test resolver error message",
          timeout_ms: 30000,
        },
        context
      );

      expect(result.content).toContain("Custom resolver error message");

      const metadata = parseMetadataFooter(result.content);
      expect(metadata).not.toBeNull();
      expect(metadata?.exitCode).toBeLessThan(0);
    });
  });

  describe("real Windows execution verification", () => {
    it("successfully executes Get-Location and returns working directory", async () => {
      const { tool, context } = createTool();

      const result = await tool.execute(
        {
          command: "Get-Location | Select-Object -ExpandProperty Path",
          description: "Test Get-Location command",
          timeout_ms: 30000,
        },
        context
      );

      const metadata = parseMetadataFooter(result.content);
      expect(metadata).not.toBeNull();
      expect(metadata?.exitCode).toBe(0);
      expect(metadata?.resolvedWorkdir).toBe(workdir);
      expect(metadata?.durationMs).toBeGreaterThan(0);
      expect(metadata?.durationMs).toBeLessThan(30000);
    });

    it("respects timeout parameter in metadata", async () => {
      const { tool, context } = createTool();
      const customTimeout = 60000;

      const result = await tool.execute(
        {
          command: "Get-Date",
          description: "Test timeout in metadata",
          timeout_ms: customTimeout,
        },
        context
      );

      const metadata = parseMetadataFooter(result.content);
      expect(metadata).not.toBeNull();
      expect(metadata?.timeoutMs).toBe(customTimeout);
    });
  });
});
