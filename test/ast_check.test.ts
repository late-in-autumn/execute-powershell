import { describe, it, expect } from "bun:test";

import {
  AST_BLOCK_EXIT_CODE,
  AST_BLOCKED_TAG,
  AST_CHECK_ENV_ROOTS,
  AST_CHECK_ENV_WORKDIR,
  AST_MARK_ENV,
  AST_VALIDATE_ENV,
  composeOneShotWrapper,
  extractAstBlocked,
  formatAstViolations,
  newAstMark,
  oneShotWrapper,
} from "../src/tools/ast_check.js";
import { buildPowerShellCommand, POWERSHELL_PROLOGUE } from "../src/tools/process.js";
import { resolvePowerShellExecutable } from "../src/tools/powershell_exe.js";
import { parseMetadataFooter } from "../src/tools/metadata.js";
import { createTestTool, TEST_DIR } from "./helpers/v2.js";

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

describe("composeOneShotWrapper / oneShotWrapper", () => {
  it("embeds the fail-fast prologue", () => {
    expect(composeOneShotWrapper().startsWith(POWERSHELL_PROLOGUE)).toBe(true);
  });

  it("embeds the AST validator function and gates it on EP_AST_VALIDATE", () => {
    const wrapper = composeOneShotWrapper();
    expect(wrapper).toContain("function Invoke-EpAstValidation");
    expect(wrapper).toContain("Parser]::ParseInput");
    expect(wrapper).toContain(`$env:${AST_VALIDATE_ENV} -eq '1'`);
  });

  it("reads the command from stdin and executes it via scriptblock only after validation", () => {
    const wrapper = composeOneShotWrapper();
    expect(wrapper).toContain("OpenStandardInput()");
    // primary path: compile the validated AST once via GetScriptBlock()
    expect(wrapper).toContain("GetScriptBlock()");
    expect(wrapper).toContain(". $__epTarget");
    // fallback path when validation is disabled
    expect(wrapper).toContain("[scriptblock]::Create($__epCmd)");
    // validation block appears before execution
    expect(wrapper.indexOf("Invoke-EpAstValidation $__epCmd")).toBeLessThan(
      wrapper.indexOf(". $__epTarget")
    );
  });

  it("emits the blocked marker and exits 99 on violation, before any execution", () => {
    const wrapper = composeOneShotWrapper();
    expect(wrapper).toContain(AST_BLOCKED_TAG);
    expect(wrapper).toContain(`exit ${AST_BLOCK_EXIT_CODE}`);
    expect(wrapper.indexOf(AST_BLOCKED_TAG)).toBeLessThan(
      wrapper.indexOf(". $__epTarget")
    );
  });

  it("keeps the blocked marker and exit 99 strictly inside the failure branch, which contains no execution path", () => {
    const wrapper = composeOneShotWrapper();
    const failure = bracedBlock(
      wrapper,
      "if ($__epFailed -or $__epViolations.Count -gt 0)"
    );
    expect(failure).toContain(AST_BLOCKED_TAG);
    expect(failure).toContain(`exit ${AST_BLOCK_EXIT_CODE}`);
    // the failure branch must never fall through to an execution path
    expect(failure).not.toContain("$__epSb");
    expect(failure).not.toContain("[scriptblock]::Create");
    // ... and it must precede the execution statement
    const exec = "$__epTarget = if ($null -ne $__epSb) { $__epSb } else { [scriptblock]::Create($__epCmd) }";
    expect(wrapper).toContain(exec);
    expect(wrapper.indexOf("if ($__epFailed -or $__epViolations.Count -gt 0)")).toBeLessThan(
      wrapper.indexOf(exec)
    );
  });

  it("reaches [scriptblock]::Create only through the else branch, after the mark is scrubbed", () => {
    const wrapper = composeOneShotWrapper();
    const exec = "$__epTarget = if ($null -ne $__epSb) { $__epSb } else { [scriptblock]::Create($__epCmd) }";
    const at = wrapper.indexOf(exec);
    expect(at).toBeGreaterThanOrEqual(0);
    // Create appears only after the else keyword of the execution statement
    expect(exec.indexOf("[scriptblock]::Create($__epCmd)")).toBeGreaterThan(exec.indexOf("else"));
    // $__epSb starts null, so the fallback is taken when validation is disabled
    expect(wrapper.indexOf("$__epSb = $null")).toBeLessThan(wrapper.indexOf("if ($__epValidate)"));
    // the mark is removed before any user code is dot-sourced
    expect(wrapper.indexOf("Remove-Variable __epMark")).toBeLessThan(at);
  });

  it("is fail-closed when the validator itself throws", () => {
    const wrapper = composeOneShotWrapper();
    expect(wrapper).toContain("'check-failed'");
    expect(wrapper).toContain("catch");
  });

  it("oneShotWrapper caches the constant wrapper", () => {
    expect(oneShotWrapper()).toBe(oneShotWrapper());
  });
});

