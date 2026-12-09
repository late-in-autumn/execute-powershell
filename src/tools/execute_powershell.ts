import { z } from "zod";
import { assertExecutePowerShellPermission } from "./permissions.js";
import {
  assertExternalDirectories,
  buildAllowedRoots,
  extractPowerShellCommandDirectories,
  resolveWorkdir,
} from "./workdir.js";
import { formatMetadataFooter, type PowerShellMetadata } from "./metadata.js";
import {
  assertPowerShellVersion,
  resolvePowerShellExecutable,
} from "./powershell_exe.js";
import { spawnPowerShell, createTerminationSignal, terminateProcessTree } from "./process.js";
import { collectCombinedOutput } from "./output.js";
import { truncateToolOutput } from "./truncation.js";
import {
  resolveSessionBoundary,
  type PluginContext,
  type ToolExecContext,
} from "./runtime.js";
import {
  AST_CHECK_ENV_ROOTS,
  AST_CHECK_ENV_WORKDIR,
  AST_MARK_ENV,
  AST_VALIDATE_ENV,
  extractAstBlocked,
  formatAstViolations,
  newAstMark,
  oneShotWrapper,
  type AstViolation,
} from "./ast_check.js";
import type { ExternalDirectoryApprovals } from "./approvals.js";
import type { PowerShellSessionPool } from "./session_pool.js";

const argsSchema = {
  command: z.string().min(1),
  description: z.string(),
  timeout_ms: z.number().int().min(0).default(120000),
  workdir: z.string().optional(),
} as const;

/** V2 tool input schema (a Standard Schema, so Zod works directly). */
export const inputSchema = z.object(argsSchema);

type ArgsType = z.infer<typeof inputSchema>;

export const EXECUTE_POWERSHELL_DESCRIPTION = `Execute PowerShell (pwsh 7.4+) commands on Windows.

Tool semantics:
- PowerShell 7.4+ only (pwsh). This is not Bash: no GNU flags, no Unix aliases (use Get-ChildItem/Get-Content/Remove-Item, not ls/cat/rm).
- A fixed wrapper runs via -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand (Base64 UTF-16LE); the command text itself is sent on stdin, so quoting and Unicode text (including CJK/emoji) survive verbatim and never appear in argv. No shell layer re-interprets it.
- Fail-fast is active: $ErrorActionPreference='Stop' and $PSNativeCommandUseErrorActionPreference=$true (7.4+). A native command failing under fail-fast propagates its real exit code; a terminating PowerShell error reports 1; exit N reports N. If a native failure is handled (e.g. $PSNativeCommandUseErrorActionPreference=$false) and the script then succeeds, the report is 0. Add exit $LASTEXITCODE after handled native failures to keep a specific code. Output is UTF-8 plain text (no CLIXML).
- Before execution the command is parsed in the same pwsh process with the PowerShell AST ([System.Management.Automation.Language.Parser]::ParseInput never evaluates the script) and blocked if it assigns to a read-only automatic variable ($HOME, $PID, $Host, $Args, $Input), runs a disk-level cmdlet (Format-Volume, Clear-Disk, ...), or runs a destructive cmdlet or alias (e.g. Remove-Item, ri, del, rm, including Set-Alias/&-indirection defined in the same script) combined with a suppressed -ErrorAction, against paths outside the resolved workdir (resolved against the live tracked location, incl. junctions and provider paths), or with statically unresolvable path arguments. Dynamic execution (Invoke-Expression of variables, cmd/bash/wsl with destructive args, .NET File::Delete) is blocked fail-closed.
- workdir must resolve inside the session boundary; out-of-boundary paths trigger an external_directory permission prompt.
- timeout_ms (default 120000, 0 disables) terminates the whole process tree on expiry.

Params: command (required PowerShell script), description (required), timeout_ms, workdir.`;

export interface ExecutePowerShellToolOptions {
  approvals: ExternalDirectoryApprovals;
  /** When set, commands run in pooled persistent pwsh processes instead of one-shot spawns. */
  pool?: PowerShellSessionPool;
  /** Explicit pwsh binary path (overrides EXECUTE_POWERSHELL_EXE and PATH lookup). */
  powershellPath?: string;
  /** AST pre-check on every command. Defaults to true. */
  astValidation?: boolean;
}

/**
 * Builds the V2 tool definition for `execute_powershell`.
 *
 * The tool closes over the plugin context because V2 executors only receive the
 * call context (session, agent, message, call ID and abort signal); permission
 * checks and session lookups go through the plugin context.
 */
