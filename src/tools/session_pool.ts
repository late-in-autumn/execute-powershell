import { randomUUID } from "node:crypto";
import {
  buildPowerShellCommand,
  POWERSHELL_PROLOGUE,
  terminateProcessTree,
  type TerminationSignal,
} from "./process.js";
import {
  AST_BLOCK_EXIT_CODE,
  AST_BLOCKED_TAG,
  AST_CHECK_ENV_ROOTS,
  AST_CHECK_ENV_WORKDIR,
  AST_VALIDATE_ENV,
  AST_VALIDATOR_PS,
  extractAstBlocked,
  type AstViolation,
} from "./ast_check.js";

/**
 * Optional persistent PowerShell sessions.
 *
 * Instead of one `pwsh` process per tool call, a pool keeps one long-lived
 * `pwsh` per key (session + workdir). The process runs a fixed host script
 * (via `-EncodedCommand`) that reads framed command blocks from stdin:
 *
 *   <terminator line>
 *   <command text, any number of lines>
 *   <terminator line>
 *
 * Each command is executed dot-sourced in the session scope (variables,
 * functions and the current directory persist between calls) inside a
 * try/catch/finally that always emits sentinels carrying `$LASTEXITCODE`:
 *
 *   stdout: <sentinel>OUT_END__:<term>:<exitCode>
 *   stderr: <sentinel>ERR_END__:<term>:<exitCode>
 *
 * The sentinel prefix is a random per-session value; the per-command terminator
 * `<term>` is random per call and travels only on stdin, so user code — which
 * can read the sentinel variable — still cannot forge a frame boundary. The
 * reader consumes both streams until both sentinels arrive (or the process
 * dies), trims the sentinels, and returns the combined output in arrival order
 * plus the captured exit code.
 *
 * Hardening against user code running in the same process/scope:
 * - All configuration (sentinel, validate flag, workdir, roots, alias snapshot,
 *   the validator scriptblock, pinned Get-Location/ConvertTo-Json cmdlets) is
 *   captured ONCE at host start into **Constant** variables (reassignment or
 *   removal throws, failing the user's command closed) and the `EP_*` env vars
 *   are deleted immediately, so a command cannot flip `EP_AST_VALIDATE`, widen
 *   `EP_AST_ROOTS`, or redefine `Invoke-EpAstValidation` for later commands.
 * - The validator is invoked through the captured scriptblock, not by name, so
 *   a redefined function of the same name is never called. It uses only static
 *   .NET APIs internally (no shadowable cmdlets).
 * - The validator receives the *live* filesystem location per command (via the
 *   pinned Get-Location), so `Set-Location` in an earlier command is reflected
 *   in the boundary checks of later commands.
 *
 * Before dot-sourcing, each block is validated in-process with the same
 * `Parser::ParseInput` AST check as the one-shot wrapper (no extra spawn). A
 * blocked block is never executed: the host emits
 * `<sentinel><term>AST_BLOCKED__<json>` on stderr plus sentinels carrying exit
 * code 99, and the pool surfaces the violations as `blocked` on the run result.
 *
 * Timeout/abort of a single call terminates the whole process tree and evicts
 * the session (its state may be inconsistent), mirroring the one-shot path.
 * Idle sessions are reaped after `idleTimeoutMs`; `dispose()` kills everything.
 * Sessions with an in-flight command are never chosen for LRU eviction.
 */

export const SESSION_SENTINEL_ENV = "EP_SENTINEL";

export const DEFAULT_MAX_SESSIONS = 8;
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * In-memory cap for collected session output. Streams are still drained (so
 * sentinel detection keeps working), but text beyond the cap is dropped and a
 * note is appended, so a command that prints gigabytes cannot OOM the host.
 */
export const OUTPUT_CAP_BYTES = 8 * 1024 * 1024;
/** Tail of the match buffer kept for sentinel detection after trimming. */
const BUF_KEEP_CHARS = 4096;

