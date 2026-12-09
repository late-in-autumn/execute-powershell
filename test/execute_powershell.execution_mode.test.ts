import { describe, it, expect, mock, beforeEach, afterEach } from "bun:test";

import {
  spawnPowerShell,
  SpawnPowerShellOptions,
  buildPowerShellCommand,
} from "../src/tools/process.js";
import { decodeEncodedArg } from "./helpers/v2.js";

const WRAPPER = "# trusted wrapper\nWrite-Host 'w'";

describe("Execution-Mode Compliance", () => {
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

  const opts = (command: string): SpawnPowerShellOptions => ({
    exePath: "/usr/bin/pwsh",
    wrapper: WRAPPER,
    input: command,
    cwd: "/tmp",
  });

  it("launches a fixed wrapper via -EncodedCommand (not -Command -)", () => {
    spawnPowerShell(opts("Write-Host 'test'"));

    const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
    const argv = callArg.cmd;

    expect(argv).toContain("-EncodedCommand");
    expect(argv).not.toContain("-Command");
    expect(argv[argv.length - 1]).not.toBe("-");
    expect(argv.slice(0, 8)).toEqual([
      "/usr/bin/pwsh",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-OutputFormat",
      "Text",
      "-EncodedCommand",
    ]);
  });

  it("sends the user command on stdin as UTF-8, not in argv", () => {
    spawnPowerShell(opts("Write-Host 'test'"));

    const callArg = spawnMock.mock.calls[0][0] as { stdin: Uint8Array; cmd: string[] };
    expect(callArg.stdin).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(callArg.stdin)).toBe("Write-Host 'test'");
  });

  it("does not include plaintext script text in argv", () => {
    const userScript = "Write-Host 'Secret Command'; Get-Process";
    spawnPowerShell(opts(userScript));

    const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
    const argv = callArg.cmd;

    expect(argv).not.toContain(userScript);
    expect(argv.some((arg) => arg.includes("Secret Command"))).toBe(false);
    expect(argv.some((arg) => arg.includes("Get-Process"))).toBe(false);
    expect(decodeEncodedArg(argv)).not.toContain("Secret Command");
  });

  it("argv payload decodes to exactly the trusted wrapper", () => {
    spawnPowerShell(opts("Write-Host 'héllo 世界'"));

    const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
    expect(decodeEncodedArg(callArg.cmd)).toBe(WRAPPER);
  });

  it("verifies argv structure matches buildPowerShellCommand output", () => {
    spawnPowerShell(opts("Write-Host 'test'"));

    const callArg = spawnMock.mock.calls[0][0] as { cmd: string[] };
    expect(callArg.cmd).toEqual(buildPowerShellCommand("/usr/bin/pwsh", WRAPPER));
  });

  it("keeps hostile script text intact on stdin while argv stays clean", () => {
    const testScripts = [
      "Write-Host 'simple'",
      "Get-Process | Where-Object { $_.Name -like '*test*' }",
      "Invoke-Expression 'malicious code'",
      "-EncodedCommand abc123",
      "-e base64encodedstring",
      "$password = 'secret123'; Write-Host $password",
      `Get-Content "C:\\Users\\Test\\file.txt"`,
      "Write-Host \"a\"; rm -rf / # bash-looking text is just PowerShell text here",
      "Write-Host $(\"nested $(Get-Date) `$(and backtick)\")",
      "multi\nline\nscript\nwith\nnewlines",
    ];

    for (const script of testScripts) {
      spawnMock.mockClear();
      spawnPowerShell(opts(script));

      const callArg = spawnMock.mock.calls[0][0] as { cmd: string[]; stdin: Uint8Array };
      const argv = callArg.cmd;

      // the wrapper is fixed: hardening flags + one Base64 payload
      expect(argv.slice(0, 8)).toEqual([
        "/usr/bin/pwsh",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-OutputFormat",
        "Text",
        "-EncodedCommand",
      ]);
      expect(argv).toHaveLength(9);
      expect(decodeEncodedArg(argv)).toBe(WRAPPER);
      // the command round-trips on stdin verbatim
      expect(new TextDecoder().decode(callArg.stdin)).toBe(script);
    }
  });
});