export function createExecutePowerShellTool(
  ctx: PluginContext,
  options: ExecutePowerShellToolOptions
) {
  return {
    name: "execute_powershell",
    description: EXECUTE_POWERSHELL_DESCRIPTION,
    input: inputSchema,
    async execute(args: ArgsType, context: ToolExecContext) {
      // Resolve the session boundary first: if the session's directory cannot be
      // determined the call must fail before anything is prompted or spawned.
      const boundary = await resolveSessionBoundary(ctx, context);
      const allowedRoots = buildAllowedRoots(boundary.directory, boundary.worktree);

      await assertExecutePowerShellPermission(ctx, context, args.command);

      const resolvedWorkdir = resolveWorkdir(boundary.directory, args.workdir);
      const commandDirectories = extractPowerShellCommandDirectories(
        args.command,
        resolvedWorkdir
      );
      await assertExternalDirectories(
        ctx,
        context,
        [resolvedWorkdir, ...commandDirectories],
        allowedRoots,
        { projectKey: boundary.projectKey, approvals: options.approvals }
      );

      const timeoutMs = args.timeout_ms ?? 120000;
      const { signal, getEndedBy, dispose } = createTerminationSignal(
        context.signal,
        timeoutMs
      );
      const startTime = Date.now();
      let exitCode = 0;
      let shell = "unknown";
      let version: string | undefined;
      const mode: "oneshot" | "persistent" = options.pool ? "persistent" : "oneshot";
      let proc: ReturnType<typeof spawnPowerShell> | undefined;
      let terminationPromise: Promise<void> | undefined;

      const requestTermination = () => {
        if (!proc?.pid || terminationPromise) return;
        terminationPromise = terminateProcessTree(proc.pid).catch(() => {});
      };

      try {
        const exe = resolvePowerShellExecutable({ path: options.powershellPath });
        shell = exe.kind;
        // The version probe is the only auxiliary spawn, and it is cached per
        // binary path for the process lifetime (not per command).
        version = (await assertPowerShellVersion(exe.path)).raw;

        // The AST pre-check runs in-process (no extra spawn): the wrapper
        // parses the command with Parser::ParseInput before executing it and,
        // on violation, emits a marked sentinel and exits 99 without running
        // any user code.
        const validate = options.astValidation !== false;
        const mark = newAstMark();
        const astEnv = {
          [AST_MARK_ENV]: mark,
          [AST_VALIDATE_ENV]: validate ? "1" : "0",
          [AST_CHECK_ENV_WORKDIR]: resolvedWorkdir,
          [AST_CHECK_ENV_ROOTS]: JSON.stringify(allowedRoots),
        };

        let output: string;
        let blocked: AstViolation[] | undefined;
        if (options.pool) {
          const sessionKey = `${context.sessionID}|${resolvedWorkdir}`;
          const result = await options.pool.run(sessionKey, args.command, {
            cwd: resolvedWorkdir,
            termination: { signal, getEndedBy, dispose },
            ast: { allowedRoots, validate },
          });
          output = result.output;
          exitCode = result.exitCode;
          blocked = result.blocked;
        } else {
          proc = spawnPowerShell({
            exePath: exe.path,
            wrapper: oneShotWrapper(),
            input: args.command,
            cwd: resolvedWorkdir,
            signal,
            env: astEnv,
          });

          if (signal.aborted) {
            requestTermination();
          } else {
            signal.addEventListener("abort", requestTermination, { once: true });
          }

          output = await collectCombinedOutput(proc);
          exitCode = await proc.exited;
          const extraction = extractAstBlocked(output, mark);
          if (extraction) {
            output = extraction.stripped;
            blocked = extraction.violations;
          }
        }

        const durationMs = Date.now() - startTime;
        const endedBy = getEndedBy();

        if (blocked) {
          exitCode = -1;
          const metadata: PowerShellMetadata = {
            exitCode,
            endedBy,
            shell,
            version,
            mode,
            resolvedWorkdir,
            timeoutMs,
            durationMs,
          };
          const message =
            "execute_powershell: command blocked by the AST pre-check:\n" +
            formatAstViolations(blocked);
          const truncated = await truncateToolOutput(message);
          if (truncated.truncated) {
            metadata.truncated = true;
            metadata.outputPath = truncated.outputPath;
          }
          return {
            content: truncated.content + formatMetadataFooter(metadata),
            metadata,
          };
        }

        const metadata: PowerShellMetadata = {
          exitCode,
          endedBy,
          shell,
          version,
          mode,
          resolvedWorkdir,
          timeoutMs,
          durationMs,
        };

        const truncated = await truncateToolOutput(output);
        if (truncated.truncated) {
          metadata.truncated = true;
          metadata.outputPath = truncated.outputPath;
        }

        return {
          content: truncated.content + formatMetadataFooter(metadata),
          metadata,
        };
      } catch (error) {
        const durationMs = Date.now() - startTime;
        const endedBy = getEndedBy();
        exitCode = endedBy === "timeout" ? 1 : -1;

        const metadata: PowerShellMetadata = {
          exitCode,
          endedBy,
          shell,
          version,
          mode,
          resolvedWorkdir,
          timeoutMs,
          durationMs,
        };

        const errorOutput = error instanceof Error ? error.message : String(error);
        const truncated = await truncateToolOutput(errorOutput);
        if (truncated.truncated) {
          metadata.truncated = true;
          metadata.outputPath = truncated.outputPath;
        }

        return {
          content: truncated.content + formatMetadataFooter(metadata),
          metadata,
        };
      } finally {
        signal.removeEventListener("abort", requestTermination);
        // Settle the coordinator so a normal exit cannot leave a pending timeout
        // timer that later flips endedBy and aborts an unwatched controller.
        dispose();
        const endedBy = getEndedBy();
        if ((endedBy === "timeout" || endedBy === "abort") && proc?.pid) {
          requestTermination();
          if (terminationPromise) {
            await terminationPromise;
          }
        }
      }
    },
  };
}

export { argsSchema };
