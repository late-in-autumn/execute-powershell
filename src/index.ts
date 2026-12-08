import type { Plugin } from "@opencode/plugin";
import { createExecutePowerShellTool } from "./tools/execute_powershell.js";
import { createExternalApprovalsTool } from "./tools/external_approvals_tool.js";
import {
  createExternalDirectoryApprovals,
  watchPermissionEvents,
} from "./tools/approvals.js";
import { createExternalDirectoryAskHook } from "./tools/permission_hook.js";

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

    await ctx.tool.transform((editor) => {
      editor.add(createExecutePowerShellTool(ctx, { approvals }));
      editor.add(createExternalApprovalsTool(ctx, approvals));
    });

    return () => events.abort();
  },
};

export const ExecutePowerShellPlugin = definition;

export default definition;
