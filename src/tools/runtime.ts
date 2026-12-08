import { existsSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { isFilesystemRoot } from "./workdir.js";
import { createToolError } from "./tool_error.js";

/** The V2 plugin context handed to `setup`. */
export type PluginContext = Plugin.Context;

/** The context a V2 Promise tool executor receives. */
export type ToolExecContext = ToolContext;

/** The directories a tool call may use without an external_directory prompt. */
export interface SessionBoundary {
  /** The session's active directory. */
  directory: string;
  /** The session's project worktree root, when one can be detected. */
  worktree?: string;
  /** Scope for durable approvals: the project ID, or the directory as fallback. */
  projectKey: string;
}

/**
 * Resolves the boundary for a tool call from the **session**, never from the
 * plugin instance's own location.
 *
 * V1 exposed `context.directory` and `context.worktree` per tool call. V2 tool
 * contexts only carry `sessionID`, and `ctx.location` describes where this
 * plugin instance loaded — which is not necessarily the session's location
 * (worktree sessions, service-root instances). Using `ctx.location` would widen
 * the boundary to directories the session does not own.
 *
 * This fails closed: if the session cannot be read, or has no directory, the
 * call rejects instead of running in a guessed working directory.
 */
export async function resolveSessionBoundary(
  ctx: PluginContext,
  context: ToolExecContext
): Promise<SessionBoundary> {
  let session:
    | { projectID?: string; location?: { directory?: string } }
    | undefined;

  try {
    session = await ctx.session.get({ sessionID: context.sessionID });
  } catch {
    throw await createToolError(
      `execute_powershell: could not resolve the directory for session ${context.sessionID}. ` +
        "Refusing to run without a known working directory."
    );
  }

  const directory = session?.location?.directory;
  if (typeof directory !== "string" || directory.length === 0) {
    throw await createToolError(
      `execute_powershell: session ${context.sessionID} has no location directory. ` +
        "Refusing to run without a known working directory."
    );
  }

  const projectID = session?.projectID;
  const projectKey =
    typeof projectID === "string" && projectID.length > 0 ? projectID : directory;

  return {
    directory,
    worktree: findWorktreeRoot(directory),
    projectKey,
  };
}

/**
 * Finds the project worktree root for a directory: the nearest ancestor
 * (including the directory itself) that contains a `.git` entry.
 *
 * A filesystem or drive root is never returned, so a stray `.git` at a root
 * cannot make the whole drive internal.
 */
export function findWorktreeRoot(directory: string): string | undefined {
  let current = path.resolve(directory);

  for (;;) {
    if (!isFilesystemRoot(current) && existsSync(path.join(current, ".git"))) {
      return current;
    }

    if (isFilesystemRoot(current)) return undefined;

    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}
