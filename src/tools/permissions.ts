import type { PluginContext, ToolExecContext } from "./runtime.js";
import { createToolError } from "./tool_error.js";

/**
 * Asks for permission to execute a PowerShell command.
 *
 * Uses OpenCode's V2 permission engine: `action` and `resources` are matched
 * against the session's rules, and `save` holds the patterns stored when the
 * user chooses to always allow.
 *
 * @param ctx - The plugin context
 * @param context - The tool execution context
 * @param command - The PowerShell command to execute
 */
export async function assertExecutePowerShellPermission(
  ctx: PluginContext,
  context: ToolExecContext,
  command: string
): Promise<void> {
  let save: string[];

  try {
    save = [deriveAlwaysPattern(command)];
  } catch {
    // Fail closed with a model-visible reason rather than a bare throw.
    throw await createToolError(
      "execute_powershell: cannot derive a permission pattern from this command. " +
        "Refusing to run it."
    );
  }

  await ctx.permission.assert({
    sessionID: context.sessionID,
    agent: context.agent,
    action: "execute_powershell",
    resources: [command],
    save,
    metadata: {},
    source: { type: "tool", messageID: context.messageID, id: context.id },
  });
}

/**
 * Derives the always permission pattern from a PowerShell command.
 *
 * Rules:
 * 1. Tokenize by whitespace
 * 2. Skip leading tokens that equal '&' or '.'
 * 3. Return '<prefix> *' from the first remaining token
 */
export function deriveAlwaysPattern(command: string): string {
  // Trim whitespace and split by whitespace
  const tokens = command.trim().split(/\s+/).filter(token => token.length > 0);
   
  // Find the first non-skippable token
  for (const token of tokens) {
    // Skip leading tokens that equal '&' or '.'
    if (token === '&' || token === '.') {
      continue;
    }
    // Return pattern with wildcard
    return `${token} *`;
  }
  
  // Fallback: if no valid token found, throw error (fail-closed security)
  // This prevents over-broad permission patterns from being generated
  throw new Error("Cannot derive permission pattern: no valid command token found");
}
