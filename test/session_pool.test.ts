import { describe, it, expect, afterEach, spyOn } from "bun:test";

import {
  createPowerShellSessionPool,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_SESSIONS,
  OUTPUT_CAP_BYTES,
  SESSION_HOST_SCRIPT,
  SESSION_SENTINEL_ENV,
} from "../src/tools/session_pool.js";
import { createTerminationSignal } from "../src/tools/process.js";
import * as processModule from "../src/tools/process.js";
import {
  createFakePersistentSession,
  createStreamFromString,
  mockBunSpawn,
  setupSpawnMock,
  TEST_DIR,
  type FakePersistentSession,
} from "./helpers/v2.js";

function makePool(options: Partial<Parameters<typeof createPowerShellSessionPool>[0]> = {}) {
  return createPowerShellSessionPool({
    getExePath: () => "/fake/pwsh",
    ...options,
  });
}

function termination(timeoutMs = 0, aborted = false) {
  const controller = new AbortController();
  if (aborted) controller.abort();
  return createTerminationSignal(controller.signal, timeoutMs);
}

const AST_OPTS = { allowedRoots: [TEST_DIR], validate: true } as const;

/** Returns the body of the balanced `{...}` block that follows `marker`. */
function bracedBlock(text: string, marker: string): string {
  const start = text.indexOf(marker);
  if (start < 0) throw new Error("marker not found: " + marker);
  const open = text.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  throw new Error("unbalanced braces after: " + marker);
}

