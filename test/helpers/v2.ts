import { mock } from "bun:test";
import path from "node:path";
import { createExecutePowerShellTool } from "../../src/tools/execute_powershell.js";
import { createExternalDirectoryAskHook } from "../../src/tools/permission_hook.js";
import {
  createExternalDirectoryApprovals,
  watchPermissionEvents,
} from "../../src/tools/approvals.js";
import { clearPowerShellVersionCache } from "../../src/tools/powershell_exe.js";
import { expandEncodedScript, POWERSHELL_PROLOGUE } from "../../src/tools/process.js";
import type { PowerShellSessionPool } from "../../src/tools/session_pool.js";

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
  /** Passed to the tool as `powershellPath`. */
  powershellPath?: string;
  /** Passed to the tool as `astValidation`. */
  astValidation?: boolean;
  /** Passed to the tool as the persistent-session pool. */
  pool?: PowerShellSessionPool;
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
  // Deterministic version probes per test even when Bun.spawn is mocked.
  clearPowerShellVersionCache();

  const fake = createFakePluginContext(options);

  const approvals = createExternalDirectoryApprovals(fake.ctx, {
    enabled: options.rememberExternalApprovals !== false,
  });
  const events = new AbortController();
  watchPermissionEvents(fake.ctx, approvals, events.signal);

  void fake.ctx.permission.hook("evaluate", createExternalDirectoryAskHook(approvals));

  const tool = createExecutePowerShellTool(fake.ctx, {
    approvals,
    pool: options.pool,
    powershellPath: options.powershellPath,
    astValidation: options.astValidation,
  });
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
  /** Version string reported by the pwsh version probe. Defaults to "7.4.6". */
  version?: string;
  /**
   * Verdict the in-process AST validator reports for the one-shot wrapper:
   * when `ok` is false the mock emits the `<mark>AST_BLOCKED__<json>` line on
   * stderr and exits 99 (mirroring the real wrapper). Ignored when the spawn
   * carries `EP_AST_VALIDATE=0`. Defaults to ok.
   */
  astResult?: { ok: boolean; violations?: unknown[] };
  /** Factory for fake persistent-session processes (host-script spawns). */
  sessionFactory?: (spawnArgs: any) => unknown;
  /** Captured inputs: stdin text of each one-shot wrapper spawn. */
  inputs?: string[];
}

/**
 * Decodes the -EncodedCommand payload of a pwsh argv array (UTF-16LE Base64)
 * and expands the compressed-bootstrap wrapper back to the full trusted script.
 */
export function decodeEncodedArg(argv: string[]): string | null {
  const idx = argv.indexOf("-EncodedCommand");
  if (idx < 0 || idx + 1 >= argv.length) return null;
  return expandEncodedScript(Buffer.from(argv[idx + 1], "base64").toString("utf16le"));
}

/** Result a fake session produces for one command. */
export interface FakeSessionCommandResult {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** When set, the fake host emits an AST blocked verdict (command not executed). */
  blocked?: unknown[];
  /** When true, the streams are closed mid-command to simulate a dead process. */
  die?: boolean;
  /** When true, no sentinels are emitted: the command hangs until abort/timeout. */
  hang?: boolean;
}

/**
 * A fake persistent pwsh session: its stdin sink parses framed command blocks
 * and answers with sentinel-framed output, mirroring SESSION_HOST_SCRIPT
 * (sentinels carry the per-command terminator: `OUT_END__:<term>:<code>`).
 */
export interface FakePersistentSession {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  stdin: { write: (data: Uint8Array) => Promise<void>; flush: () => Promise<void>; end: () => void };
  exited: Promise<number>;
  pid: number;
  /** All framed payloads written to stdin, decoded. */
  written: string[];
  /** The command bodies extracted from the framed payloads (prologue stripped). */
  commands: string[];
}

