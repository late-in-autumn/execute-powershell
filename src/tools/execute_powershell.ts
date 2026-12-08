import { z } from "zod";
import { assertExecutePowerShellPermission } from "./permissions.js";
import {
  assertExternalDirectories,
  buildAllowedRoots,
  extractPowerShellCommandDirectories,
  resolveWorkdir,
} from "./workdir.js";
import { formatMetadataFooter, type PowerShellMetadata } from "./metadata.js";
import { resolvePowerShellExecutable } from "./powershell_exe.js";
import { spawnPowerShell, createTerminationSignal, terminateProcessTree } from "./process.js";
import { collectCombinedOutput } from "./output.js";
import { truncateToolOutput } from "./truncation.js";
import {
  resolveSessionBoundary,
  type PluginContext,
  type ToolExecContext,
} from "./runtime.js";
import type { ExternalDirectoryApprovals } from "./approvals.js";

const argsSchema = {
  command: z.string().min(1),
  description: z.string(),
  timeout_ms: z.number().int().min(0).default(120000),
  workdir: z.string().optional(),
} as const;

/** V2 tool input schema (a Standard Schema, so Zod works directly). */
export const inputSchema = z.object(argsSchema);

type ArgsType = z.infer<typeof inputSchema>;

export const EXECUTE_POWERSHELL_DESCRIPTION = "Execute PowerShell commands on Windows";

/**
 * Builds the V2 tool definition for `execute_powershell`.
 *
 * The tool closes over the plugin context because V2 executors only receive the
 * call context (session, agent, message, call ID and abort signal); permission
 * checks and session lookups go through the plugin context.
 */
export function createExecutePowerShellTool(
  ctx: PluginContext,
  options: { approvals: ExternalDirectoryApprovals }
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
      let proc: ReturnType<typeof spawnPowerShell> | undefined;
      let terminationPromise: Promise<void> | undefined;

      const requestTermination = () => {
        if (!proc?.pid || terminationPromise) return;
        terminationPromise = terminateProcessTree(proc.pid).catch(() => {});
      };

      try {
        const exe = resolvePowerShellExecutable();
        shell = exe.kind;

        proc = spawnPowerShell({
          exePath: exe.path,
          command: args.command,
          cwd: resolvedWorkdir,
          signal,
        });

        if (signal.aborted) {
          requestTermination();
        } else {
          signal.addEventListener("abort", requestTermination, { once: true });
        }

        const output = await collectCombinedOutput(proc);
        exitCode = await proc.exited;
        const durationMs = Date.now() - startTime;
        const endedBy = getEndedBy();

        const metadata: PowerShellMetadata = {
          exitCode,
          endedBy,
          shell,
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