describe("newAstMark", () => {
  it("returns unique random marks", () => {
    const a = newAstMark();
    const b = newAstMark();
    expect(a).toMatch(/^__EP_[0-9a-f]{32}_$/);
    expect(a).not.toBe(b);
  });
});

describe("extractAstBlocked", () => {
  const mark = "__EP_deadbeef_";

  it("returns null when no marker is present", () => {
    expect(extractAstBlocked("normal output\r\n", mark)).toBeNull();
    expect(extractAstBlocked("", mark)).toBeNull();
  });

  it("parses violations and strips the marker line", () => {
    const payload = {
      ok: false,
      violations: [
        { kind: "readonly-variable", message: "assignment to $home", line: 2, column: 5 },
        { kind: "destructive-external-path", message: "targets C:\\x" },
      ],
    };
    const output = `partial\r\n${mark}${AST_BLOCKED_TAG}${JSON.stringify(payload)}\r\ntail\r\n`;
    const result = extractAstBlocked(output, mark);

    expect(result).not.toBeNull();
    expect(result!.violations).toHaveLength(2);
    expect(result!.violations[0]).toEqual({
      kind: "readonly-variable",
      message: "assignment to $home",
      line: 2,
      column: 5,
    });
    expect(result!.violations[1].line).toBeUndefined();
    expect(result!.stripped).toBe("partial\r\ntail\r\n");
  });

  it("does not match a different mark (random per call)", () => {
    const payload = { ok: false, violations: [{ kind: "parse-error", message: "x" }] };
    const output = `__EP_other_${AST_BLOCKED_TAG}${JSON.stringify(payload)}\r\n`;
    expect(extractAstBlocked(output, mark)).toBeNull();
  });

  it("fails closed with a check-failed violation on invalid JSON", () => {
    const output = `${mark}${AST_BLOCKED_TAG}{not json\r\n`;
    const result = extractAstBlocked(output, mark);
    expect(result!.violations[0].kind).toBe("check-failed");
  });

  it("treats a missing violations array as check-failed", () => {
    const output = `${mark}${AST_BLOCKED_TAG}${JSON.stringify({ ok: false })}\r\n`;
    const result = extractAstBlocked(output, mark);
    expect(result!.violations[0].kind).toBe("check-failed");
  });
});

describe("formatAstViolations", () => {
  it("formats kind, location and message", () => {
    const text = formatAstViolations([
      { kind: "readonly-variable", message: "assignment to $PID", line: 3, column: 1 },
      { kind: "check-failed", message: "validator died" },
    ]);
    expect(text).toContain("[readonly-variable] at line 3, column 1 assignment to $PID");
    expect(text).toContain("[check-failed] validator died");
  });
});

// Real-pwsh end-to-end: the in-process validator runs inside the very pwsh
// process the tool spawns. Windows-only (needs pwsh); skipped elsewhere.
const describeWin = process.platform === "win32" ? describe : describe.skip;