export function createFakePersistentSession(
  spawnArgs: { env?: Record<string, string> },
  onCommand?: (command: string) => FakeSessionCommandResult
): FakePersistentSession {
  const sentinel = spawnArgs.env?.EP_SENTINEL ?? "__EP_TESTSENTINEL";
  const encoder = new TextEncoder();
  let outCtrl!: ReadableStreamDefaultController<Uint8Array>;
  let errCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({ start(c) { outCtrl = c; } });
  const stderr = new ReadableStream<Uint8Array>({ start(c) { errCtrl = c; } });
  const written: string[] = [];
  const commands: string[] = [];

  const stdin = {
    write: async (data: Uint8Array) => {
      const text = new TextDecoder().decode(data);
      written.push(text);
      const lines = text.split("\n");
      const term = lines[0];
      const closeIdx = lines.lastIndexOf(term);
      let body = closeIdx > 0 ? lines.slice(1, closeIdx).join("\n") : "";
      if (body.startsWith(POWERSHELL_PROLOGUE + "\n")) {
        body = body.slice(POWERSHELL_PROLOGUE.length + 1);
      }
      commands.push(body);
      const r = onCommand?.(body) ?? {};
      queueMicrotask(() => {
        if (r.hang) { return; }
        if (r.die) {
          try { outCtrl.close(); } catch {}
          try { errCtrl.close(); } catch {}
          return;
        }
        if (r.blocked) {
          const json = JSON.stringify({ ok: false, violations: r.blocked });
          errCtrl.enqueue(encoder.encode(`${sentinel}${term}AST_BLOCKED__${json}\r\n`));
          outCtrl.enqueue(encoder.encode(`${sentinel}OUT_END__:${term}:99\r\n`));
          errCtrl.enqueue(encoder.encode(`${sentinel}ERR_END__:${term}:99\r\n`));
          return;
        }
        const code = r.exitCode ?? 0;
        if (r.stdout) outCtrl.enqueue(encoder.encode(r.stdout));
        outCtrl.enqueue(encoder.encode(`${sentinel}OUT_END__:${term}:${code}\r\n`));
        if (r.stderr) errCtrl.enqueue(encoder.encode(r.stderr));
        errCtrl.enqueue(encoder.encode(`${sentinel}ERR_END__:${term}:${code}\r\n`));
      });
    },
    flush: async () => {},
    end: () => {
      try { outCtrl.close(); } catch {}
      try { errCtrl.close(); } catch {}
    },
  };

  return { stdout, stderr, stdin, exited: Promise.resolve(0), pid: 424242, written, commands };
}

/**
 * Mocks `Bun.spawn` with smart handling of the plugin's pwsh spawns:
 * the version probe, the persistent-session host, and the one-shot wrapper
 * (which receives the user command on stdin and may emit an AST blocked
 * verdict when `astResult` says so).
 */
export function setupSpawnMock(options: SpawnMockOptions = {}) {
  const {
    stdout = "",
    stderr = "",
    exitCode = 0,
    pid = 12345,
    delayMs = 0,
    version = "7.4.6",
  } = options;

  return mock((spawnArgs: any) => {
    const encoder = new TextEncoder();
    const cmd: unknown = spawnArgs?.cmd;

    // Classify the spawn by markers in the -EncodedCommand wrapper payload.
    let kind: "probe" | "host" | "wrapper" = "wrapper";
    if (Array.isArray(cmd) && cmd.includes("-EncodedCommand")) {
      const decoded = decodeEncodedArg(cmd as string[]);
      if (decoded?.includes("PSVersionTable.PSVersion.ToString()")) kind = "probe";
      else if (decoded?.includes("HOST_EOF__")) kind = "host";
    }

    // delayMs models a slow user command and applies to wrapper spawns only.
    const delay = kind === "wrapper" ? delayMs : 0;
    const stream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          const emit = () => {
            controller.enqueue(encoder.encode(text));
            controller.close();
          };
          if (delay > 0) setTimeout(emit, delay);
          else emit();
        },
      });

    if (kind === "host") {
      const session = options.sessionFactory
        ? options.sessionFactory(spawnArgs)
        : createFakePersistentSession(spawnArgs);
      return session as unknown as ReturnType<typeof Bun.spawn>;
    }
    if (kind === "probe") {
      return {
        stdout: stream(version),
        stderr: stream(""),
        exited: Promise.resolve(0),
        pid,
      } as unknown as ReturnType<typeof Bun.spawn>;
    }

    // one-shot wrapper spawn: the user command arrived on stdin
    if (spawnArgs?.stdin instanceof Uint8Array) {
      options.inputs?.push(new TextDecoder().decode(spawnArgs.stdin));
    }
    const validate = spawnArgs?.env?.EP_AST_VALIDATE !== "0";
    const mark = spawnArgs?.env?.EP_AST_MARK ?? "__EP_TESTMARK_";
    if (validate && options.astResult && !options.astResult.ok) {
      const json = JSON.stringify(options.astResult);
      return {
        stdout: stream(stdout),
        stderr: stream(`${mark}AST_BLOCKED__${json}\r\n`),
        exited: Promise.resolve(99),
        pid,
      } as unknown as ReturnType<typeof Bun.spawn>;
    }
    return {
      stdout: stream(stdout),
      stderr: stream(stderr),
      exited:
        delay > 0
          ? new Promise((resolve) => setTimeout(() => resolve(exitCode), delay))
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
