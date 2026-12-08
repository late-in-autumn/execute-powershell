import { z } from "zod";
import type { ExternalDirectoryApprovals } from "./approvals.js";
import { resolveSessionBoundary, type PluginContext, type ToolExecContext } from "./runtime.js";

const inputSchema = z.object({
  action: z.enum(["list", "clear"]),
  glob: z.string().optional(),
});

/**
 * Builds the companion tool that lists or revokes this project's remembered
 * external-directory approvals.
 *
 * Clearing only ever reduces access, so it is safe for the model to call; it
 * still asks permission so a project can gate the tool.
 */
export function createExternalApprovalsTool(
  ctx: PluginContext,
  approvals: ExternalDirectoryApprovals
) {
  return {
    name: "powershell_external_approvals",
    description:
      "List or clear the external directory paths this project has approved for execute_powershell.",
    input: inputSchema,
    async execute(args: z.infer<typeof inputSchema>, context: ToolExecContext) {
      const boundary = await resolveSessionBoundary(ctx, context);

      await ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        action: "powershell_external_approvals",
        resources: [args.action],
        save: [`${args.action} *`],
        metadata: {},
        source: { type: "tool", messageID: context.messageID, id: context.id },
      });

      if (args.action === "list") {
        const globs = await approvals.list(boundary.projectKey);
        return {
          content:
            globs.length > 0
              ? globs.join("\n")
              : "No external directories are approved for this project.",
          metadata: { projectKey: boundary.projectKey, count: globs.length },
        };
      }

      await approvals.clear(boundary.projectKey, args.glob);

      return {
        content:
          args.glob === undefined
            ? "Cleared all external directory approvals for this project."
            : `Removed the approval for ${args.glob}.`,
        metadata: { projectKey: boundary.projectKey, cleared: args.glob ?? "*" },
      };
    },
  };
}
