import { randomUUID } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Fail-fast, UTF-8 prologue prepended to every executed command.
 *
 * - `$ErrorActionPreference = 'Stop'` makes any PowerShell error terminating.
 * - `$PSNativeCommandUseErrorActionPreference = $true` (PowerShell 7.4+) makes
 *   native CLI non-zero exit codes throw a
 *   `System.Management.Automation.NativeCommandExitException`, so the first
 *   failure halts the script; the wrappers (one-shot and persistent host)
 *   catch it, print a plain-text message and exit/report with the native
 *   exit code.
 * - Console input/output and `$OutputEncoding` are pinned to UTF-8 (no BOM) so
 *   internationalized text survives the round trip through pipes intact.
 * - UTF-8 hints are exported for native child processes (python, git, ...),
 *   which choose their output encoding from the environment rather than from
 *   `[Console]::OutputEncoding`: `PYTHONUTF8`, `PYTHONIOENCODING`, `LANG`, and
 *   `LC_ALL` (the latter only on non-Windows) are forced per invocation.
 * - `$PSStyle.OutputRendering = 'PlainText'` strips ANSI sequences from
 *   rendered output.
 * - `$ProgressPreference = 'SilentlyContinue'` keeps progress records out of
 *   the non-interactive channel entirely.
 *
 * The prologue only ever sets session state; it contains no user input.
 */
export const POWERSHELL_PROLOGUE_BASE_LINES = [
  "$ErrorActionPreference = 'Stop'",
  "$PSNativeCommandUseErrorActionPreference = $true",
  "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$OutputEncoding = [Console]::OutputEncoding",
  "$env:PYTHONUTF8 = '1'",
  "$env:PYTHONIOENCODING = 'utf-8'",
  "$env:LANG = 'C.UTF-8'",
  "if (-not $IsWindows) { $env:LC_ALL = 'C.UTF-8' }",
  "$PSStyle.OutputRendering = 'PlainText'",
  "$ProgressPreference = 'SilentlyContinue'",
] as string[];

/** The fail-fast prologue (progress suppressed). */
export function buildPowerShellPrologue(): string {
  return POWERSHELL_PROLOGUE_BASE_LINES.join("\n");
}

/** The default prologue (progress suppressed). Kept as a constant for compatibility. */
export const POWERSHELL_PROLOGUE = buildPowerShellPrologue();

/**
 * Encodes script text for `pwsh -EncodedCommand`: Base64 of the UTF-16LE
 * bytes. `charCodeAt` yields UTF-16 code units, so surrogate pairs (emoji,
 * rare CJK) are encoded correctly.
 */
export function encodePowerShellScript(script: string): string {
  const bytes = new Uint8Array(script.length * 2);
  for (let i = 0; i < script.length; i++) {
    const code = script.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = (code >> 8) & 0xff;
  }
  return Buffer.from(bytes).toString("base64");
}

/**
 * Wraps a trusted script in a small bootstrap that inflates it at runtime.
 *
 * The trusted wrapper/host scripts are too large to fit in argv even as Base64
 * (the Windows command line is limited to ~32k chars and `-EncodedCommand`
 * payloads are UTF-16LE), so the argv payload is a tiny bootstrap that
 * Base64-decodes and raw-inflates the real script in memory:
 *
 *   $__epZ = [Convert]::FromBase64String('<deflate+base64 of UTF-8 script>')
 *   ... DeflateStream decompress ... . ([scriptblock]::Create($__epScript))
 *
 * The bootstrap contains only trusted code; the inflated script is never
 * written to disk and never passes through another shell layer.
 */
export function encodeTrustedScriptForArgv(script: string): string {
  const b64 = deflateRawSync(Buffer.from(script, "utf-8")).toString("base64");
  return [
    `$__epZ = [Convert]::FromBase64String('${b64}')`,
    "$__epMs = New-Object System.IO.MemoryStream($__epZ, 0, $__epZ.Length)",
    "$__epDs = New-Object System.IO.Compression.DeflateStream($__epMs, [System.IO.Compression.CompressionMode]::Decompress)",
    "$__epSr = New-Object System.IO.StreamReader($__epDs, [System.Text.UTF8Encoding]::new($false))",
    "$__epScript = $__epSr.ReadToEnd()",
    "$__epSr.Dispose(); $__epDs.Dispose(); $__epMs.Dispose()",
    ". ([scriptblock]::Create($__epScript))",
  ].join("\n");
}

/**
 * Inverse of {@link encodeTrustedScriptForArgv} for the decoded
 * `-EncodedCommand` payload: returns the full trusted script (used by tests
 * and diagnostics). Returns the input unchanged when it is not a bootstrap.
 */
export function expandEncodedScript(decoded: string): string {
  const m = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(decoded);
  if (!m) return decoded;
  try {
    return inflateRawSync(Buffer.from(m[1], "base64")).toString("utf-8");
  } catch {
    return decoded;
  }
}

