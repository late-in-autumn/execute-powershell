import { describe, it, expect, afterEach } from "bun:test";
import {
  EXTERNAL_DIRECTORY_ASK_MESSAGE,
  EXTERNAL_DIRECTORY_METADATA_KEY,
  createExternalDirectoryAskHook,
  isOwnExternalDirectoryEvaluation,
  markExternalDirectoryMetadata,
} from "../src/tools/permission_hook.js";
import { ExecutePowerShellPlugin } from "../src/index.js";
import {
  createTestTool,
  mockBunSpawn,
  toGlob,
  TEST_DIR,
  TEST_EXTERNAL_DIR,
} from "./helpers/v2.js";

function createEvaluation(overrides: Record<string, unknown> = {}): any {
  return {
    sessionID: "ses_test",
    agent: "build",
    action: "external_directory",
    resources: [toGlob(TEST_EXTERNAL_DIR)],
    metadata: markExternalDirectoryMetadata([TEST_DIR]),
    source: { type: "tool", messageID: "msg_test", id: "call_test" },
    effect: "allow",
    ...overrides,
  };
}

describe("external_directory evaluate hook", () => {
  const hook = createExternalDirectoryAskHook();

  it("upgrades a silent allow to ask for this plugin's boundary check", () => {
    const event = createEvaluation();

    hook(event);

    expect(event.effect).toBe("ask");
    expect(event.message).toBe(EXTERNAL_DIRECTORY_ASK_MESSAGE);
  });

  it("leaves an existing ask untouched", () => {
    const event = createEvaluation({ effect: "ask", message: "original" });

    hook(event);

    expect(event.effect).toBe("ask");
    expect(event.message).toBe("original");
  });

  it("leaves a deny untouched", () => {
    const event = createEvaluation({ effect: "deny" });

    hook(event);

    expect(event.effect).toBe("deny");
    expect(event.message).toBeUndefined();
  });

  it("ignores external_directory evaluations without this plugin's marker", () => {
    const event = createEvaluation({ metadata: { someOtherPlugin: true } });

    hook(event);

    expect(event.effect).toBe("allow");
  });

  it("ignores evaluations with no metadata", () => {
    const event = createEvaluation({ metadata: undefined });

    hook(event);

    expect(event.effect).toBe("allow");
  });

  it("ignores other actions even when the marker is present", () => {
    const event = createEvaluation({ action: "execute_powershell" });

    hook(event);

    expect(event.effect).toBe("allow");
  });

  it("recognises only marked external_directory evaluations", () => {
    expect(isOwnExternalDirectoryEvaluation(createEvaluation())).toBe(true);
    expect(
      isOwnExternalDirectoryEvaluation(createEvaluation({ action: "read" }))
    ).toBe(false);
    expect(
      isOwnExternalDirectoryEvaluation(createEvaluation({ metadata: {} }))
    ).toBe(false);
  });

  it("marks metadata with the boundary roots", () => {
    const metadata = markExternalDirectoryMetadata([TEST_DIR]);

    expect(metadata[EXTERNAL_DIRECTORY_METADATA_KEY]).toBe(true);
    expect(metadata.boundary).toEqual([TEST_DIR]);
  });
});

describe("setup registers the evaluate hook", () => {
  it("registers one evaluate hook and both tools", async () => {
    const registeredHooks: string[] = [];
    const callbacks: Array<(event: any) => void | Promise<void>> = [];
    const added: any[] = [];

    const ctx = {
      options: {},
      storage: {
        get: async () => undefined,
        set: async () => {},
        remove: async () => {},
        scan: async () => ({ entries: [] }),
      },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {},
        }),
      },
      permission: {
        hook: async (name: string, callback: (event: any) => void | Promise<void>) => {
          registeredHooks.push(name);
          callbacks.push(callback);
          return { dispose: async () => {} };
        },
      },
      tool: {
        transform: async (callback: (editor: any) => void) => {
          callback({ add: (tool: unknown) => added.push(tool) });
          return { dispose: async () => {} };
        },
      },
    };

    await ExecutePowerShellPlugin.setup(ctx as any);

    expect(registeredHooks).toEqual(["evaluate"]);
    expect(added.map((tool) => tool.name)).toEqual([
      "execute_powershell",
      "powershell_external_approvals",
    ]);

    const event = createEvaluation();
    await callbacks[0](event);
    expect(event.effect).toBe("ask");
  });

  it("honours rememberExternalApprovals: false", async () => {
    const callbacks: Array<(event: any) => void | Promise<void>> = [];
    const ctx = {
      options: { rememberExternalApprovals: false },
      storage: {
        get: async () => undefined,
        set: async () => {},
        remove: async () => {},
        scan: async () => ({ entries: [] }),
      },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {},
        }),
      },
      permission: {
        hook: async (_name: string, callback: (event: any) => void | Promise<void>) => {
          callbacks.push(callback);
          return { dispose: async () => {} };
        },
      },
      tool: {
        transform: async (callback: (editor: any) => void) => {
          callback({ add: () => {} });
          return { dispose: async () => {} };
        },
      },
    };

    await ExecutePowerShellPlugin.setup(ctx as any);

    const event = createEvaluation();
    await callbacks[0](event);
    expect(event.effect).toBe("ask");
    expect(event.message).toBe(EXTERNAL_DIRECTORY_ASK_MESSAGE);
  });
});

describe("tool integration with the forced approval", () => {
  let restoreSpawn: (() => void) | undefined;

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
  });

  it("forces an approval prompt for out-of-boundary paths", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context, evaluations, prompts } = createTestTool({
      directory: TEST_DIR,
    });

    await tool.execute(
      {
        command: "Get-ChildItem",
        description: "list",
        workdir: TEST_EXTERNAL_DIR,
      },
      context
    );

    const external = evaluations.find((e) => e.action === "external_directory");
    expect(external).toBeDefined();
    expect(external?.effect).toBe("ask");
    expect(prompts).toContain("external_directory");
  });

  it("does not prompt for in-boundary paths", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context, evaluations, prompts } = createTestTool({
      directory: TEST_DIR,
    });

    await tool.execute(
      { command: "Get-ChildItem", description: "list", workdir: TEST_DIR },
      context
    );

    expect(evaluations.some((e) => e.action === "external_directory")).toBe(false);
    expect(prompts).toEqual([]);
  });

  it("does not force a prompt for the execute_powershell action", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context, evaluations, prompts } = createTestTool({
      directory: TEST_DIR,
    });

    await tool.execute(
      { command: "Get-ChildItem", description: "list" },
      context
    );

    const executeEvaluation = evaluations.find(
      (e) => e.action === "execute_powershell"
    );
    expect(executeEvaluation?.effect).toBe("allow");
    expect(prompts).toEqual([]);
  });

  it("still blocks when the engine resolves a deny", async () => {
    const { tool, context } = createTestTool({
      directory: TEST_DIR,
      defaultEffect: "deny",
    });

    await expect(
      tool.execute(
        {
          command: "Get-ChildItem",
          description: "list",
          workdir: TEST_EXTERNAL_DIR,
        },
        context
      )
    ).rejects.toThrow(/Permission denied/);
  });
});
