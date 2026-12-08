import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from "bun:test";
import { terminateProcessTree } from "../src/tools/process.js";
import { createTestTool, mockBunSpawn, setupSpawnMock, TEST_DIR } from "./helpers/v2.js";

function createStreamFromString(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

describe("terminateProcessTree", () => {
  let originalBunSpawn: typeof Bun.spawn;
  let originalPlatform: PropertyDescriptor | undefined;
  let originalKill: typeof process.kill;
  let spawnMock: ReturnType<typeof mock>;

  beforeEach(() => {
    originalBunSpawn = Bun.spawn;
    originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    originalKill = process.kill;

    // Mock Bun.spawn
    spawnMock = mock(() => {
      return {
        exited: Promise.resolve(0),
        stdout: createStreamFromString(""),
        stderr: createStreamFromString(""),
      } as unknown as ReturnType<typeof Bun.spawn>;
    });
    (Bun as unknown as { spawn: typeof spawnMock }).spawn = spawnMock;
  });

  afterEach(() => {
    (Bun as unknown as { spawn: typeof originalBunSpawn }).spawn = originalBunSpawn;
    process.kill = originalKill;

    // Restore original platform
    if (originalPlatform) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
  });

  describe("Windows platform", () => {
    beforeEach(() => {
      Object.defineProperty(process, "platform", {
        value: "win32",
        configurable: true,
      });
    });

    it("calls taskkill with correct arguments", async () => {
      await terminateProcessTree(12345);

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const callArg = spawnMock.mock.calls[0][0] as {
        cmd: string[];
        stdout: string;
        stderr: string;
        stdin: string;
      };
      expect(callArg.cmd).toEqual([
        "taskkill",
        "/PID",
        "12345",
        "/T",
        "/F",
      ]);
      expect(callArg.stdin).toBe("ignore");
      expect(callArg.stdout).toBe("pipe");
      expect(callArg.stderr).toBe("pipe");
    });

    it("waits for taskkill to complete", async () => {
      let resolved = false;

      spawnMock.mockImplementation(() => {
        return {
          exited: new Promise((resolve) => {
            setTimeout(() => {
              resolved = true;
              resolve(0);
            }, 50);
          }),
          stdout: createStreamFromString(""),
          stderr: createStreamFromString(""),
        } as unknown as ReturnType<typeof Bun.spawn>;
      });

      await terminateProcessTree(12345);

      expect(resolved).toBe(true);
    });

    it("handles different PIDs", async () => {
      await terminateProcessTree(99999);

      const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
      expect(callArg.cmd[2]).toBe("99999");
    });

    it("ignores taskkill not-found errors", async () => {
      spawnMock.mockImplementation(() => {
        return {
          exited: Promise.resolve(128),
          stdout: createStreamFromString(""),
          stderr: createStreamFromString('ERROR: The process "12345" not found.\n'),
        } as unknown as ReturnType<typeof Bun.spawn>;
      });

      await expect(terminateProcessTree(12345)).resolves.toBeUndefined();
    });

    it("falls back to direct PID kill when taskkill fails unexpectedly", async () => {
      const killMock = mock((pid: number, signal?: string) => {
        void pid;
        void signal;
      });
      process.kill = killMock as unknown as typeof process.kill;

      spawnMock.mockImplementation(() => {
        return {
          exited: Promise.resolve(1),
          stdout: createStreamFromString(""),
          stderr: createStreamFromString("Access denied"),
        } as unknown as ReturnType<typeof Bun.spawn>;
      });

      await terminateProcessTree(12345);

      expect(killMock).toHaveBeenCalledTimes(1);
      expect((killMock.mock.calls[0] as any[])[0]).toBe(12345);
    });
  });

  describe("Unix platform", () => {
    beforeEach(() => {
      Object.defineProperty(process, "platform", {
        value: "linux",
        configurable: true,
      });
    });

    it("calls process.kill with negative PID (group) then direct PID, both SIGKILL", async () => {
      const killCalls: Array<{ pid: number; signal: string }> = [];
      const killMock = mock((pid: number, signal: string) => {
        killCalls.push({ pid, signal });
      });
      process.kill = killMock as unknown as typeof process.kill;

      await terminateProcessTree(12345);

      // group kill first (works when the child leads its own process group),
      // then the direct PID as a fallback (child shares our group otherwise)
      expect(killMock).toHaveBeenCalledTimes(2);
      expect(killCalls[0].pid).toBe(-12345);
      expect(killCalls[0].signal).toBe("SIGKILL");
      expect(killCalls[1].pid).toBe(12345);
      expect(killCalls[1].signal).toBe("SIGKILL");
    });

    it("handles different PIDs on Unix", async () => {
      const killCalls: Array<{ pid: number; signal: string }> = [];
      const killMock = mock((pid: number, signal: string) => {
        killCalls.push({ pid, signal });
      });
      process.kill = killMock as unknown as typeof process.kill;

      await terminateProcessTree(99999);

      expect(killCalls[0].pid).toBe(-99999);
      expect(killCalls[1].pid).toBe(99999);
    });

    it("ignores errors when process is already dead", async () => {
      const killMock = mock(() => {
        throw new Error("ESRCH");
      });
      process.kill = killMock as unknown as typeof process.kill;

      // Should not throw
      await expect(terminateProcessTree(12345)).resolves.toBeUndefined();
    });

    it("works on darwin platform", async () => {
      Object.defineProperty(process, "platform", {
        value: "darwin",
        configurable: true,
      });

      const killCalls: Array<{ pid: number; signal: string }> = [];
      const killMock = mock((pid: number, signal: string) => {
        killCalls.push({ pid, signal });
      });
      process.kill = killMock as unknown as typeof process.kill;

      await terminateProcessTree(12345);

      expect(killMock).toHaveBeenCalledTimes(2);
      expect(killCalls[0].pid).toBe(-12345);
    });
  });

  describe("platform detection", () => {
    it("uses Windows path when platform is win32", async () => {
      Object.defineProperty(process, "platform", {
        value: "win32",
        configurable: true,
      });

      await terminateProcessTree(12345);

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
      expect(callArg.cmd[0]).toBe("taskkill");
    });

    it("uses Unix path when platform is linux", async () => {
      Object.defineProperty(process, "platform", {
        value: "linux",
        configurable: true,
      });

      const killMock = mock(() => {});
      process.kill = killMock as unknown as typeof process.kill;

      await terminateProcessTree(12345);

      expect(killMock).toHaveBeenCalledTimes(2);
      expect(spawnMock).toHaveBeenCalledTimes(0);
    });

    it("uses Unix path when platform is darwin", async () => {
      Object.defineProperty(process, "platform", {
        value: "darwin",
        configurable: true,
      });

      const killMock = mock(() => {});
      process.kill = killMock as unknown as typeof process.kill;

      await terminateProcessTree(12345);

      expect(killMock).toHaveBeenCalledTimes(2);
      expect(spawnMock).toHaveBeenCalledTimes(0);
    });

    it("uses Unix path for other platforms", async () => {
      Object.defineProperty(process, "platform", {
        value: "freebsd",
        configurable: true,
      });

      const killMock = mock(() => {});
      process.kill = killMock as unknown as typeof process.kill;

      await terminateProcessTree(12345);

      expect(killMock).toHaveBeenCalledTimes(2);
      expect(spawnMock).toHaveBeenCalledTimes(0);
    });
  });
});

describe("execute_powershell termination integration", () => {
  let restoreSpawn: (() => void) | undefined;
  let terminateSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    terminateSpy = spyOn(await import("../src/tools/process.js"), "terminateProcessTree");
  });

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
    terminateSpy.mockRestore();
  });

  it("calls terminateProcessTree on timeout", async () => {
    // Mock spawn to return a process that takes longer than the timeout
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({ stdout: "This will timeout", delayMs: 500, pid: 12345 })
    );

    const { tool, context } = createTestTool({ directory: TEST_DIR });

    await tool.execute(
      {
        command: "Start-Sleep -Seconds 10",
        description: "Long running command",
        timeout_ms: 50,
      },
      context
    );

    // Wait a bit for the finally block to execute
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(terminateSpy).toHaveBeenCalledTimes(1);
    expect(terminateSpy.mock.calls[0][0]).toBe(12345);
  });

  it("calls terminateProcessTree on abort", async () => {
    const abortController = new AbortController();
    abortController.abort();

    restoreSpawn = mockBunSpawn({ stdout: "output", pid: 99999 });

    const { tool, context } = createTestTool({
      directory: TEST_DIR,
      signal: abortController.signal,
    });

    await tool.execute(
      { command: "Write-Host 'test'", description: "Test command" },
      context
    );

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(terminateSpy).toHaveBeenCalledTimes(1);
    expect(terminateSpy.mock.calls[0][0]).toBe(99999);
  });

  it("does not call terminateProcessTree on normal exit", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "Normal output", pid: 55555 });

    const { tool, context } = createTestTool({ directory: TEST_DIR });

    await tool.execute(
      { command: "Write-Host 'Hello'", description: "Simple command" },
      context
    );

    expect(terminateSpy).toHaveBeenCalledTimes(0);
  });

  it("disposes the termination signal once execution settles", async () => {
    const processModule = await import("../src/tools/process.js");
    const original = processModule.createTerminationSignal;
    let disposeCalls = 0;

    const createSpy = spyOn(processModule, "createTerminationSignal").mockImplementation(
      (contextAbort: AbortSignal | undefined, timeoutMs: number) => {
        const signal = original(contextAbort, timeoutMs);
        return {
          ...signal,
          dispose: () => {
            // Only count the tool call's own coordinator (timeout_ms: 50);
            // the AST pre-check creates and disposes its own separately.
            if (timeoutMs === 50) disposeCalls++;
            signal.dispose();
          },
        };
      }
    );

    try {
      restoreSpawn = mockBunSpawn({ stdout: "ok" });
      const { tool, context } = createTestTool({ directory: TEST_DIR });

      await tool.execute(
        {
          command: "Write-Host 'Hello'",
          description: "Simple command",
          timeout_ms: 50,
        },
        context
      );

      // Without dispose, a normal exit leaves a pending timer for timeout_ms.
      expect(disposeCalls).toBe(1);
    } finally {
      createSpy.mockRestore();
    }
  });

  it("calls terminateProcessTree with the correct PID on timeout", async () => {
    restoreSpawn = mockBunSpawn(
      setupSpawnMock({ stdout: "partial output", delayMs: 500, pid: 77777 })
    );

    const { tool, context } = createTestTool({ directory: TEST_DIR });

    await tool.execute(
      {
        command: "Start-Sleep -Seconds 10",
        description: "Long running command",
        timeout_ms: 50,
      },
      context
    );

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(terminateSpy).toHaveBeenCalledTimes(1);
    expect(terminateSpy.mock.calls[0][0]).toBe(77777);
  });
});
