import { describe, it, expect, afterEach } from "bun:test";
import path from "node:path";
import { assertExecutePowerShellPermission } from "../src/tools/permissions.js";
import { parseMetadataFooter } from "../src/tools/metadata.js";
import {
  createFakePluginContext,
  createFakeToolContext,
  createTestTool,
  mockBunSpawn,
  setupSpawnMock,
  TEST_DIR,
} from "./helpers/v2.js";

describe("execute_powershell permission assert", () => {
  let restoreSpawn: (() => void) | undefined;

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
  });

  describe("assertExecutePowerShellPermission", () => {
    it("asserts the execute_powershell action", async () => {
      const { ctx, asserts } = createFakePluginContext();

      await assertExecutePowerShellPermission(ctx, createFakeToolContext(), "Get-Process");

      expect(asserts).toHaveLength(1);
      expect(asserts[0].action).toBe("execute_powershell");
    });

    it("passes the command as the only resource", async () => {
      const { ctx, asserts } = createFakePluginContext();
      const command = "Get-Process -Name chrome";

      await assertExecutePowerShellPermission(ctx, createFakeToolContext(), command);

      expect(asserts[0].resources).toEqual([command]);
    });

    it("proposes the derived always pattern in save", async () => {
      const { ctx, asserts } = createFakePluginContext();

      await assertExecutePowerShellPermission(
        ctx,
        createFakeToolContext(),
        "Get-Process -Name chrome"
      );

      expect(asserts[0].save).toEqual(["Get-Process *"]);
    });

    it("passes session and agent from the tool context", async () => {
      const { ctx, asserts } = createFakePluginContext();

      await assertExecutePowerShellPermission(
        ctx,
        createFakeToolContext({ sessionID: "ses_other", agent: "plan" }),
        "Get-Process"
      );

      expect(asserts[0].sessionID).toBe("ses_other");
      expect(asserts[0].agent).toBe("plan");
    });

    it("attaches the tool call as the permission source", async () => {
      const { ctx, asserts } = createFakePluginContext();

      await assertExecutePowerShellPermission(
        ctx,
        createFakeToolContext({ messageID: "msg_other", id: "call_other" }),
        "Get-Process"
      );

      expect(asserts[0].source).toEqual({
        type: "tool",
        messageID: "msg_other",
        id: "call_other",
      });
    });

    it("passes empty metadata", async () => {
      const { ctx, asserts } = createFakePluginContext();

      await assertExecutePowerShellPermission(ctx, createFakeToolContext(), "Get-Process");

      expect(asserts[0].metadata).toEqual({});
    });

    it("handles a command with an ampersand prefix", async () => {
      const { ctx, asserts } = createFakePluginContext();

      await assertExecutePowerShellPermission(
        ctx,
        createFakeToolContext(),
        "& script.ps1 -Verbose"
      );

      expect(asserts[0].resources).toEqual(["& script.ps1 -Verbose"]);
      expect(asserts[0].save).toEqual(["script.ps1 *"]);
    });
  });

  describe("tool permission integration", () => {
    it("asserts permission before spawning a process", async () => {
      const order: string[] = [];
      const { tool, context, asserts } = createTestTool({
        directory: TEST_DIR,
        onAssert: () => {
          order.push("assert");
        },
      });

      const baseSpawn = setupSpawnMock({ stdout: "Executed" });
      restoreSpawn = mockBunSpawn((spawnArgs: any) => {
        order.push("spawn");
        return baseSpawn(spawnArgs);
      });

      const result = await tool.execute(
        { command: "Get-Process", description: "List processes" },
        context
      );

      // The permission assert happens before any process is spawned. The only
      // spawns are the cached version probe and the single wrapper process
      // (the AST pre-check runs in-process, so there is no validator spawn).
      expect(order[0]).toBe("assert");
      expect(order.slice(1)).toEqual(["spawn", "spawn"]);
      expect(asserts).toHaveLength(1);
      expect(asserts[0].action).toBe("execute_powershell");
      expect(asserts[0].resources).toEqual(["Get-Process"]);

      expect(result.content).toContain("Executed");
      const metadata = parseMetadataFooter(result.content);
      expect(metadata?.exitCode).toBe(0);
      expect(metadata?.resolvedWorkdir).toBe(path.normalize(TEST_DIR));
    });

    it("passes the exact command to the permission assert", async () => {
      const commands = [
        "Get-Process",
        "Get-ChildItem -Recurse",
        "Invoke-Expression 'Write-Host test'",
        "& 'C:\\Program Files\\script.ps1'",
      ];

      for (const command of commands) {
        const { tool, context, asserts } = createTestTool({ directory: TEST_DIR });
        restoreSpawn = mockBunSpawn({ stdout: "output" });

        await tool.execute({ command, description: "Test command" }, context);

        expect(asserts).toHaveLength(1);
        expect(asserts[0].action).toBe("execute_powershell");
        expect(asserts[0].resources).toEqual([command]);
        restoreSpawn();
        restoreSpawn = undefined;
      }
    });

    it("derives the always pattern for various command formats", async () => {
      const testCases = [
        { command: "Get-Process", expected: "Get-Process *" },
        { command: "  Get-Process  ", expected: "Get-Process *" },
        { command: "Get-ChildItem -Path C:\\", expected: "Get-ChildItem *" },
        { command: "& script.ps1", expected: "script.ps1 *" },
        { command: ". script.ps1 -Param value", expected: "script.ps1 *" },
      ];

      for (const { command, expected } of testCases) {
        const { tool, context, asserts } = createTestTool({ directory: TEST_DIR });
        restoreSpawn = mockBunSpawn({ stdout: "output" });

        await tool.execute({ command, description: "Test command" }, context);

        const executeCall = asserts.find((a) => a.action === "execute_powershell");
        expect(executeCall).toBeDefined();
        expect(executeCall?.save).toEqual([expected]);
        restoreSpawn();
        restoreSpawn = undefined;
      }
    });

    it("propagates a permission rejection without spawning", async () => {
      const { tool, context } = createTestTool({
        directory: TEST_DIR,
        onAssert: () => {
          throw new Error("Permission denied: execute_powershell");
        },
      });

      let spawnCalled = false;
      restoreSpawn = mockBunSpawn(() => {
        spawnCalled = true;
        return setupSpawnMock({ stdout: "output" })();
      });

      await expect(
        tool.execute({ command: "Get-Process", description: "List processes" }, context)
      ).rejects.toThrow("Permission denied: execute_powershell");

      expect(spawnCalled).toBe(false);
    });

    it("refuses a command with no derivable permission pattern", async () => {
      let spawnCalled = false;
      restoreSpawn = mockBunSpawn(() => {
        spawnCalled = true;
        return setupSpawnMock({ stdout: "output" })();
      });

      const { tool, context, asserts } = createTestTool({ directory: TEST_DIR });

      await expect(
        tool.execute({ command: "&", description: "no real command" }, context)
      ).rejects.toThrow(/cannot derive a permission pattern/);

      expect(spawnCalled).toBe(false);
      expect(asserts).toHaveLength(0);
    });

    it("refuses a whitespace-only command", async () => {
      const { tool, context, asserts } = createTestTool({ directory: TEST_DIR });

      await expect(
        tool.execute({ command: "   ", description: "blank" }, context)
      ).rejects.toThrow(/cannot derive a permission pattern/);

      expect(asserts).toHaveLength(0);
    });
  });
});