describe("PowerShellSessionPool", () => {
  let restoreSpawn: (() => void) | undefined;
  let terminateSpy: ReturnType<typeof spyOn> | undefined;
  const pools: Array<{ dispose: () => Promise<void> }> = [];

  afterEach(async () => {
    restoreSpawn?.();
    restoreSpawn = undefined;
    terminateSpy?.mockRestore();
    terminateSpy = undefined;
    while (pools.length) await pools.pop()!.dispose();
  });

  function track(pool: ReturnType<typeof makePool>) {
    pools.push(pool);
    return pool;
  }

  it("runs a command in a persistent session and returns framed output + exit code", async () => {
    const sessions: FakePersistentSession[] = [];
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) => {
          const s = createFakePersistentSession(args, () => ({
            stdout: "hello world\r\n",
            exitCode: 0,
          }));
          sessions.push(s);
          return s;
        },
      })
    );

    const pool = track(makePool());
    const result = await pool.run("k1", "Write-Host 'hello world'", {
      cwd: TEST_DIR,
      termination: termination(), ast: AST_OPTS,
    });

    expect(result.output).toContain("hello world");
    expect(result.output).not.toContain("OUT_END__");
    expect(result.exitCode).toBe(0);
    expect(result.endedBy).toBe("exit");
    expect(result.sessionDied).toBe(false);
    expect(pool.size).toBe(1);
    expect(sessions).toHaveLength(1);
    // the prologue is stripped from what the session received
    expect(sessions[0].commands).toEqual(["Write-Host 'hello world'"]);
    // the framed payload written to stdin carries the command terminator
    expect(sessions[0].written[0]).toMatch(/^__EP_CMD_[0-9a-f]{32}__\n/);
    expect(sessions[0].written[0]).toContain("Write-Host 'hello world'");
  });

  it("reuses the same session for the same key (state persists)", async () => {
    const sessions: FakePersistentSession[] = [];
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) => {
          const s = createFakePersistentSession(args, (cmd) => ({
            stdout: `ran: ${cmd}\r\n`,
            exitCode: 0,
          }));
          sessions.push(s);
          return s;
        },
      })
    );

    const pool = track(makePool());
    await pool.run("k", "$x = 1", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    const second = await pool.run("k", "Write-Host $x", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].commands).toEqual(["$x = 1", "Write-Host $x"]);
    expect(second.output).toContain("ran: Write-Host $x");
    expect(pool.size).toBe(1);
  });

  it("captures $LASTEXITCODE from the sentinel", async () => {
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) =>
          createFakePersistentSession(args, () => ({ stderr: "boom\r\n", exitCode: 3 })),
      })
    );

    const pool = track(makePool());
    const result = await pool.run("k", "cmd /c exit 3", {
      cwd: TEST_DIR,
      termination: termination(), ast: AST_OPTS,
    });

    expect(result.exitCode).toBe(3);
    expect(result.output).toContain("boom");
    expect(result.sessionDied).toBe(false);
  });

  it("uses separate sessions for different keys", async () => {
    const sessions: FakePersistentSession[] = [];
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) => {
          const s = createFakePersistentSession(args, () => ({ stdout: "ok\r\n" }));
          sessions.push(s);
          return s;
        },
      })
    );

    const pool = track(makePool());
    await pool.run("a", "Get-Date", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    await pool.run("b", "Get-Date", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });

    expect(sessions).toHaveLength(2);
    expect(pool.size).toBe(2);
  });

  it("terminates and evicts the session on timeout", async () => {
    terminateSpy = spyOn(processModule, "terminateProcessTree");
    // session that never answers (no sentinels)
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: () => ({
          stdout: new ReadableStream<Uint8Array>(),
          stderr: new ReadableStream<Uint8Array>(),
          stdin: { write: async () => {}, flush: async () => {}, end: () => {} },
          exited: new Promise(() => {}),
          pid: 777,
        }),
      })
    );

    const pool = track(makePool());
    const result = await pool.run("k", "Start-Sleep 100", {
      cwd: TEST_DIR,
      termination: termination(30), ast: AST_OPTS,
    });

    expect(result.endedBy).toBe("timeout");
    expect(result.sessionDied).toBe(true);
    expect(pool.size).toBe(0);
    expect(terminateSpy).toHaveBeenCalledWith(777);
  });

  it("terminates and evicts the session on abort", async () => {
    terminateSpy = spyOn(processModule, "terminateProcessTree");
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: () => ({
          stdout: new ReadableStream<Uint8Array>(),
          stderr: new ReadableStream<Uint8Array>(),
          stdin: { write: async () => {}, flush: async () => {}, end: () => {} },
          exited: new Promise(() => {}),
          pid: 888,
        }),
      })
    );

    const pool = track(makePool());
    const result = await pool.run("k", "Start-Sleep 100", {
      cwd: TEST_DIR,
      termination: termination(0, true), ast: AST_OPTS,
    });

    expect(result.endedBy).toBe("abort");
    expect(result.sessionDied).toBe(true);
    expect(pool.size).toBe(0);
    expect(terminateSpy).toHaveBeenCalledWith(888);
  });

  it("reports a dead session when stdin write fails (EPIPE)", async () => {
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: () => ({
          stdout: createStreamFromString(""),
          stderr: createStreamFromString(""),
          stdin: {
            write: async () => {
              const err = new Error("EPIPE") as Error & { code: string };
              err.code = "EPIPE";
              throw err;
            },
            flush: async () => {},
            end: () => {},
          },
          exited: Promise.resolve(143),
          pid: 999,
        }),
      })
    );

    const pool = track(makePool());
    const result = await pool.run("k", "Get-Date", {
      cwd: TEST_DIR,
      termination: termination(), ast: AST_OPTS,
    });

    expect(result.sessionDied).toBe(true);
    expect(result.exitCode).toBe(-1);
    expect(pool.size).toBe(0);
  });

  it("detects a session that dies mid-command (EOF before sentinels)", async () => {
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: () => ({
          stdout: createStreamFromString("partial output\r\n"),
          stderr: createStreamFromString(""),
          stdin: { write: async () => {}, flush: async () => {}, end: () => {} },
          exited: Promise.resolve(1),
          pid: 555,
        }),
      })
    );

    const pool = track(makePool());
    const result = await pool.run("k", "exit 1", {
      cwd: TEST_DIR,
      termination: termination(), ast: AST_OPTS,
    });

    expect(result.sessionDied).toBe(true);
    expect(result.output).toContain("partial output");
    expect(result.exitCode).toBe(1); // from proc.exitCode fallback
  });

  it("reaps idle sessions after idleTimeoutMs", async () => {
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) => createFakePersistentSession(args, () => ({ stdout: "ok\r\n" })),
      })
    );

    const pool = track(makePool({ idleTimeoutMs: 30 }));
    await pool.run("k", "Get-Date", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    expect(pool.size).toBe(1);

    await new Promise((r) => setTimeout(r, 80));
    expect(pool.size).toBe(0);
  });

  it("evicts the least-recently-used session when maxSessions is exceeded", async () => {
    const sessions: FakePersistentSession[] = [];
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) => {
          const s = createFakePersistentSession(args, () => ({ stdout: "ok\r\n" }));
          sessions.push(s);
          return s;
        },
      })
    );

    const pool = track(makePool({ maxSessions: 1, idleTimeoutMs: 0 }));
    await pool.run("first", "Get-Date", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    await new Promise((r) => setTimeout(r, 10));
    await pool.run("second", "Get-Date", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });

    expect(sessions).toHaveLength(2);
    expect(pool.size).toBe(1);
  });

  it("never evicts a session with an in-flight command (may exceed maxSessions temporarily)", async () => {
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) =>
          createFakePersistentSession(args, (cmd) =>
            cmd === "long" ? { hang: true } : { stdout: "ok\r\n" }
          ),
      })
    );

    const pool = track(makePool({ maxSessions: 1, idleTimeoutMs: 0 }));
    const controller = new AbortController();
    const longRun = pool.run("a", "long", {
      cwd: TEST_DIR,
      termination: createTerminationSignal(controller.signal, 0),
      ast: AST_OPTS,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(pool.size).toBe(1);

    const short = await pool.run("b", "short", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    expect(short.output).toContain("ok");
    expect(pool.size).toBe(2); // the busy session was NOT evicted for the new key

    controller.abort();
    const longResult = await longRun;
    expect(longResult.sessionDied).toBe(true);
    expect(pool.size).toBe(1);
  });

  it("evicts a session that died mid-command and respawns on the next run", async () => {
    const sessions: FakePersistentSession[] = [];
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) => {
          const first = sessions.length === 0;
          const s = createFakePersistentSession(args, () =>
            first ? { die: true } : { stdout: "ok again\r\n" }
          );
          sessions.push(s);
          return s;
        },
      })
    );

    const pool = track(makePool({ idleTimeoutMs: 0 }));
    const r1 = await pool.run("k", "exit 1", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    expect(r1.sessionDied).toBe(true);
    expect(pool.size).toBe(0); // dead session was evicted, not left in the map

    const r2 = await pool.run("k", "Get-Date", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    expect(r2.sessionDied).toBe(false);
    expect(r2.output).toContain("ok again");
    expect(sessions).toHaveLength(2);
  });

  it("caps stored session output at OUTPUT_CAP_BYTES", async () => {
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) =>
          createFakePersistentSession(args, () => ({
            stdout: "x".repeat(OUTPUT_CAP_BYTES + 1024) + "\r\n",
          })),
      })
    );

    const pool = track(makePool({ idleTimeoutMs: 0 }));
    const result = await pool.run("k", "big output", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    expect(result.outputCapped).toBe(true);
    expect(result.output).toContain("in-memory cap");
    expect(result.output.length).toBeLessThan(OUTPUT_CAP_BYTES + 4096);
  });

  it("host script captures config once into Constant variables and frames sentinels with the per-command term", () => {
    expect(SESSION_HOST_SCRIPT).toContain("New-Variable -Name __epSent");
    expect(SESSION_HOST_SCRIPT).toContain("-Option Constant");
    expect(SESSION_HOST_SCRIPT).toContain("Remove-Item Env:");
    expect(SESSION_HOST_SCRIPT).toContain("OUT_END__:' + $term + ':'");
    expect(SESSION_HOST_SCRIPT).toContain("AST_BLOCKED__' + $__epJson");
    expect(SESSION_HOST_SCRIPT).toContain("& $__epValidator $text $curNow");
  });

  it("host script keeps the blocked verdict + continue inside the failure branch, which contains no execution path", () => {
    const failure = bracedBlock(
      SESSION_HOST_SCRIPT,
      "if ($failed -or $violations.Count -gt 0)"
    );
    expect(failure).toContain("AST_BLOCKED__' + $__epJson");
    expect(failure).toContain("continue");
    // the failure branch must never reach a dot-source of user code
    expect(failure).not.toContain("$cmdSb");
    expect(failure).not.toContain("[scriptblock]::Create");
    // execution happens only after the branch, via the validated AST
    // scriptblock, with Create confined to the else fallback
    const exec =
      "$__epTarget = if ($null -ne $cmdSb) { $cmdSb } else { [scriptblock]::Create($text) }";
    const invoke = ". $__epTarget";
    expect(SESSION_HOST_SCRIPT).toContain(exec);
    expect(SESSION_HOST_SCRIPT).toContain(invoke);
    expect(
      SESSION_HOST_SCRIPT.indexOf("if ($failed -or $violations.Count -gt 0)")
    ).toBeLessThan(SESSION_HOST_SCRIPT.indexOf(exec));
    expect(SESSION_HOST_SCRIPT.indexOf(exec)).toBeLessThan(SESSION_HOST_SCRIPT.indexOf(invoke));
    expect(exec.indexOf("[scriptblock]::Create($text)")).toBeGreaterThan(exec.indexOf("else"));
  });

  it("dispose() terminates all sessions", async () => {
    terminateSpy = spyOn(processModule, "terminateProcessTree");
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) => createFakePersistentSession(args, () => ({ stdout: "ok\r\n" })),
      })
    );

    const pool = track(makePool({ idleTimeoutMs: 0 }));
    await pool.run("a", "Get-Date", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    await pool.run("b", "Get-Date", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    expect(pool.size).toBe(2);

    await pool.dispose();
    expect(pool.size).toBe(0);
    expect(terminateSpy).toHaveBeenCalledTimes(2);
  });

  it("serializes concurrent runs on the same session", async () => {
    const order: string[] = [];
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) =>
          createFakePersistentSession(args, (cmd) => {
            order.push(cmd);
            return { stdout: `done ${cmd}\r\n` };
          }),
      })
    );

    const pool = track(makePool());
    const [r1, r2] = await Promise.all([
      pool.run("k", "first", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS }),
      pool.run("k", "second", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS }),
    ]);

    expect(order).toEqual(["first", "second"]);
    expect(r1.output).toContain("done first");
    expect(r2.output).toContain("done second");
  });

  it("exposes defaults for max sessions and idle timeout", () => {
    expect(DEFAULT_MAX_SESSIONS).toBeGreaterThan(0);
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("surfaces an in-process AST blocked verdict without executing the command", async () => {
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) => {
          return createFakePersistentSession(args, () => ({
            blocked: [{ kind: "readonly-variable", message: "assignment to $home", line: 1, column: 1 }],
          }));
        },
      })
    );

    const pool = track(makePool());
    const result = await pool.run("k", "$home = 'C:\\evil'", {
      cwd: TEST_DIR,
      termination: termination(),
      ast: AST_OPTS,
    });

    expect(result.blocked).toHaveLength(1);
    expect(result.blocked![0].kind).toBe("readonly-variable");
    expect(result.exitCode).toBe(99);
    expect(result.output).not.toContain("AST_BLOCKED__");
    expect(result.sessionDied).toBe(false);
    expect(pool.size).toBe(1); // session survives a blocked command
  });

  it("passes the random sentinel prefix to the host via env", async () => {
    let seenEnv: Record<string, string> | undefined;
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) => {
          seenEnv = args.env;
          return createFakePersistentSession(args, () => ({ stdout: "ok\r\n" }));
        },
      })
    );

    const pool = track(makePool());
    await pool.run("k", "Get-Date", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });

    expect(seenEnv?.[SESSION_SENTINEL_ENV]).toMatch(/^__EP_[0-9a-f]{32}$/);
    // the host also receives the AST pre-check context
    expect(seenEnv?.EP_AST_VALIDATE).toBe("1");
    expect(seenEnv?.EP_AST_WORKDIR).toBe(TEST_DIR);
    expect(JSON.parse(seenEnv?.EP_AST_ROOTS ?? "[]")).toEqual([TEST_DIR]);
  });

  it("respawns the session when the AST context changes", async () => {
    const sessions: any[] = [];
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({
        sessionFactory: (args: any) => {
          const s = createFakePersistentSession(args, () => ({ stdout: "ok\r\n" }));
          sessions.push(s);
          return s;
        },
      })
    );

    const pool = track(makePool({ idleTimeoutMs: 0 }));
    await pool.run("k", "Get-Date", { cwd: TEST_DIR, termination: termination(), ast: AST_OPTS });
    await pool.run("k", "Get-Date", {
      cwd: TEST_DIR,
      termination: termination(),
      ast: { allowedRoots: [TEST_DIR], validate: false },
    });

    expect(sessions).toHaveLength(2);
    expect(pool.size).toBe(1);
  });
});
