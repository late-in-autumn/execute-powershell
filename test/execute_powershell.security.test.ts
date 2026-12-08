import { describe, it, expect, afterEach } from "bun:test";

import { parseMetadataFooter } from "../src/tools/metadata.js";
import { expandEncodedScript } from "../src/tools/process.js";
import { createPowerShellSessionPool } from "../src/tools/session_pool.js";
import {
  createFakePersistentSession,
  createTestTool,
  mockBunSpawn,
  setupSpawnMock,
  TEST_DIR,
} from "./helpers/v2.js";

/** Classifies a mocked spawn by markers in its (possibly compressed) wrapper payload. */
function classify(args: any): string {
  const cmd: string[] = args?.cmd ?? [];
  if (!cmd.includes("-EncodedCommand")) return "other";
  const decoded = expandEncodedScript(
    Buffer.from(cmd[cmd.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le")
  );
  if (decoded.includes("PSVersionTable.PSVersion.ToString()")) return "probe";
  if (decoded.includes("HOST_EOF__")) return "host";
  if (decoded.includes("Invoke-EpAstValidation")) return "wrapper";
  return "other";
}

describe("execute_powershell security wiring", () => {
  let restoreSpawn: (() => void) | undefined;

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
  });

  it("blocks a command via the in-process AST check; the only spawns are the cached probe and the single command process", async () => {
    const kinds: string[] = [];
    const inputs: string[] = [];
    const base = setupSpawnMock({
      inputs,
      astResult: {
        ok: false,
        violations: [
          {
            kind: "readonly-variable",
            message: "assignment to read-only automatic variable $home",
            line: 1,
            column: 1,
          },
        ],
      },
    });
    restoreSpawn = mockBunSpawn((args: any) => {
      kinds.push(classify(args));
      return base(args);
    });

    const { tool, context } = createTestTool({ directory: TEST_DIR });
    const result = await tool.execute(
      { command: "$home = 'C:\\evil'", description: "tamper", timeout_ms: 5000 },
      context
    );

    // zero-extra-spawn: one cached version probe + one wrapper process
    expect(kinds).toEqual(["probe", "wrapper"]);
    // the command went to the wrapper on stdin, not argv
    expect(inputs).toEqual(["$home = 'C:\\evil'"]);

    expect(result.content).toContain("blocked by the AST pre-check");
    expect(result.content).toContain("readonly-variable");
    expect(result.content).toContain("$home");
    expect(result.content).not.toContain("AST_BLOCKED__");

    const metadata = parseMetadataFooter(result.content);
    expect(metadata).not.toBeNull();
    expect(metadata?.exitCode).toBe(-1);
    expect(metadata?.mode).toBe("oneshot");
    expect(metadata?.version).toBe("7.4.6");
    expect(metadata?.shell).toBe("pwsh");
  });

  it("runs a clean command in a single wrapper spawn after the probe", async () => {
    const kinds: string[] = [];
    const inputs: string[] = [];
    const base = setupSpawnMock({ stdout: "Executed\r\n", inputs });
    restoreSpawn = mockBunSpawn((args: any) => {
      kinds.push(classify(args));
      return base(args);
    });

    const { tool, context } = createTestTool({ directory: TEST_DIR });
    const result = await tool.execute(
      { command: "Write-Output 'ok'", description: "clean", timeout_ms: 5000 },
      context
    );

    expect(kinds).toEqual(["probe", "wrapper"]);
    expect(inputs).toEqual(["Write-Output 'ok'"]);
    expect(result.content).toContain("Executed");
    const metadata = parseMetadataFooter(result.content);
    expect(metadata?.exitCode).toBe(0);
    expect(metadata?.version).toBe("7.4.6");
    expect(metadata?.mode).toBe("oneshot");
  });

  it("passes the AST context env to the wrapper spawn", async () => {
    let wrapperEnv: Record<string, string> | undefined;
    const base = setupSpawnMock({ stdout: "ok\r\n" });
    restoreSpawn = mockBunSpawn((args: any) => {
      if (classify(args) === "wrapper") wrapperEnv = args.env;
      return base(args);
    });

    const { tool, context } = createTestTool({ directory: TEST_DIR });
    await tool.execute(
      { command: "Write-Output 'ok'", description: "clean", timeout_ms: 5000 },
      context
    );

    expect(wrapperEnv?.EP_AST_VALIDATE).toBe("1");
    expect(wrapperEnv?.EP_AST_WORKDIR).toBe(TEST_DIR);
    expect(JSON.parse(wrapperEnv?.EP_AST_ROOTS ?? "[]")).toEqual([TEST_DIR]);
    expect(wrapperEnv?.EP_AST_MARK).toMatch(/^__EP_[0-9a-f]{32}_$/);
  });

  it("sets EP_AST_VALIDATE=0 when astValidation is false and the mock then ignores astResult", async () => {
    let wrapperEnv: Record<string, string> | undefined;
    const base = setupSpawnMock({
      stdout: "Executed\r\n",
      // would block if validation were enabled
      astResult: { ok: false, violations: [{ kind: "parse-error", message: "x" }] },
    });
    restoreSpawn = mockBunSpawn((args: any) => {
      if (classify(args) === "wrapper") wrapperEnv = args.env;
      return base(args);
    });

    const { tool, context } = createTestTool({ directory: TEST_DIR, astValidation: false });
    const result = await tool.execute(
      { command: "Write-Output 'ok'", description: "clean", timeout_ms: 5000 },
      context
    );

    expect(wrapperEnv?.EP_AST_VALIDATE).toBe("0");
    expect(result.content).toContain("Executed");
    expect(result.content).not.toContain("blocked");
  });

  it("fails with a clear message when pwsh is older than 7.4", async () => {
    restoreSpawn = mockBunSpawn({ version: "7.3.10" });

    const { tool, context } = createTestTool({ directory: TEST_DIR });
    const result = await tool.execute(
      { command: "Get-Date", description: "date", timeout_ms: 5000 },
      context
    );

    expect(result.content).toContain("requires PowerShell 7.4 or newer");
    expect(result.content).toContain("7.3.10");
    const metadata = parseMetadataFooter(result.content);
    expect(metadata?.exitCode).toBe(-1);
  });

  it("runs in a persistent session when a pool is provided, reusing it across calls", async () => {
    const sessions: any[] = [];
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

    const pool = createPowerShellSessionPool({ getExePath: () => "/fake/pwsh" });
    try {
      const { tool, context } = createTestTool({ directory: TEST_DIR, pool });

      const first = await tool.execute(
        { command: "$x = 41", description: "set", timeout_ms: 5000 },
        context
      );
      const second = await tool.execute(
        { command: "Write-Output ($x + 1)", description: "use", timeout_ms: 5000 },
        context
      );

      expect(sessions).toHaveLength(1); // one persistent process for both calls
      expect(sessions[0].commands).toEqual(["$x = 41", "Write-Output ($x + 1)"]);

      const meta1 = parseMetadataFooter(first.content);
      const meta2 = parseMetadataFooter(second.content);
      expect(meta1?.mode).toBe("persistent");
      expect(meta2?.mode).toBe("persistent");
      expect(meta1?.exitCode).toBe(0);
      expect(second.content).toContain("ran: Write-Output ($x + 1)");
    } finally {
      await pool.dispose();
    }
  });

  it("blocks via the in-process AST check in persistent mode too (host never executes the command)", async () => {
    const kinds: string[] = [];
    const base = setupSpawnMock({
      sessionFactory: (args: any) => {
        return createFakePersistentSession(args, (cmd) => ({
          blocked: [{ kind: "destructive-suppressed", message: `Remove-Item + SilentlyContinue in: ${cmd}` }],
        }));
      },
    });
    restoreSpawn = mockBunSpawn((args: any) => {
      kinds.push(classify(args));
      return base(args);
    });

    const pool = createPowerShellSessionPool({ getExePath: () => "/fake/pwsh" });
    try {
      const { tool, context } = createTestTool({ directory: TEST_DIR, pool });
      const result = await tool.execute(
        { command: "ri ./x -ErrorAction SilentlyContinue", description: "bad", timeout_ms: 5000 },
        context
      );

      expect(kinds).toEqual(["probe", "host"]); // one host, no extra validator spawn
      expect(result.content).toContain("blocked by the AST pre-check");
      expect(result.content).toContain("destructive-suppressed");
      expect(result.content).not.toContain("AST_BLOCKED__");
      const metadata = parseMetadataFooter(result.content);
      expect(metadata?.mode).toBe("persistent");
      expect(metadata?.exitCode).toBe(-1);
    } finally {
      await pool.dispose();
    }
  });
});
