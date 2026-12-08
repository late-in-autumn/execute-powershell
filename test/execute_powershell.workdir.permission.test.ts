import { describe, it, expect, afterEach } from "bun:test";
import path from "node:path";
import {
  assertExternalDirectories,
  buildAllowedRoots,
} from "../src/tools/workdir.js";
import { EXTERNAL_DIRECTORY_METADATA_KEY } from "../src/tools/permission_hook.js";
import {
  createFakePluginContext,
  createFakeToolContext,
  createTestTool,
  mockBunSpawn,
  setupSpawnMock,
  toGlob,
  TEST_DIR,
  TEST_EXTERNAL_DIR,
  TEST_INSTANCE_DIR,
  TEST_INSTANCE_PROJECT_DIR,
  TEST_WORKTREE_DIR,
} from "./helpers/v2.js";

describe("assertExternalDirectories", () => {
  const roots = [TEST_DIR, TEST_WORKTREE_DIR];

  it("asserts external_directory when a path is outside the boundary", async () => {
    const { ctx, asserts } = createFakePluginContext();

    await assertExternalDirectories(ctx, createFakeToolContext(), [TEST_EXTERNAL_DIR], roots);

    expect(asserts).toHaveLength(1);
    expect(asserts[0].action).toBe("external_directory");
  });

  it("does not assert when the path is inside the session directory", async () => {
    const { ctx, asserts } = createFakePluginContext();
    const internal = path.join(TEST_DIR, "src");

    await assertExternalDirectories(ctx, createFakeToolContext(), [internal], roots);

    expect(asserts).toHaveLength(0);
  });

  it("does not assert when the path is inside the worktree root", async () => {
    const { ctx, asserts } = createFakePluginContext();
    const worktreePath = path.join(TEST_WORKTREE_DIR, "build");

    await assertExternalDirectories(ctx, createFakeToolContext(), [worktreePath], roots);

    expect(asserts).toHaveLength(0);
  });

  it("builds a recursive glob with forward slashes", async () => {
    const { ctx, asserts } = createFakePluginContext();

    await assertExternalDirectories(ctx, createFakeToolContext(), [TEST_EXTERNAL_DIR], roots);

    const pattern = asserts[0].resources[0];
    expect(pattern).not.toContain("\\");
    expect(pattern).toContain("/");
    expect(pattern.endsWith("/**")).toBe(true);
    expect(pattern).toBe(toGlob(TEST_EXTERNAL_DIR));
  });

  it("does not propose durable save patterns", async () => {
    const { ctx, asserts } = createFakePluginContext();

    await assertExternalDirectories(ctx, createFakeToolContext(), [TEST_EXTERNAL_DIR], roots);

    // An approval cannot be persisted: the evaluate hook would upgrade the
    // resulting allow back to an ask on the next call.
    expect(asserts[0].save).toBeUndefined();
  });

  it("marks the assert as this plugin's boundary check", async () => {
    const { ctx, asserts } = createFakePluginContext();

    await assertExternalDirectories(ctx, createFakeToolContext(), [TEST_EXTERNAL_DIR], roots);

    expect(asserts[0].metadata?.[EXTERNAL_DIRECTORY_METADATA_KEY]).toBe(true);
    expect(asserts[0].metadata?.boundary).toEqual(roots);
    expect(asserts[0].source).toEqual({
      type: "tool",
      messageID: "msg_test",
      id: "call_test",
    });
  });

  it("deduplicates repeated external paths into one assert", async () => {
    const { ctx, asserts } = createFakePluginContext();

    await assertExternalDirectories(
      ctx,
      createFakeToolContext(),
      [TEST_EXTERNAL_DIR, TEST_EXTERNAL_DIR],
      roots
    );

    expect(asserts).toHaveLength(1);
    expect(asserts[0].resources).toEqual([toGlob(TEST_EXTERNAL_DIR)]);
  });
});

describe("execute_powershell external_directory permission integration", () => {
  let restoreSpawn: (() => void) | undefined;

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
  });

  it("asserts execute_powershell first, then external_directory", async () => {
    const order: string[] = [];
    const { tool, context, asserts } = createTestTool({
      directory: TEST_DIR,
      onAssert: (input) => {
        order.push(input.action);
      },
    });
    restoreSpawn = mockBunSpawn({ stdout: "output" });

    await tool.execute(
      {
        command: "Get-Process",
        description: "List processes",
        workdir: TEST_EXTERNAL_DIR,
      },
      context
    );

    expect(order).toEqual(["execute_powershell", "external_directory"]);
    expect(asserts).toHaveLength(2);

    const external = asserts.find((a) => a.action === "external_directory");
    expect(external?.resources).toEqual([toGlob(TEST_EXTERNAL_DIR)]);
  });

  it("does not assert external_directory for a workdir inside the boundary", async () => {
    const { tool, context, asserts } = createTestTool({ directory: TEST_DIR });
    restoreSpawn = mockBunSpawn({ stdout: "output" });

    await tool.execute(
      {
        command: "Get-Process",
        description: "List processes",
        workdir: path.join(TEST_DIR, "src", "components"),
      },
      context
    );

    expect(asserts).toHaveLength(1);
    expect(asserts[0].action).toBe("execute_powershell");
  });

  it("asserts external_directory for the exact session directory root", async () => {
    const { tool, context, asserts } = createTestTool({ directory: TEST_DIR });
    restoreSpawn = mockBunSpawn({ stdout: "output" });

    await tool.execute(
      { command: "Get-Process", description: "List processes", workdir: TEST_DIR },
      context
    );

    expect(asserts).toHaveLength(1);
    expect(asserts[0].action).toBe("execute_powershell");
  });

  it("asserts external_directory when the command references an external path", async () => {
    const { tool, context, asserts } = createTestTool({ directory: TEST_DIR });
    restoreSpawn = mockBunSpawn({ stdout: "output" });

    const externalFile = path.join(TEST_EXTERNAL_DIR, "system.log");

    await tool.execute(
      {
        command: `Get-Content -Path '${externalFile}'`,
        description: "Read external file",
      },
      context
    );

    const external = asserts.find((a) => a.action === "external_directory");
    expect(external).toBeDefined();
    expect(external?.resources).toContain(toGlob(TEST_EXTERNAL_DIR));
  });

  it("does not spawn when external_directory is denied", async () => {
    const { tool, context } = createTestTool({
      directory: TEST_DIR,
      onAssert: (input) => {
        if (input.action === "external_directory") {
          throw new Error("Denied external_directory");
        }
      },
    });

    let spawnCalled = false;
    restoreSpawn = mockBunSpawn(() => {
      spawnCalled = true;
      return setupSpawnMock({ stdout: "output" })();
    });

    await expect(
      tool.execute(
        {
          command: `Get-Content -Path '${path.join(TEST_EXTERNAL_DIR, "system.log")}'`,
          description: "Read external file",
        },
        context
      )
    ).rejects.toThrow("Denied external_directory");

    expect(spawnCalled).toBe(false);
  });

  it("derives roots from the session only, never the plugin instance location", () => {
    const roots = buildAllowedRoots(TEST_DIR, TEST_WORKTREE_DIR);

    expect(roots).toEqual([
      path.normalize(TEST_DIR),
      path.normalize(TEST_WORKTREE_DIR),
    ]);
    expect(roots).not.toContain(path.normalize(TEST_INSTANCE_DIR));
    expect(roots).not.toContain(path.normalize(TEST_INSTANCE_PROJECT_DIR));
  });
});
