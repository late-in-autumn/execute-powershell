import { mock } from "bun:test";
import path from "node:path";
import { createExecutePowerShellTool } from "../../src/tools/execute_powershell.js";
import { createExternalDirectoryAskHook } from "../../src/tools/permission_hook.js";
import {
  createExternalDirectoryApprovals,
  watchPermissionEvents,
} from "../../src/tools/approvals.js";

/** Shape of a V2 `ctx.permission.assert` input. */
export interface AssertInput {
  sessionID: string;
  agent?: string;
  action: string;
  resources: string[];
  save?: string[];
  metadata?: Record<string, unknown>;
  source?: { type: string; messageID: string; id: string };
}

export interface FakePluginContextOptions {
  /** Session directory, and the default plugin location. Defaults to `process.cwd()`. */
  directory?: string;
  /** Directory reported by `ctx.session.get`. Defaults to `directory`. */
  sessionDirectory?: string;
  /** Project ID reported by `ctx.session.get`. Defaults to `test-project`. */
  projectID?: string;
  /**
   * Directory of the plugin *instance* (`ctx.location`). Defaults to
   * `TEST_INSTANCE_DIR`, deliberately different from the session directory so
   * any code that leaks the instance location into the boundary fails a test.
   */
  instanceDirectory?: string;
  /** Replaces `ctx.session.get` entirely (throw to simulate a lookup failure). */
  sessionGet?: () => Promise<unknown>;
  /** Called after each assert is recorded; throw to simulate a denial. */
  onAssert?: (input: AssertInput) => void | Promise<void>;
  /**
   * Effect the engine resolves before evaluate hooks run. Defaults to `allow`,
   * matching V2's base policy.
   */
  defaultEffect?: "allow" | "ask" | "deny";
  /** Events the fake event stream yields, in order. */
  permissionEvents?: unknown[];
  /** Disables durable approvals, mirroring `rememberExternalApprovals: false`. */
  rememberExternalApprovals?: boolean;
}

/** A permission evaluation as seen by an evaluate hook. */
export interface FakeEvaluation {
  sessionID: string;
  agent?: string;
  action: string;
  resources: readonly string[];
  metadata?: Record<string, unknown>;
  source?: { type: string; messageID: string; id: string };
  effect: "allow" | "ask" | "deny";
  message?: string;
}

export interface FakeToolContextOptions {
  signal?: AbortSignal;
  sessionID?: string;
  agent?: string;
  messageID?: string;
  id?: string;
}

/** Platform-appropriate absolute fixtures, so path assertions hold on any OS. */
export const TEST_DIR =
  process.platform === "win32" ? "C:\\project\\root" : "/project/root";
export const TEST_PROJECT_DIR =
  process.platform === "win32" ? "C:\\project" : "/project";
export const TEST_WORKTREE_DIR =
  process.platform === "win32"
    ? "C:\\project\\root\\.worktrees\\task-013"
    : "/project/root/.worktrees/task-013";
export const TEST_EXTERNAL_DIR =
  process.platform === "win32" ? "C:\\var\\log\\external" : "/var/log/external";
/** Where the plugin instance loaded — intentionally outside every session fixture. */
export const TEST_INSTANCE_DIR =
  process.platform === "win32" ? "C:\\opencode\\instance" : "/opencode/instance";
export const TEST_INSTANCE_PROJECT_DIR =
  process.platform === "win32" ? "C:\\opencode" : "/opencode";

/** The glob `assertExternalDirectories` builds for a directory. */
export function toGlob(dir: string): string {
  return path.normalize(dir).replace(/\\/g, "/") + "/**";
}