/**
 * Fixed host script for a persistent session. Contains no user input: the
 * prologue and the AST validator function are trusted constants; command text
 * arrives framed on stdin; the boundary arrives via environment variables that
 * are read exactly once at startup and then scrubbed.
 * NOTE: TS template literal — `${...}` sequences below are intentional
 * interpolations; the embedded scripts must not contain backticks or stray `${`.
 */
export const SESSION_HOST_SCRIPT = `${POWERSHELL_PROLOGUE}
$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false))
${AST_VALIDATOR_PS}
# Capture all configuration ONCE, before any user code can run, into Constant
# variables (reassignment/removal throws and fails the user's command closed),
# then scrub it from the environment so user code can neither read nor flip it.
New-Variable -Name __epSent -Value $env:${SESSION_SENTINEL_ENV} -Option Constant -Force
New-Variable -Name __epValidate -Value ($env:${AST_VALIDATE_ENV} -eq '1') -Option Constant -Force
New-Variable -Name __epWorkdir -Value $env:${AST_CHECK_ENV_WORKDIR} -Option Constant -Force
New-Variable -Name __epRoots -Value $env:${AST_CHECK_ENV_ROOTS} -Option Constant -Force
$__epAliasesMap = @{}
foreach ($a in Get-Alias) { $__epAliasesMap[$a.Name.ToLowerInvariant()] = [string]$a.Definition }
New-Variable -Name __epAliases -Value ($__epAliasesMap | ConvertTo-Json -Compress) -Option Constant -Force
New-Variable -Name __epValidator -Value (Get-Item -Path 'Function:\\Invoke-EpAstValidation').ScriptBlock -Option Constant -Force
New-Variable -Name __epGetLocation -Value $ExecutionContext.InvokeCommand.GetCommand('Get-Location', [System.Management.Automation.CommandTypes]::Cmdlet) -Option Constant -Force
New-Variable -Name __epConvertToJson -Value $ExecutionContext.InvokeCommand.GetCommand('ConvertTo-Json', [System.Management.Automation.CommandTypes]::Cmdlet) -Option Constant -Force
Remove-Item Env:${SESSION_SENTINEL_ENV} -ErrorAction SilentlyContinue
Remove-Item Env:${AST_VALIDATE_ENV} -ErrorAction SilentlyContinue
Remove-Item Env:${AST_CHECK_ENV_WORKDIR} -ErrorAction SilentlyContinue
Remove-Item Env:${AST_CHECK_ENV_ROOTS} -ErrorAction SilentlyContinue
while ($true) {
  $head = $in.ReadLine()
  if ($null -eq $head) { [Console]::Out.WriteLine($__epSent + 'HOST_EOF__'); break }
  $term = $head
  $sb = New-Object System.Text.StringBuilder
  while ($true) {
    $l = $in.ReadLine()
    if ($null -eq $l) { break }
    if ($l -ceq $term) { break }
    [void]$sb.AppendLine($l)
  }
  $text = $sb.ToString()
  # Live filesystem location at validation time (pinned cmdlet, immune to
  # function shadowing by earlier user commands).
  $curNow = $null
  try {
    $loc = & $__epGetLocation -PSProvider FileSystem -ErrorAction Stop
    if ($null -ne $loc) { $curNow = $loc.ProviderPath }
  } catch { $curNow = $null }
  if ([string]::IsNullOrEmpty($curNow)) { $curNow = $__epWorkdir }
  $failed = $false
  $violations = @()
  $cmdSb = $null
  if ($__epValidate) {
    try {
      $__epResult = & $__epValidator $text $curNow $__epRoots $__epAliases
      $violations = @($__epResult.violations)
      $cmdSb = $__epResult.scriptBlock
    } catch { $failed = $true; $violations = @([pscustomobject]@{ kind = 'check-failed'; message = 'AST validator error: ' + $_.ToString() }) }
  }
  if ($failed -or $violations.Count -gt 0) {
    $__epJson = & $__epConvertToJson -InputObject ([pscustomobject]@{ ok = $false; violations = $violations }) -Compress -Depth 6
    [Console]::Error.WriteLine($__epSent + $term + '${AST_BLOCKED_TAG}' + $__epJson)
    [Console]::Out.WriteLine($__epSent + 'OUT_END__:' + $term + ':' + ${AST_BLOCK_EXIT_CODE})
    [Console]::Error.WriteLine($__epSent + 'ERR_END__:' + $term + ':' + ${AST_BLOCK_EXIT_CODE})
    continue
  }
  $global:LASTEXITCODE = 0
  # Dot-source (keeps session state persistent across commands) the scriptblock
  # compiled from the validated AST; Create fallback only when validation is off.
  try {
    if ($null -ne $cmdSb) { . $cmdSb } else { . ([scriptblock]::Create($text)) }
  } catch { $failed = $true; [Console]::Error.WriteLine('CAUGHT: ' + $_.ToString()) }
  $c = $LASTEXITCODE
  if ($failed -and $c -eq 0) { $c = 1 }
  [Console]::Out.WriteLine($__epSent + 'OUT_END__:' + $term + ':' + $c)
  [Console]::Error.WriteLine($__epSent + 'ERR_END__:' + $term + ':' + $c)
}
`;

