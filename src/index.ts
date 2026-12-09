import type { Plugin } from "@opencode/plugin";
import { createExecutePowerShellTool } from "./tools/execute_powershell.js";
import { createExternalApprovalsTool } from "./tools/external_approvals_tool.js";
import {
  createExternalDirectoryApprovals,
  watchPermissionEvents,
} from "./tools/approvals.js";
import { createExternalDirectoryAskHook } from "./tools/permission_hook.js";
import { resolvePowerShellExecutable } from "./tools/powershell_exe.js";
import { createPowerShellSessionPool, type PowerShellSessionPool } from "./tools/session_pool.js";

/**
 * Environment variable that enables persistent pwsh sessions when set to
 * "1", "true" or "yes" (unless the `persistentSessions` plugin option says
 * otherwise).
 */
export const PERSISTENT_SESSIONS_ENV = "EXECUTE_POWERSHELL_PERSISTENT_SESSIONS";

function envFlagEnabled(value: unknown): boolean {
  return value === "1" || value === "true" || value === "yes";
}

/**
 * OpenCode V2 plugin that registers the `execute_powershell` tool.
 *
 * V2 loads the default export and expects a definition with an `id` and a
 * `setup` function; tools are registered through a synchronous transform.
 *
 * The permission evaluate hook upgrades this plugin's out-of-boundary
 * `external_directory` checks from a silent allow to an approval prompt, since
 * V2 allows external directories by default. A user's `always` reply is
 * recorded in plugin storage, scoped to the project, and later checks for those
 * paths no longer prompt.
 *
 * Plugin options (all optional):
 * - `powershellPath`: explicit pwsh binary path (overrides the
 *   `EXECUTE_POWERSHELL_EXE` env var and PATH lookup; useful for the Windows
 *   Store App Execution Alias). PowerShell 7.4+ is enforced at runtime.
 * - `persistentSessions`: keep one pooled pwsh process per session+workdir
 *   alive between calls (also via `EXECUTE_POWERSHELL_PERSISTENT_SESSIONS=1`).
 * - `astValidation`: set to false to disable the AST pre-check (default true).
 * - `rememberExternalApprovals`: set to false to prompt for every
 *   out-of-boundary path.
 * - `disableBuiltinShell`: set to true to remove the built-in `shell` tool
 *   (via `editor.remove("shell")` in the tool transform), so all command
 *   execution goes through `execute_powershell` with its AST pre-check.
 *
 * `Plugin.define` is an identity function, so the definition is written inline
 * and `@opencode/plugin` is imported as a type only: this entrypoint has no
 * static runtime dependency on the package.
 */
const definition: Plugin.Plugin = {
  id: "execute-powershell",
  async setup(ctx) {
    const approvals = createExternalDirectoryApprovals(ctx, {
      // Set `"rememberExternalApprovals": false` in the plugin options to prompt
      // for every out-of-boundary path.
      enabled: ctx.options?.rememberExternalApprovals !== false,
    });

    const events = new AbortController();
    watchPermissionEvents(ctx, approvals, events.signal);

    await ctx.permission.hook("evaluate", createExternalDirectoryAskHook(approvals));

    const powershellPath =
      typeof ctx.options?.powershellPath === "string"
        ? ctx.options.powershellPath
        : undefined;

    const persistentSessions =
      ctx.options?.persistentSessions === true ||
      (ctx.options?.persistentSessions !== false &&
        envFlagEnabled(process.env[PERSISTENT_SESSIONS_ENV]));

    let pool: PowerShellSessionPool | undefined;
    if (persistentSessions) {
      pool = createPowerShellSessionPool({
        getExePath: () => resolvePowerShellExecutable({ path: powershellPath }).path,
      });
    }

    const disableBuiltinShell = ctx.options?.disableBuiltinShell === true;

    await ctx.tool.transform((editor) => {
      // Remove the built-in shell tool by its effective tool name so every
      // command runs through execute_powershell (with the AST pre-check).
      // Removing a missing name is a no-op, so this is safe across versions.
      if (disableBuiltinShell) editor.remove("shell");
      editor.add(
        createExecutePowerShellTool(ctx, {
          approvals,
          pool,
          powershellPath,
          astValidation: ctx.options?.astValidation !== false,
        })
      );
      editor.add(createExternalApprovalsTool(ctx, approvals));
    });

    return () => {
      events.abort();
      void pool?.dispose();
    };
  },
};

export const ExecutePowerShellPlugin = definition;

export default definition;