/** Windows command-line length limit (CreateProcess) minus headroom. */
const MAX_ARGV_CHARS = 30000;

const scriptFileCache = new Map<string, string>();
const writtenScriptFiles: string[] = [];
let cleanupRegistered = false;

function ensureScriptCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.on("exit", () => {
    for (const f of writtenScriptFiles) {
      try {
        fs.unlinkSync(f);
      } catch {
        // best effort
      }
    }
  });
}

/**
 * Fallback for scripts too large even when compressed: write the trusted
 * script to an exclusively-created (`wx`, so no pre-existing file or symlink
 * can be planted) randomly-named file in a private temp dir, mode 0600, and
 * return its path for `-File`. Returns null when the temp dir is unusable.
 */
export function materializeTrustedScript(script: string): string | null {
  const cached = scriptFileCache.get(script);
  if (cached) return cached;
  try {
    ensureScriptCleanup();
    const dir = path.join(os.tmpdir(), "execute-powershell");
    fs.mkdirSync(dir, { recursive: true });
    for (let attempt = 0; attempt < 5; attempt++) {
      const file = path.join(dir, `ep-${randomUUID()}.ps1`);
      try {
        fs.writeFileSync(file, script, { encoding: "utf-8", flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // Windows ACLs are per-user already; best effort on POSIX
      }
      scriptFileCache.set(script, file);
      writtenScriptFiles.push(file);
      return file;
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Builds the PowerShell argv array.
 *
 * Only the *trusted wrapper script* travels in argv — as a compressed Base64
 * UTF-16LE `-EncodedCommand` bootstrap (or, for oversized scripts, as a `-File`
 * path to a plugin-written temp file): this eliminates the quoting/escaping
 * corruption that plain `-Command` text suffers from on Windows (ConPTY,
 * cmd.exe metacharacters, percent expansion), and Base64/a file path cannot
 * be re-interpreted as PowerShell or shell syntax by an intermediate layer.
 * The *untrusted command* never appears in argv — it is sent on stdin by
 * `spawnPowerShell`, so it also stays out of process listings.
 *
 * @param exePath - Path to the pwsh executable
 * @param wrapperScript - The trusted wrapper (prologue + validator) to run
 * @param options.extraArgs - Extra fixed flags (e.g. "-NoLogo")
 * @returns Array of command-line arguments for spawning PowerShell
 */
export function buildPowerShellCommand(
  exePath: string,
  wrapperScript: string,
  options: { extraArgs?: string[] } = {}
): string[] {
  const extra = options.extraArgs ?? [];
  // Always Text: XML mode serializes *every* record as CLIXML and would
  // discard the formatting pipeline's plain rendering. The plugin decodes
  // CLIXML only as a safety net for children/other emitters.
  const outputFormat = "Text";
  const encoded = [
    exePath,
    "-NoProfile",
    "-NonInteractive",
    ...extra,
    "-ExecutionPolicy",
    "Bypass",
    "-OutputFormat",
    outputFormat,
    "-EncodedCommand",
    encodePowerShellScript(encodeTrustedScriptForArgv(wrapperScript)),
  ];
  if (encoded.join(" ").length < MAX_ARGV_CHARS) return encoded;

  const scriptPath = materializeTrustedScript(wrapperScript);
  if (scriptPath) {
    return [
      exePath,
      "-NoProfile",
      "-NonInteractive",
      ...extra,
      "-ExecutionPolicy",
      "Bypass",
      "-OutputFormat",
      outputFormat,
      "-File",
      scriptPath,
    ];
  }
  return encoded;
}

/**
 * Termination signal interface for coordinating timeout and abort.
 */
export interface TerminationSignal {
  /** AbortSignal that is triggered on timeout or abort */
  signal: AbortSignal;
  /** Returns how the execution ended: "exit", "timeout", or "abort" */
  getEndedBy: () => "exit" | "timeout" | "abort";
  /**
   * Clears the timeout timer and detaches the context abort listener.
   *
   * Call this once the work has settled. Without it a normal exit leaves a
   * pending timer for up to `timeoutMs`, which later flips `endedBy` to
   * "timeout" and aborts a controller nobody is watching. Safe to call twice.
   */
  dispose: () => void;
}

/**
 * Creates a termination signal coordinator that merges context abort and timeout.
 *
 * This function creates an AbortController and wires up:
 * - Context abort listener: triggers abort when the parent context is cancelled
 * - Timeout logic: triggers abort after timeoutMs milliseconds (disabled if 0)
 *
 * The `getEndedBy()` function reports how the execution ended:
 * - "exit": Process completed normally (signal not triggered by timeout/abort)
 * - "timeout": Timeout duration was exceeded
 * - "abort": Explicitly cancelled via context.abort
 *
 * @param contextAbort - Optional AbortSignal from parent context
 * @param timeoutMs - Timeout in milliseconds (0 disables timeout)
 * @returns TerminationSignal with signal, endedBy tracker and dispose
 */
export function createTerminationSignal(
  contextAbort: AbortSignal | undefined,
  timeoutMs: number
): TerminationSignal {
  // Check if already aborted - if so, return immediately with abort status
  if (contextAbort?.aborted) {
    return {
      signal: contextAbort,
      getEndedBy: () => "abort",
      dispose: () => {},
    };
  }

  const controller = new AbortController();
  let endedBy: "exit" | "timeout" | "abort" = "exit";
  let timeoutId: Timer | undefined;
  let disposed = false;

  // Handle context abort - triggered immediately when parent context cancels
  const onContextAbort = () => {
    // Only set if not already decided (first-cause wins)
    if (endedBy === "exit") {
      endedBy = "abort";
      controller.abort();
    }
  };

  if (contextAbort) {
    contextAbort.addEventListener("abort", onContextAbort);
  }

  // Handle timeout - only set up if timeoutMs > 0
  if (timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      // Only set if not already decided (first-cause wins)
      if (endedBy === "exit") {
        endedBy = "timeout";
        controller.abort();
      }
    }, timeoutMs);
  }

  // Clean up timeout when signal is aborted (prevents memory leaks)
  controller.signal.addEventListener("abort", () => {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = undefined;
    }
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;

    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = undefined;
    }

    if (contextAbort) {
      contextAbort.removeEventListener("abort", onContextAbort);
    }
  };

  return {
    signal: controller.signal,
    getEndedBy: () => endedBy,
    dispose,
  };
}

/**
 * Options for spawning a one-shot PowerShell process.
 */
export interface SpawnPowerShellOptions {
  /** Path to the PowerShell executable */
  exePath: string;
  /** Trusted wrapper script, encoded into the -EncodedCommand argv payload */
  wrapper: string;
  /** Untrusted command text, sent on stdin (never in argv) */
  input: string;
  /** Working directory for the spawned process */
  cwd: string;
  /** Optional AbortSignal for cancellation */
  signal?: AbortSignal;
  /** Extra environment variables (merged over process.env) */
  env?: Record<string, string>;
}

/**
 * Spawn a one-shot PowerShell process running the given command.
 *
 * The trusted wrapper travels as a Base64 UTF-16LE `-EncodedCommand` argument;
 * the untrusted command is written to stdin as UTF-8, so no quoting or escaping
 * layer can corrupt it and it never appears in argv or process listings.
 *
 * @param options - Spawn options including exePath, wrapper, input, cwd, signal, env
 * @returns Subprocess handle with piped stdout/stderr
 */
export function spawnPowerShell(options: SpawnPowerShellOptions) {
  const cmd = buildPowerShellCommand(options.exePath, options.wrapper);

  return Bun.spawn({
    cmd,
    stdin: new TextEncoder().encode(options.input),
    cwd: options.cwd,
    stdout: "pipe",
    stderr: "pipe",
    signal: options.signal,
    windowsHide: true,
    // On POSIX, give the child its own process group so terminateProcessTree
    // can kill(-pid) the whole tree on timeout/abort.
    ...(process.platform !== "win32" ? { detached: true } : {}),
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });
}

/**
 * Terminate a process and its entire process tree.
 *
 * On Windows, uses `taskkill /T` to terminate the process tree.
 * On Unix-like systems, uses `kill -9 -pid` (negative PID kills process group).
 *
 * @param pid - Process ID to terminate
 * @returns Promise that resolves when the termination command completes
 */
export async function terminateProcessTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    // Windows: taskkill /T kills the process tree
    const proc = Bun.spawn({
      cmd: [
        "taskkill",
        "/PID",
        String(pid),
        "/T", // Terminate process tree
        "/F", // Force
      ],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });

    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      readStreamText(proc.stdout),
      readStreamText(proc.stderr),
    ]);

    if (exitCode !== 0) {
      const output = `${stdout}\n${stderr}`.toLowerCase();
      // Common taskkill "already gone" messages should not be treated as errors.
      if (
        output.includes("not found") ||
        output.includes("no running instance") ||
        output.includes("process does not exist")
      ) {
        return;
      }

      // Fallback: attempt to kill the root PID directly.
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ignore if already gone or unsupported.
      }
    }
  } else {
    // Unix: kill the negative PID (process group) when the child leads its own
    // group (spawned detached), then always try the direct PID as a fallback —
    // without `detached` the child shares our group and -pid fails with ESRCH.
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Not a group leader, or already gone
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process may already be dead
    }
  }
}

async function readStreamText(stream?: ReadableStream<Uint8Array>): Promise<string> {
  if (!stream) return "";
  return await new Response(stream).text();
}