/** Minimal shape of Bun's piped stdin sink. */
interface StdinSink {
  write(data: Uint8Array): unknown;
  flush(): unknown;
  end(): unknown;
}

interface PoolEntry {
  key: string;
  cwd: string;
  astKey: string;
  proc: ReturnType<typeof Bun.spawn>;
  sentinel: string;
  readerO: ReadableStreamDefaultReader<Uint8Array>;
  readerE: ReadableStreamDefaultReader<Uint8Array>;
  decO: TextDecoder;
  decE: TextDecoder;
  bufO: string;
  bufE: string;
  /** Absolute offset of bufO/bufE in the stream (chars trimmed from the front). */
  baseO: number;
  baseE: number;
  chain: Promise<unknown>;
  idleTimer?: ReturnType<typeof setTimeout>;
  dead: boolean;
  /** Number of commands currently in flight on this session. */
  busy: number;
  lastUsed: number;
}

export interface PowerShellSessionPoolOptions {
  /** Resolves the pwsh binary (called when a session is first spawned). */
  getExePath: () => string;
  /** Maximum number of concurrent sessions; least-recently-used idle ones are evicted. */
  maxSessions?: number;
  /** Idle reap timeout in ms. 0 disables reaping. */
  idleTimeoutMs?: number;
}

export interface SessionRunOptions {
  /** Working directory the session was created for. */
  cwd: string;
  /** Merged timeout/abort coordinator for this call. */
  termination: TerminationSignal;
  /** AST pre-check context for the in-process validator. */
  ast: {
    /** Allowed boundary roots (session directory, worktree). */
    allowedRoots: readonly string[];
    /** Whether the in-process AST pre-check is enabled. */
    validate: boolean;
  };
}

export interface SessionRunResult {
  /** Combined stdout+stderr with sentinels stripped, in arrival order. */
  output: string;
  /** Exit code captured from the sentinel ($LASTEXITCODE), or -1 when unknown. */
  exitCode: number;
  endedBy: "exit" | "timeout" | "abort";
  /** True when the session process died mid-command and was evicted. */
  sessionDied: boolean;
  /** Set when the in-process AST pre-check blocked the command (never executed). */
  blocked?: AstViolation[];
  /** True when output exceeded the in-memory cap and the tail was dropped. */
  outputCapped?: boolean;
}

