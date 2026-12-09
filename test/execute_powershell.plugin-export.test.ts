import { describe, it, expect } from "bun:test";
import defaultExport, { ExecutePowerShellPlugin } from "../src/index";
import { EXECUTE_POWERSHELL_DESCRIPTION } from "../src/tools/execute_powershell.js";

describe("plugin export", () => {
  it("default-exports the plugin definition", () => {
    expect(defaultExport).toBeDefined();
    expect(defaultExport).toBe(ExecutePowerShellPlugin);
  });

  it("exposes a stable plugin id", () => {
    expect(defaultExport.id).toBe("execute-powershell");
  });

  it("exposes a setup function", () => {
    expect(typeof defaultExport.setup).toBe("function");
  });

  function fakeCtx(options: Record<string, unknown>, added: any[], removed: string[]) {
    return {
      options,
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
        hook: async () => ({ dispose: async () => {} }),
      },
      tool: {
        transform: async (callback: (editor: any) => void) => {
          callback({
            add: (tool: unknown) => {
              added.push(tool);
            },
            remove: (id: string) => {
              removed.push(id);
            },
          });
          return { dispose: async () => {} };
        },
      },
    };
  }

  it("setup registers execute_powershell through ctx.tool.transform", async () => {
    const added: any[] = [];
    const removed: string[] = [];
    const registeredHooks: string[] = [];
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
        hook: async (name: string) => {
          registeredHooks.push(name);
          return { dispose: async () => {} };
        },
      },
      tool: {
        transform: async (callback: (editor: any) => void) => {
          callback({
            add: (tool: unknown) => {
              added.push(tool);
            },
            remove: (id: string) => {
              removed.push(id);
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    await defaultExport.setup(ctx as any);

    expect(registeredHooks).toEqual(["evaluate"]);
    expect(added.map((tool) => tool.name)).toEqual([
      "execute_powershell",
      "powershell_external_approvals",
    ]);
    // the built-in shell tool is left alone by default
    expect(removed).toEqual([]);

    const executePowerShell = added[0];
    expect(executePowerShell.description).toBe(EXECUTE_POWERSHELL_DESCRIPTION);
    expect(typeof executePowerShell.execute).toBe("function");
  });

  it("setup removes the built-in shell tool when disableBuiltinShell is true", async () => {
    const added: any[] = [];
    const removed: string[] = [];
    const ctx = fakeCtx({ disableBuiltinShell: true }, added, removed);

    await defaultExport.setup(ctx as any);

    expect(removed).toEqual(["shell"]);
    expect(added.map((tool) => tool.name)).toEqual([
      "execute_powershell",
      "powershell_external_approvals",
    ]);
  });

  it("importing src/index.ts performs no side-effect execution", async () => {
    const originalSpawn = Bun.spawn;
    let spawned = false;
    (Bun as unknown as { spawn: unknown }).spawn = () => {
      spawned = true;
      throw new Error("import must not spawn processes");
    };

    try {
      await import(`../src/index?side-effect-check=${Date.now()}`);
    } finally {
      (Bun as unknown as { spawn: typeof originalSpawn }).spawn = originalSpawn;
    }

    expect(spawned).toBe(false);
  });
});
