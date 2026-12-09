import { describe, it, expect } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";

import {
  buildPowerShellCommand,
  encodePowerShellScript,
  materializeTrustedScript,
  POWERSHELL_PROLOGUE,
} from "../src/tools/process.js";
import { decodeEncodedArg } from "./helpers/v2.js";

describe("buildPowerShellCommand", () => {
  describe("argv shape", () => {
    it("returns the exact expected sequence", () => {
      const argv = buildPowerShellCommand("/usr/bin/pwsh", "WRAPPER");

      expect(argv).toHaveLength(9);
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
      expect(typeof argv[8]).toBe("string");
      expect(argv[8].length).toBeGreaterThan(0);
    });

    it("includes the hardening flags", () => {
      const argv = buildPowerShellCommand("/usr/bin/pwsh", "WRAPPER");
      expect(argv).toContain("-NoProfile");
      expect(argv).toContain("-NonInteractive");
      expect(argv).toContain("-ExecutionPolicy");
      expect(argv).toContain("Bypass");
      expect(argv).toContain("-EncodedCommand");
    });

    it("has fixed argv length regardless of the wrapper size", () => {
      const short = buildPowerShellCommand("/usr/bin/pwsh", "a");
      const long = buildPowerShellCommand("/usr/bin/pwsh", "x".repeat(5000));
      expect(short).toHaveLength(9);
      expect(long).toHaveLength(9);
    });

    it("works for a Windows pwsh path", () => {
      const exe =
        "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\Microsoft.PowerShell_8wekyb3d8bbwe\\pwsh.exe";
      const argv = buildPowerShellCommand(exe, "WRAPPER");
      expect(argv[0]).toBe(exe);
      expect(argv[6]).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    });
  });

  describe("encoded payload", () => {
    it("decodes to exactly the wrapper script", () => {
      const wrapper = "$x = 1\nWrite-Host $x";
      const argv = buildPowerShellCommand("/usr/bin/pwsh", wrapper);
      expect(decodeEncodedArg(argv)).toBe(wrapper);
    });

    it("round-trips Unicode including surrogate pairs", () => {
      const wrapper = "Write-Host '世界 🎉 ñ — ünïcödé'";
      const argv = buildPowerShellCommand("/usr/bin/pwsh", wrapper);
      expect(decodeEncodedArg(argv)).toBe(wrapper);
    });
  });

  describe("security invariants", () => {
    it("the only script-derived argv element is the Base64 wrapper payload", () => {
      const wrapper = "Get-Process | Select-Object -First 1";
      const argv = buildPowerShellCommand("/usr/bin/pwsh", wrapper);
      const payload = argv[6];
      expect(payload).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
      // the payload is a compressed bootstrap that expands to exactly the wrapper
      expect(decodeEncodedArg(argv)).toBe(wrapper);
      // plaintext never appears in argv
      expect(argv.some((arg) => arg.includes("Get-Process"))).toBe(false);
    });

    it("falls back to -File with an exclusively-created temp file for oversized scripts", () => {
      // incompressible payload that exceeds the argv length budget even when compressed
      const big = Array.from({ length: 30000 }, () =>
        String.fromCharCode(33 + Math.floor(Math.random() * 90))
      ).join("");
      const argv = buildPowerShellCommand("/usr/bin/pwsh", big);

      expect(argv).toContain("-File");
      expect(argv).not.toContain("-EncodedCommand");
      const fileIdx = argv.indexOf("-File");
      const scriptPath = argv[fileIdx + 1];
      expect(existsSync(scriptPath)).toBe(true);
      expect(readFileSync(scriptPath, "utf-8")).toBe(big);
      // no plaintext of the script in argv
      expect(argv.some((arg) => arg.includes(big.slice(0, 64)))).toBe(false);
      rmSync(scriptPath, { force: true });
    });
  });

  describe("materializeTrustedScript", () => {
    it("writes the script once and caches the path", () => {
      const a = materializeTrustedScript("Write-Output 'mat-test'");
      const b = materializeTrustedScript("Write-Output 'mat-test'");
      expect(a).not.toBeNull();
      expect(a).toBe(b);
      expect(readFileSync(a!, "utf-8")).toBe("Write-Output 'mat-test'");
      rmSync(a!, { force: true });
    });
  });
});

describe("encodePowerShellScript", () => {
  it("produces Base64 of UTF-16LE bytes", () => {
    // "A" = 0x41 -> UTF-16LE bytes 41 00 -> base64 "QQA="
    expect(encodePowerShellScript("A")).toBe("QQA=");
  });

  it("round-trips arbitrary text including emoji (surrogate pairs)", () => {
    const samples = [
      "",
      "plain ascii",
      "世界",
      "🎉",
      "mixed 世界 🎉 text\r\nwith newlines\tand tabs",
      "quote ' \" backtick ` dollar $ paren () brace {}",
    ];
    for (const sample of samples) {
      const encoded = encodePowerShellScript(sample);
      expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe(sample);
    }
  });
});

describe("POWERSHELL_PROLOGUE", () => {
  it("enables fail-fast for PowerShell and native commands", () => {
    expect(POWERSHELL_PROLOGUE).toContain("$ErrorActionPreference = 'Stop'");
    expect(POWERSHELL_PROLOGUE).toContain(
      "$PSNativeCommandUseErrorActionPreference = $true"
    );
  });

  it("pins console and output encoding to UTF-8 without BOM (i18n)", () => {
    expect(POWERSHELL_PROLOGUE).toContain(
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)"
    );
    expect(POWERSHELL_PROLOGUE).toContain(
      "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)"
    );
    expect(POWERSHELL_PROLOGUE).toContain("$OutputEncoding = [Console]::OutputEncoding");
  });

  it("forces UTF-8 env hints for native child processes on every invocation", () => {
    expect(POWERSHELL_PROLOGUE).toContain("$env:PYTHONUTF8 = '1'");
    expect(POWERSHELL_PROLOGUE).toContain("$env:PYTHONIOENCODING = 'utf-8'");
    expect(POWERSHELL_PROLOGUE).toContain("$env:LANG = 'C.UTF-8'");
    expect(POWERSHELL_PROLOGUE).toContain("$env:LC_ALL = 'C.UTF-8'");
  });

  it("renders output as plain text", () => {
    expect(POWERSHELL_PROLOGUE).toContain("$PSStyle.OutputRendering = 'PlainText'");
  });
});