export function createFakePluginContext(
  options: FakePluginContextOptions = {}
): {
  ctx: any;
  asserts: AssertInput[];
  evaluations: FakeEvaluation[];
  prompts: string[];
  hooks: Record<string, Array<(event: any) => void | Promise<void>>>;
  storage: Map<string, unknown>;
} {
  const directory = options.directory ?? process.cwd();
  const sessionDirectory = options.sessionDirectory ?? directory;
  const projectID = options.projectID ?? "test-project";
  const instanceDirectory = options.instanceDirectory ?? TEST_INSTANCE_DIR;
  const asserts: AssertInput[] = [];
  const evaluations: FakeEvaluation[] = [];
  const prompts: string[] = [];
  const hooks: Record<string, Array<(event: any) => void | Promise<void>>> = {};
  const storage = new Map<string, unknown>();

  const ctx = {
    location: {
      directory: instanceDirectory,
      project: {
        id: "test-project",
        directory: TEST_INSTANCE_PROJECT_DIR,
        canonical: TEST_INSTANCE_PROJECT_DIR,
      },
    },
    permission: {
      hook: async (
        name: string,
        callback: (event: any) => void | Promise<void>
      ) => {
        (hooks[name] ??= []).push(callback);
        return {
          dispose: async () => {
            hooks[name] = (hooks[name] ?? []).filter((h) => h !== callback);
          },
        };
      },
      assert: async (input: AssertInput) => {
        asserts.push(input);

        // Mirror the engine: resolve an effect, let evaluate hooks mutate it,
        // then act on the final effect.
        const evaluation: FakeEvaluation = {
          sessionID: input.sessionID,
          agent: input.agent,
          action: input.action,
          resources: input.resources,
          metadata: input.metadata,
          source: input.source,
          effect: options.defaultEffect ?? "allow",
        };

        for (const callback of hooks["evaluate"] ?? []) {
          await callback(evaluation);
        }

        evaluations.push({ ...evaluation });

        if (evaluation.effect === "deny") {
          throw new Error(`Permission denied: ${input.action}`);
        }
        // An `ask` prompts the user; the fake approves it.
        if (evaluation.effect === "ask") prompts.push(input.action);

        if (options.onAssert) await options.onAssert(input);
      },
    },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value);
      },
      remove: async (key: string) => {
        storage.delete(key);
      },
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...storage.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
      }),
    },
    event: {
      subscribe: ({ types }: { types?: string[] } = {}) => ({
        async *[Symbol.asyncIterator]() {
          for (const event of options.permissionEvents ?? []) {
            const type = (event as { type?: string }).type;
            if (!types || (type && types.includes(type))) yield event;
          }
        },
      }),
    },
    session: {
      get:
        options.sessionGet ??
        (async () => ({
          id: "ses_test",
          projectID,
          location: { directory: sessionDirectory },
        })),
    },
  };

  return { ctx, asserts, evaluations, prompts, hooks, storage };
}

export function createFakeToolContext(
  options: FakeToolContextOptions = {}
): any {
  return {
    sessionID: options.sessionID ?? "ses_test",
    agent: options.agent ?? "build",
    messageID: options.messageID ?? "msg_test",
    id: options.id ?? "call_test",
    signal: options.signal ?? new AbortController().signal,
    progress: async () => {},
  };
}

/**
 * Builds the tool together with a fake plugin context and tool context.
 *
 * The plugin's real evaluate hook and permission-event watcher are wired onto
 * the fake context, mirroring what `setup` does, so tool-level tests exercise
 * the production approval and durable-approval paths.
 */
export function createTestTool(
  options: FakePluginContextOptions & FakeToolContextOptions = {}
) {
  const fake = createFakePluginContext(options);

  const approvals = createExternalDirectoryApprovals(fake.ctx, {
    enabled: options.rememberExternalApprovals !== false,
  });
  const events = new AbortController();
  watchPermissionEvents(fake.ctx, approvals, events.signal);

  void fake.ctx.permission.hook("evaluate", createExternalDirectoryAskHook(approvals));

  const tool = createExecutePowerShellTool(fake.ctx, { approvals });
  const context = createFakeToolContext(options);
  return { ...fake, tool, context, approvals, events };
}

export function createStreamFromString(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

export interface SpawnMockOptions {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  pid?: number;
  /** Delays both output and exit, for timeout tests. */
  delayMs?: number;
}

/** Mocks `Bun.spawn` with a fixed stdout/stderr pair. */
export function setupSpawnMock(options: SpawnMockOptions = {}) {
  const {
    stdout = "",
    stderr = "",
    exitCode = 0,
    pid = 12345,
    delayMs = 0,
  } = options;

  return mock(() => {
    const encoder = new TextEncoder();
    const stream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          const emit = () => {
            controller.enqueue(encoder.encode(text));
            controller.close();
          };
          if (delayMs > 0) setTimeout(emit, delayMs);
          else emit();
        },
      });

    return {
      stdout: stream(stdout),
      stderr: stream(stderr),
      stdin: { write: () => {} },
      exited:
        delayMs > 0
          ? new Promise((resolve) => setTimeout(() => resolve(exitCode), delayMs))
          : Promise.resolve(exitCode),
      pid,
    } as unknown as ReturnType<typeof Bun.spawn>;
  });
}

/** Replaces `Bun.spawn` and returns a restore function. */
export function mockBunSpawn(
  options: SpawnMockOptions | ReturnType<typeof mock>
): () => void {
  const original = Bun.spawn;
  const impl =
    typeof options === "function" ? options : setupSpawnMock(options);
  (Bun as unknown as { spawn: unknown }).spawn = impl;
  return () => {
    (Bun as unknown as { spawn: typeof original }).spawn = original;
  };
}
