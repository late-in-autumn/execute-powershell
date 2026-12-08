import { describe, it, expect, spyOn, beforeEach, afterEach } from "bun:test";

import {
  resolvePowerShellExecutable,
  POWERSHELL_EXE_ENV,
  type PowerShellExecutable,
} from "../src/tools/powershell_exe";

describe("resolvePowerShellExecutable", () => {
  let whichSpy: ReturnType<typeof spyOn<typeof Bun, "which">>;

  beforeEach(() => {
    whichSpy = spyOn(Bun, "which");
  });

  afterEach(() => {
    whichSpy.mockRestore();
  });

  describe("pwsh-only resolution", () => {
    it("returns pwsh from PATH with kind pwsh", () => {
      whichSpy.mockImplementation((cmd: string) => {
        if (cmd === "pwsh") return "/usr/bin/pwsh";
        return null;
      });

      const result: PowerShellExecutable = resolvePowerShellExecutable({
        env: {},
      });

      expect(result.kind).toBe("pwsh");
      expect(result.path).toBe("/usr/bin/pwsh");
    });

    it("only looks up pwsh, never powershell.exe", () => {
      const calls: string[] = [];
      whichSpy.mockImplementation((cmd: string) => {
        calls.push(cmd);
        if (cmd === "pwsh") return "/usr/bin/pwsh";
        return null;
      });

      resolvePowerShellExecutable({ env: {} });

      expect(calls).toEqual(["pwsh"]);
    });

    it("does NOT fall back to powershell.exe (Windows PowerShell 5.1) when pwsh is missing", () => {
      whichSpy.mockImplementation((cmd: string) => {
        if (cmd === "powershell.exe")
          return "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
        return null;
      });

      expect(() => resolvePowerShellExecutable({ env: {} })).toThrow(
        /PowerShell 7\.4\+ \(pwsh\) was not found/
      );
    });

    it("error message points at the env override and states 5.1 is unsupported", () => {
      whichSpy.mockImplementation(() => null);

      let message = "";
      try {
        resolvePowerShellExecutable({ env: {} });
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toContain(POWERSHELL_EXE_ENV);
      expect(message).toContain("powershellPath");
      expect(message).toContain("no longer supported");
      expect(message).not.toContain("powershell.exe)."); // old fallback message gone
    });
  });

  describe("overrides", () => {
    it("prefers the explicit path option over PATH and env", () => {
      whichSpy.mockImplementation((cmd: string) =>
        cmd === "pwsh" ? "/usr/bin/pwsh" : null
      );

      const result = resolvePowerShellExecutable({
        path: "C:\\tools\\pwsh.exe",
        env: { [POWERSHELL_EXE_ENV]: "/env/pwsh" },
      });

      expect(result).toEqual({ kind: "pwsh", path: "C:\\tools\\pwsh.exe" });
      expect(whichSpy).not.toHaveBeenCalled();
    });

    it("uses the EXECUTE_POWERSHELL_EXE env var when no path option is given", () => {
      whichSpy.mockImplementation((cmd: string) =>
        cmd === "pwsh" ? "/usr/bin/pwsh" : null
      );

      const result = resolvePowerShellExecutable({
        env: { [POWERSHELL_EXE_ENV]: "/env/pwsh" },
      });

      expect(result).toEqual({ kind: "pwsh", path: "/env/pwsh" });
      expect(whichSpy).not.toHaveBeenCalled();
    });

    it("trims whitespace around the override", () => {
      const result = resolvePowerShellExecutable({
        path: "  /opt/pwsh/pwsh  ",
        env: {},
      });
      expect(result.path).toBe("/opt/pwsh/pwsh");
    });

    it("ignores a blank override and falls back to PATH lookup", () => {
      whichSpy.mockImplementation((cmd: string) =>
        cmd === "pwsh" ? "/usr/bin/pwsh" : null
      );

      const result = resolvePowerShellExecutable({
        path: "   ",
        env: { [POWERSHELL_EXE_ENV]: "" },
      });

      expect(result.path).toBe("/usr/bin/pwsh");
      expect(whichSpy).toHaveBeenCalledWith("pwsh");
    });

    it("handles the WindowsApps App Execution Alias path as an override", () => {
      const alias =
        "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\Microsoft.PowerShell_8wekyb3d8bbwe\\pwsh.exe";
      const result = resolvePowerShellExecutable({ path: alias, env: {} });
      expect(result).toEqual({ kind: "pwsh", path: alias });
    });
  });

  describe("return value", () => {
    it("always has kind pwsh and a string path", () => {
      whichSpy.mockImplementation((cmd: string) =>
        cmd === "pwsh" ? "/usr/local/bin/pwsh" : null
      );

      const result = resolvePowerShellExecutable({ env: {} });

      expect(result).toHaveProperty("kind", "pwsh");
      expect(result).toHaveProperty("path");
      expect(typeof result.path).toBe("string");
    });
  });
});