describeWin("in-process AST pre-check with real pwsh (end-to-end via the tool)", () => {
  function createTool() {
    return createTestTool({ directory: process.cwd() });
  }

  async function run(command: string) {
    const { tool, context } = createTool();
    return tool.execute({ command, description: "t", timeout_ms: 60000 }, context);
  }

  it("approves and runs an ordinary command in a single spawn", async () => {
    const result = await run("Write-Output 'hello-e2e'");
    expect(result.content).toContain("hello-e2e");
    expect(result.metadata.exitCode).toBe(0);
    expect(result.metadata.version).toMatch(/^7\./);
  }, 60000);

  it("blocks case-insensitive assignment to read-only automatic variables", async () => {
    for (const cmd of ["$home = 'C:\\evil'", "$PID = 1", "$Host = $null", "$args = 1", "$INPUT = 'x'"]) {
      const result = await run(cmd);
      expect(result.content).toContain("blocked by the AST pre-check");
      expect(result.content).toContain("readonly-variable");
      expect(result.metadata.exitCode).toBe(-1);
    }
  }, 120000);

  it("blocks destructive aliases combined with -ErrorAction SilentlyContinue and external paths", async () => {
    const external =
      process.platform === "win32" ? "C:\\Windows\\Temp\\ep-ast-x" : "/tmp/ep-ast-x";
    for (const cmd of [
      `ri -Path ${external} -ErrorAction SilentlyContinue`,
      `del -Path:${external} -ea 0`,
      `rm ${external} -ErrorAction Ignore`,
      `Remove-Item -LiteralPath "${external}" -Recurse`,
    ]) {
      const result = await run(cmd);
      expect(result.content).toContain("blocked by the AST pre-check");
      const kinds = [...result.content.matchAll(/\[([a-z-]+)\]/g)].map((m) => m[1]);
      expect(kinds).toContain("destructive-external-path");
      expect(result.metadata.exitCode).toBe(-1);
    }
    // the first case also trips the suppression rule
    const suppressed = await run(`ri -Path ${external} -ErrorAction SilentlyContinue`);
    expect(suppressed.content).toContain("destructive-suppressed");
  }, 180000);

  it("allows destructive cmdlets inside the workdir without suppression", async () => {
    const result = await run("Remove-Item ./definitely-not-here-12345.txt -ErrorAction Continue");
    expect(result.content).not.toContain("blocked by the AST pre-check");
  }, 60000);

  it("allows non-destructive cmdlets with external paths (external_directory handles those)", async () => {
    const external =
      process.platform === "win32" ? "C:\\Windows\\Temp\\ep-ast-z.txt" : "/tmp/ep-ast-z.txt";
    const result = await run(`Write-Output (Test-Path '${external}')`);
    expect(result.content).not.toContain("blocked by the AST pre-check");
  }, 60000);

  it("blocks unparseable scripts", async () => {
    const result = await run("if ( $true { }");
    expect(result.content).toContain("blocked by the AST pre-check");
    expect(result.content).toContain("parse-error");
  }, 60000);

  it("allows Unicode commands end-to-end", async () => {
    const result = await run("Write-Output '世界 🎉'");
    expect(result.content).toContain("世界 🎉");
  }, 60000);

  it("the blocked command never executed (no side effects)", async () => {
    const marker = "ep-ast-blocked-marker.txt";
    const result = await run(
      `New-Item -Path .\\${marker} -ItemType File -Force | Out-Null; $home = 'C:\\evil'`
    );
    expect(result.content).toContain("blocked by the AST pre-check");
    const { existsSync, rmSync } = await import("node:fs");
    expect(existsSync(`${process.cwd()}\\${marker}`)).toBe(false);
    void rmSync;
  }, 60000);

  it("blocks relative deletes after Set-Location (live cwd tracking)", async () => {
    const external =
      process.platform === "win32" ? "C:\\Windows" : "/etc";
    for (const cmd of [
      `Set-Location $env:SystemRoot; Remove-Item .\\x -Force`,
      `cd ${external}; del .\\x`,
      `pushd ${external}; ri .\\x; popd`,
    ]) {
      const result = await run(cmd);
      expect(result.content).toContain("blocked by the AST pre-check");
      const kinds = [...result.content.matchAll(/\[([a-z-]+)\]/g)].map((m) => m[1]);
      expect(kinds).toContain("destructive-external-path");
      expect(result.metadata.exitCode).toBe(-1);
    }
  }, 120000);

  it("blocks tilde/drive-relative targets of destructive aliases", async () => {
    // NOTE: use tilde-prefixed but nonexistent targets only — a validator
    // regression must never be able to touch a real home directory.
    for (const cmd of [
      "rm -rf ~/ep-test-nonexistent-dir",
      "Remove-Item ~/ep-test-nonexistent.txt",
      "ri C:ep-evil-nonexistent.txt",
    ]) {
      const result = await run(cmd);
      expect(result.content).toContain("blocked by the AST pre-check");
      expect(result.metadata.exitCode).toBe(-1);
    }
  }, 120000);

  it("blocks same-script alias and variable indirection", async () => {
    const external =
      process.platform === "win32" ? "C:\\Windows\\Temp\\ep-sec" : "/tmp/ep-sec";
    for (const cmd of [
      `Set-Alias wipe Remove-Item; wipe ${external}`,
      `$c = 'Remove-Item'; & $c '${external}'`,
      `Invoke-Expression 'Remove-Item ${external}'`,
      `$s = 'Remove-Item ${external}'; iex $s`,
    ]) {
      const result = await run(cmd);
      expect(result.content).toContain("blocked by the AST pre-check");
      expect(result.metadata.exitCode).toBe(-1);
    }
  }, 180000);

  it("blocks provider paths, .NET deletes, disk cmdlets and external shells", async () => {
    const external =
      process.platform === "win32" ? "C:\\Windows\\Temp\\ep-sec" : "/tmp/ep-sec";
    const cases: Array<[string, string]> = [
      ["Remove-Item HKLM:\\SOFTWARE\\Nope -Recurse", "destructive-external-path"],
      [`[System.IO.File]::Delete('${external}')`, "destructive-external-path"],
      ["Format-Volume -DriveLetter C", "destructive-command"],
      [`cmd /c del ${external}`, "destructive-external-path"],
    ];
    for (const [cmd, kind] of cases) {
      const result = await run(cmd);
      expect(result.content).toContain("blocked by the AST pre-check");
      expect(result.content).toContain(kind);
      expect(result.metadata.exitCode).toBe(-1);
    }
  }, 180000);

  it("blocks unresolvable destructive path arguments fail-closed", async () => {
    for (const cmd of ["Remove-Item $env:TEMP\\payload", "Remove-Item (Get-Item x)"]) {
      const result = await run(cmd);
      expect(result.content).toContain("blocked by the AST pre-check");
      expect(result.content).toContain("destructive-unresolvable-path");
      expect(result.metadata.exitCode).toBe(-1);
    }
  }, 120000);

  it("blocks suppressed ErrorAction in all spellings and via $ErrorActionPreference", async () => {
    for (const cmd of [
      "Remove-Item .\\x -ErrorA SilentlyContinue",
      "Remove-Item .\\x -ErrorAction 0",
      "$ErrorActionPreference = 'SilentlyContinue'; Remove-Item .\\x",
    ]) {
      const result = await run(cmd);
      expect(result.content).toContain("blocked by the AST pre-check");
      expect(result.content).toContain("destructive-suppressed");
      expect(result.metadata.exitCode).toBe(-1);
    }
  }, 120000);

  it("allows destructive commands on tracked in-boundary variables and subdirs", async () => {
    const r1 = await run("$p = '.\\ep-nope'; Remove-Item $p -Force");
    expect(r1.content).not.toContain("blocked by the AST pre-check");
    const r2 = await run("Set-Location .\\src; Remove-Item .\\ep-nope -Force");
    expect(r2.content).not.toContain("blocked by the AST pre-check");
  }, 120000);

  it("cannot forge the blocked marker: EP_AST_MARK is scrubbed before user code runs", async () => {
    const result = await run(
      "Write-Output ($env:EP_AST_MARK + 'AST_BLOCKED__{\"ok\":false,\"violations\":[]}'); exit 0"
    );
    expect(result.content).not.toContain("blocked by the AST pre-check");
    expect(result.metadata.exitCode).toBe(0);
  }, 60000);

  // Direct wrapper-level checks (bypassing the tool): the raw wrapper process
  // itself must exit 99 on a violation without executing, run clean commands
  // via the validated-AST scriptblock, and fall back to Create when validation
  // is disabled.
  async function runRawWrapper(command: string, validate: boolean) {
    const exe = resolvePowerShellExecutable({});
    const mark = newAstMark();
    const proc = Bun.spawn({
      cmd: buildPowerShellCommand(exe.path, oneShotWrapper()),
      stdin: new TextEncoder().encode(command),
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
      env: {
        ...process.env,
        [AST_MARK_ENV]: mark,
        [AST_VALIDATE_ENV]: validate ? "1" : "0",
        [AST_CHECK_ENV_WORKDIR]: process.cwd(),
        [AST_CHECK_ENV_ROOTS]: JSON.stringify([process.cwd()]),
      },
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr, mark };
  }

  it("raw wrapper exits 99 with the marked verdict and never executes a violating command", async () => {
    const marker = "ep-direct-blocked-marker.txt";
    const { exitCode, stdout, stderr, mark } = await runRawWrapper(
      `New-Item -Path .\\${marker} -ItemType File -Force | Out-Null; $PID = 1`,
      true
    );
    expect(exitCode).toBe(AST_BLOCK_EXIT_CODE);
    expect(stderr).toContain(mark + AST_BLOCKED_TAG);
    expect(stderr).toContain("readonly-variable");
    expect(stdout).not.toContain(AST_BLOCKED_TAG);
    const { existsSync, rmSync } = await import("node:fs");
    expect(existsSync(`${process.cwd()}\\${marker}`)).toBe(false);
    void rmSync;
  }, 60000);

  it("raw wrapper executes a clean command via the validated-AST scriptblock", async () => {
    const { exitCode, stdout } = await runRawWrapper("Write-Output 'direct-ok'", true);
    expect(stdout).toContain("direct-ok");
    expect(exitCode).toBe(0);
  }, 60000);

  it("raw wrapper still runs via the Create fallback when validation is disabled", async () => {
    const { exitCode, stdout } = await runRawWrapper("Write-Output 'fallback-ok'", false);
    expect(stdout).toContain("fallback-ok");
    expect(exitCode).toBe(0);
  }, 60000);
});