export interface PowerShellSessionPool {
  run(key: string, command: string, options: SessionRunOptions): Promise<SessionRunResult>;
  dispose(): Promise<void>;
  readonly size: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createPowerShellSessionPool(
  options: PowerShellSessionPoolOptions
): PowerShellSessionPool {
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const entries = new Map<string, PoolEntry>();
  const encoder = new TextEncoder();

  const evict = async (entry: PoolEntry) => {
    // Delete by identity: a respawned entry under the same key must not be
    // removed (or killed) by a stale eviction of the old process.
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    entry.dead = true;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    try {
      (entry.proc.stdin as unknown as StdinSink).end();
    } catch {
      // already closed
    }
    if (entry.proc.pid) {
      await terminateProcessTree(entry.proc.pid).catch(() => {});
    }
  };

  const resetIdleTimer = (entry: PoolEntry) => {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    if (idleTimeoutMs > 0) {
      entry.idleTimer = setTimeout(() => {
        void evict(entry);
      }, idleTimeoutMs);
      (entry.idleTimer as unknown as { unref?: () => void }).unref?.();
    }
  };

  const createEntry = (key: string, cwd: string, ast: SessionRunOptions["ast"]): PoolEntry => {
    while (entries.size >= maxSessions) {
      // Never evict a session that has a command in flight; if all are busy,
      // allow the pool to exceed maxSessions temporarily rather than kill a
      // running command.
      let oldest: PoolEntry | undefined;
      for (const entry of entries.values()) {
        if (entry.busy > 0) continue;
        if (!oldest || entry.lastUsed < oldest.lastUsed) oldest = entry;
      }
      if (!oldest) break;
      void evict(oldest);
    }

    const sentinel = `__EP_${randomUUID().replace(/-/g, "")}`;
    const exePath = options.getExePath();
    const proc = Bun.spawn({
      cmd: buildPowerShellCommand(exePath, SESSION_HOST_SCRIPT, { extraArgs: ["-NoLogo"] }),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      cwd,
      windowsHide: true,
      // On POSIX, give the child its own process group so terminateProcessTree
      // can kill(-pid) the whole tree.
      ...(process.platform !== "win32" ? { detached: true } : {}),
      env: {
        ...process.env,
        [SESSION_SENTINEL_ENV]: sentinel,
        [AST_VALIDATE_ENV]: ast.validate ? "1" : "0",
        [AST_CHECK_ENV_WORKDIR]: cwd,
        [AST_CHECK_ENV_ROOTS]: JSON.stringify(ast.allowedRoots),
      },
    });

    const entry: PoolEntry = {
      key,
      cwd,
      astKey: "",
      proc,
      sentinel,
      readerO: proc.stdout.getReader() as ReadableStreamDefaultReader<Uint8Array>,
      readerE: proc.stderr.getReader() as ReadableStreamDefaultReader<Uint8Array>,
      decO: new TextDecoder("utf-8"),
      decE: new TextDecoder("utf-8"),
      bufO: "",
      bufE: "",
      baseO: 0,
      baseE: 0,
      chain: Promise.resolve(),
      dead: false,
      busy: 0,
      lastUsed: Date.now(),
    };
    entries.set(key, entry);
    resetIdleTimer(entry);
    return entry;
  };

  interface FrameResult {
    output: string;
    exitCode: number;
    died: boolean;
    capped: boolean;
  }

  /**
   * Reads both streams until both sentinels for `term` arrive (or a stream
   * ends). Mutates entry.bufO/bufE (plus their base offsets) so the tail after
   * the sentinels survives for the next command on this session.
   *
   * Stored output is capped at OUTPUT_CAP_BYTES (the tail is dropped, but the
   * streams keep being drained so sentinel detection still works); the match
   * buffers are trimmed to their tail with base offsets tracked, so memory
   * stays bounded even for huge outputs.
   */
  const readFrame = async (entry: PoolEntry, term: string): Promise<FrameResult> => {
    const outRe = new RegExp(`${escapeRegExp(entry.sentinel)}OUT_END__:${escapeRegExp(term)}:(\\d+)`);
    const errRe = new RegExp(`${escapeRegExp(entry.sentinel)}ERR_END__:${escapeRegExp(term)}:(\\d+)`);

    interface Chunk {
      stream: 0 | 1;
      text: string;
      order: number;
      /** Absolute stream offset of this chunk's text. */
      bufStart: number;
    }
    const chunks: Chunk[] = [];
    let order = 0;
    let stored = 0;
    let capped = false;

    const drain = async (which: 0 | 1) => {
      const reader = which === 0 ? entry.readerO : entry.readerE;
      const dec = which === 0 ? entry.decO : entry.decE;
      const re = which === 0 ? outRe : errRe;
      let buf = which === 0 ? entry.bufO : entry.bufE;
      let base = which === 0 ? entry.baseO : entry.baseE;
      for (;;) {
        const m = re.exec(buf);
        if (m) return { match: m, buf, base };
        const { done, value } = await reader.read();
        if (done) return { eof: true as const, buf, base };
        const text = dec.decode(value, { stream: true });
        const absStart = base + buf.length;
        if (stored < OUTPUT_CAP_BYTES) {
          const keep = Math.min(text.length, OUTPUT_CAP_BYTES - stored);
          chunks.push({ stream: which, text: text.slice(0, keep), order: order++, bufStart: absStart });
          stored += keep;
          if (keep < text.length) capped = true;
        } else {
          capped = true;
          chunks.push({ stream: which, text: "", order: order++, bufStart: absStart });
        }
        buf += text;
        if (buf.length > BUF_KEEP_CHARS) {
          const drop = buf.length - BUF_KEEP_CHARS;
          base += drop;
          buf = buf.slice(drop);
        }
        if (which === 0) { entry.bufO = buf; entry.baseO = base; }
        else { entry.bufE = buf; entry.baseE = base; }
      }
    };

    const [out, err] = await Promise.all([drain(0), drain(1)]);

    const outMatch = "match" in out ? out.match : undefined;
    const errMatch = "match" in err ? err.match : undefined;
    const outBase = "base" in out ? out.base : 0;
    const errBase = "base" in err ? err.base : 0;
    const died = ("eof" in out && out.eof) || ("eof" in err && err.eof);

    // Absolute stream offset of each sentinel.
    const absOut = outMatch ? outBase + outMatch.index : undefined;
    const absErr = errMatch ? errBase + errMatch.index : undefined;

    // Trim sentinels from the persistent buffers (keeping base offsets).
    if (outMatch) {
      const cut = outMatch.index + outMatch[0].length;
      entry.bufO = out.buf.slice(cut);
      entry.baseO = outBase + cut;
    }
    if (errMatch) {
      const cut = errMatch.index + errMatch[0].length;
      entry.bufE = err.buf.slice(cut);
      entry.baseE = errBase + cut;
    }

    // Reassemble arrival-ordered output, cutting each chunk at its stream's
    // sentinel position.
    let output = "";
    for (const chunk of chunks.sort((a, b) => a.order - b.order)) {
      const sentinelIndex = chunk.stream === 0 ? absOut : absErr;
      if (sentinelIndex === undefined) {
        output += chunk.text;
        continue;
      }
      const keep = Math.min(Math.max(sentinelIndex - chunk.bufStart, 0), chunk.text.length);
      output += chunk.text.slice(0, keep);
    }
    if (capped) {
      output += `\n... [output exceeded the ${OUTPUT_CAP_BYTES}-byte in-memory cap; tail dropped] ...\n`;
    }

    const exitCode =
      (outMatch && Number(outMatch[1])) ??
      (errMatch && Number(errMatch[1])) ??
      entry.proc.exitCode ??
      -1;

    return { output, exitCode, died: Boolean(died), capped };
  };

  const runOnEntry = async (
    entry: PoolEntry,
    command: string,
    termination: TerminationSignal
  ): Promise<SessionRunResult> => {
    const term = `__EP_CMD_${randomUUID().replace(/-/g, "")}__`;
    const payload = `${term}\n${POWERSHELL_PROLOGUE}\n${command}\n${term}\n`;

    try {
      const stdin = entry.proc.stdin as unknown as StdinSink;
      await stdin.write(encoder.encode(payload));
      await stdin.flush();
    } catch {
      // EPIPE: the session died between calls. Evict and report.
      await evict(entry);
      return {
        output: "",
        exitCode: -1,
        endedBy: termination.getEndedBy(),
        sessionDied: true,
      };
    }

    let aborted = false;
    const onAbort = () => {
      aborted = true;
    };
    if (termination.signal.aborted) onAbort();
    else termination.signal.addEventListener("abort", onAbort, { once: true });

    try {
      const framePromise = readFrame(entry, term);
      const abortPromise = new Promise<never>((_, reject) => {
        if (aborted) reject(new Error("aborted"));
        else
          termination.signal.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true }
          );
      });

      const frame = await Promise.race([framePromise, abortPromise]);
      const endedBy = termination.getEndedBy();

      // If the process died mid-command, evict it and use its real exit code.
      if (frame.died) {
        const code = await Promise.race([
          entry.proc.exited.catch(() => null),
          new Promise<null>((resolve) => {
            const t = setTimeout(() => resolve(null), 1000);
            (t as unknown as { unref?: () => void }).unref?.();
          }),
        ]);
        await evict(entry);
        return {
          output: frame.output,
          exitCode: typeof code === "number" ? code : -1,
          endedBy,
          sessionDied: true,
          outputCapped: frame.capped,
        };
      }

      // The in-process AST pre-check wrote a blocked verdict: the command was
      // never executed. Surface the violations; the marker is stripped. The
      // mark embeds the per-command terminator, which user code never sees.
      const blockedEx = extractAstBlocked(frame.output, entry.sentinel + term);
      if (blockedEx) {
        return {
          output: blockedEx.stripped,
          exitCode: AST_BLOCK_EXIT_CODE,
          endedBy,
          sessionDied: frame.died,
          blocked: blockedEx.violations,
          outputCapped: frame.capped,
        };
      }

      return {
        output: frame.output,
        exitCode: frame.exitCode,
        endedBy,
        sessionDied: frame.died,
        outputCapped: frame.capped,
      };
    } catch {
      // Timeout or abort: kill the session (its state may be inconsistent).
      await evict(entry);
      return {
        output: "",
        exitCode: -1,
        endedBy: termination.getEndedBy(),
        sessionDied: true,
      };
    } finally {
      termination.signal.removeEventListener("abort", onAbort);
    }
  };

  return {
    get size() {
      return entries.size;
    },

    async run(key, command, runOptions) {
      const astKey = JSON.stringify([runOptions.ast.allowedRoots, runOptions.ast.validate]);
      let entry = entries.get(key);
      if (!entry || entry.dead || entry.astKey !== astKey) {
        // New session, dead session, or a changed AST boundary/validate flag:
        // the host captured those at spawn time, so respawn. After awaiting the
        // eviction, re-check the map: a concurrent run may already have created
        // a replacement for this key.
        if (entry) await evict(entry);
        entry = entries.get(key);
        if (!entry || entry.dead || entry.astKey !== astKey) {
          entry = createEntry(key, runOptions.cwd, runOptions.ast);
          entry.astKey = astKey;
        }
      }
      if (entry.cwd !== runOptions.cwd) {
        // Keys embed the workdir, so this should not happen; fail safe anyway.
        await evict(entry);
        entry = entries.get(key) ?? createEntry(key, runOptions.cwd, runOptions.ast);
        entry.astKey = astKey;
      }
      entry.lastUsed = Date.now();
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }

      entry.busy++;
      try {
        const resultPromise = entry.chain.then(() =>
          runOnEntry(entry as PoolEntry, command, runOptions.termination)
        );
        entry.chain = resultPromise.catch(() => {});
        const result = await resultPromise;
        entry.lastUsed = Date.now();
        if (!entry.dead) resetIdleTimer(entry);
        return result;
      } finally {
        entry.busy--;
      }
    },

    async dispose() {
      const all = [...entries.values()];
      entries.clear();
      await Promise.all(all.map((entry) => evict(entry)));
    },
  };
}
