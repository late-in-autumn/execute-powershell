import { describe, it, expect, mock, beforeEach, afterEach } from "bun:test";

import { spawnPowerShell, SpawnPowerShellOptions, buildPowerShellCommand } from "../src/tools/process.js";
import { decodeEncodedArg } from "./helpers/v2.js";

const WRAPPER = "# fixed trusted wrapper\nWrite-Host 'wrapper'";

describe("spawnPowerShell", () => {
  let originalBunSpawn: typeof Bun.spawn;
  let spawnMock: ReturnType<typeof mock>;

  beforeEach(() => {
    originalBunSpawn = Bun.spawn;
    spawnMock = mock(() => {
      return {
        stdout: new ReadableStream<Uint8Array>(),
        stderr: new ReadableStream<Uint8Array>(),
        stdin: { write: () => {} },
        exited: Promise.resolve(0),
        pid: 12345,
      } as unknown as ReturnType<typeof Bun.spawn>;
    });
    (Bun as unknown as { spawn: typeof spawnMock }).spawn = spawnMock;
  });

  afterEach(() => {
    (Bun as unknown as { spawn: typeof originalBunSpawn }).spawn = originalBunSpawn;
  });

  const baseOptions = (): SpawnPowerShellOptions => ({
    exePath: "/usr/bin/pwsh",
    wrapper: WRAPPER,
    input: "Write-Host 'Hello'",
    cwd: "/tmp",
  });

  describe("spawn option payloads", () => {
    it("calls Bun.spawn with cmd from buildPowerShellCommand(exePath, wrapper)", () => {
      spawnPowerShell(baseOptions());

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
      expect(callArg.cmd).toEqual(buildPowerShellCommand("/usr/bin/pwsh", WRAPPER));
    });

    it("includes all expected PowerShell flags in cmd", () => {
      spawnPowerShell({ ...baseOptions(), exePath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" });

      const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
      expect(callArg.cmd.slice(0, 8)).toEqual([
        "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-OutputFormat",
        "Text",
        "-EncodedCommand",
      ]);
      expect(callArg.cmd).toHaveLength(9);
    });

    it("argv payload decodes to exactly the trusted wrapper", () => {
      spawnPowerShell(baseOptions());

      const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
      expect(decodeEncodedArg(callArg.cmd)).toBe(WRAPPER);
    });

    it("sends the user command on stdin as UTF-8, never in argv", () => {
      spawnPowerShell(baseOptions());

      const callArg = spawnMock.mock.calls[0][0] as { stdin: Uint8Array; cmd: string[] };
      expect(callArg.stdin).toBeInstanceOf(Uint8Array);
      expect(new TextDecoder().decode(callArg.stdin)).toBe("Write-Host 'Hello'");
      expect(callArg.cmd.some((arg) => arg.includes("Write-Host"))).toBe(false);
      expect(decodeEncodedArg(callArg.cmd)).not.toContain("Write-Host 'Hello'");
    });

    it("uses the provided cwd", () => {
      spawnPowerShell({ ...baseOptions(), cwd: "/custom/working/dir" });

      const callArg = spawnMock.mock.calls[0][0] as { cwd: string };
      expect(callArg.cwd).toBe("/custom/working/dir");
    });

    it("sets stdout to pipe", () => {
      spawnPowerShell(baseOptions());
      expect((spawnMock.mock.calls[0][0] as { stdout: string }).stdout).toBe("pipe");
    });

    it("sets stderr to pipe", () => {
      spawnPowerShell(baseOptions());
      expect((spawnMock.mock.calls[0][0] as { stderr: string }).stderr).toBe("pipe");
    });

    it("sets windowsHide to true", () => {
      spawnPowerShell(baseOptions());
      expect((spawnMock.mock.calls[0][0] as { windowsHide: boolean }).windowsHide).toBe(true);
    });

    it("passes AbortSignal when provided", () => {
      const controller = new AbortController();
      spawnPowerShell({ ...baseOptions(), signal: controller.signal });
      expect((spawnMock.mock.calls[0][0] as { signal: AbortSignal }).signal).toBe(controller.signal);
    });

    it("merges extra env over process.env", () => {
      spawnPowerShell({ ...baseOptions(), env: { EP_AST_MARK: "__EP_x_" } });

      const callArg = spawnMock.mock.calls[0][0] as { env: Record<string, string> };
      expect(callArg.env.EP_AST_MARK).toBe("__EP_x_");
      expect(callArg.env.PATH ?? callArg.env.Path).toBeTruthy();
    });
  });

  describe("security invariants", () => {
    it("does NOT include user script text in argv", () => {
      const malicious = "Write-Host 'Hello'; Invoke-MaliciousCommand";
      spawnPowerShell({ ...baseOptions(), input: malicious });

      const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
      expect(callArg.cmd).not.toContain(malicious);
      expect(callArg.cmd.some((arg) => arg.includes("Invoke-MaliciousCommand"))).toBe(false);
      expect(decodeEncodedArg(callArg.cmd)).not.toContain("Invoke-MaliciousCommand");
    });

    it("cmd array always has exactly 9 elements regardless of input", () => {
      spawnPowerShell({ ...baseOptions(), input: "x".repeat(5000) + "; Get-Process" });

      const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
      expect(callArg.cmd).toHaveLength(9);
    });

    it("cmd ends with the Base64 encoded wrapper payload", () => {
      spawnPowerShell(baseOptions());

      const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
      expect(callArg.cmd[callArg.cmd.length - 1]).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    });

    it("handles Unicode input on stdin", () => {
      const input = "Write-Host '世界 🎉'";
      spawnPowerShell({ ...baseOptions(), input });

      const callArg = spawnMock.mock.calls[0][0] as { stdin: Uint8Array };
      expect(new TextDecoder().decode(callArg.stdin)).toBe(input);
    });
  });

  describe("return value", () => {
    it("returns the subprocess from Bun.spawn", () => {
      const mockSubprocess = {
        stdout: new ReadableStream<Uint8Array>(),
        stderr: new ReadableStream<Uint8Array>(),
        stdin: { write: () => {} },
        exited: Promise.resolve(0),
        pid: 12345,
      } as unknown as ReturnType<typeof Bun.spawn>;
      spawnMock.mockReturnValue(mockSubprocess);

      expect(spawnPowerShell(baseOptions())).toBe(mockSubprocess);
    });
  });
});
