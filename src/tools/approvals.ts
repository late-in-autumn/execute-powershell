import type { PluginContext } from "./runtime.js";
import {
  EXTERNAL_DIRECTORY_METADATA_KEY,
  PROJECT_KEY_METADATA_KEY,
} from "./permission_hook.js";

export const APPROVALS_KEY_PREFIX = "external-directory-approvals/";

/** Storage key holding the approved globs for one project. */
export function approvalsStorageKey(projectKey: string): string {
  return `${APPROVALS_KEY_PREFIX}${projectKey}`;
}

function normalizeForMatch(value: string): string {
  const slashed = value.replace(/\\/g, "/");
  return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

/**
 * Reports whether a stored glob covers a requested resource, using V2's
 * whole-value wildcard rules: `*` matches any characters (including `/`),
 * `?` matches exactly one, and matching is case-insensitive on Windows.
 */
export function globCovers(pattern: string, value: string): boolean {
  const escaped = normalizeForMatch(pattern)
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\\\*/g, ".*")
    .replace(/\\\?/g, ".");

  return new RegExp(`^${escaped}$`, "s").test(normalizeForMatch(value));
}

export type PermissionReplyKind = "once" | "always" | "reject";

export interface ExternalDirectoryApprovals {
  /** Whether approvals are recorded and consulted at all. */
  readonly enabled: boolean;
  /** Loads a project's approvals into memory. Must run before `isApproved`. */
  load(projectKey: string): Promise<void>;
  /** True when every resource is covered by a stored approval. */
  isApproved(projectKey: string, resources: readonly string[]): boolean;
  /** Remembers a permission request raised by this plugin. */
  noteRequest(
    requestID: string,
    projectKey: string,
    resources: readonly string[]
  ): void;
  /** Records the globs when the user replied `always`; ignores other replies. */
  noteReply(requestID: string, reply: PermissionReplyKind): Promise<void>;
  list(projectKey: string): Promise<string[]>;
  /** Clears all approvals for a project, or one exact glob. */
  clear(projectKey: string, glob?: string): Promise<void>;
}

const MAX_PENDING_REQUESTS = 256;

export function createExternalDirectoryApprovals(
  ctx: PluginContext,
  options: { enabled?: boolean } = {}
): ExternalDirectoryApprovals {
  const enabled = options.enabled !== false;
  const cache = new Map<string, Set<string>>();
  const pending = new Map<string, { projectKey: string; resources: string[] }>();

  const read = async (projectKey: string): Promise<Set<string>> => {
    const cached = cache.get(projectKey);
    if (cached) return cached;

    let stored: unknown;
    try {
      stored = await ctx.storage.get(approvalsStorageKey(projectKey));
    } catch {
      stored = undefined;
    }

    const globs = new Set<string>(
      Array.isArray(stored)
        ? stored.filter((glob): glob is string => typeof glob === "string")
        : []
    );
    cache.set(projectKey, globs);
    return globs;
  };

  const write = async (projectKey: string, globs: Set<string>): Promise<void> => {
    try {
      await ctx.storage.set(approvalsStorageKey(projectKey), [...globs].sort());
    } catch {
      // Keep the in-memory approval for this process even if storage fails.
    }
  };

  return {
    enabled,

    load: async (projectKey) => {
      await read(projectKey);
    },

    isApproved: (projectKey, resources) => {
      if (!enabled) return false;

      const globs = cache.get(projectKey);
      if (!globs || globs.size === 0) return false;

      const stored = [...globs];
      return resources.every((resource) =>
        stored.some((glob) => globCovers(glob, resource))
      );
    },

    noteRequest: (requestID, projectKey, resources) => {
      if (!enabled) return;

      if (pending.size >= MAX_PENDING_REQUESTS) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }

      pending.set(requestID, { projectKey, resources: [...resources] });
    },

    noteReply: async (requestID, reply) => {
      const entry = pending.get(requestID);
      if (!entry) return;

      pending.delete(requestID);
      if (!enabled || reply !== "always") return;

      const globs = await read(entry.projectKey);
      for (const resource of entry.resources) globs.add(resource);
      await write(entry.projectKey, globs);
    },

    list: async (projectKey) => [...(await read(projectKey))].sort(),

    clear: async (projectKey, glob) => {
      const globs = await read(projectKey);
      if (glob === undefined) globs.clear();
      else globs.delete(glob);
      await write(projectKey, globs);
    },
  };
}

/**
 * Watches permission events so a user's `always` reply becomes a durable,
 * project-scoped approval for this plugin's external-directory checks.
 *
 * `once` and `reject` replies are ignored, so a one-off approval — or an
 * automated one — never becomes permanent.
 */
export function watchPermissionEvents(
  ctx: PluginContext,
  approvals: ExternalDirectoryApprovals,
  signal?: AbortSignal
): void {
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["permission.asked", "permission.replied"],
        signal,
      })) {
        const data = (event as { data?: Record<string, unknown> }).data ?? {};

        if (event.type === "permission.asked") {
          const metadata = data.metadata as Record<string, unknown> | undefined;
          if (metadata?.[EXTERNAL_DIRECTORY_METADATA_KEY] !== true) continue;

          const projectKey = metadata[PROJECT_KEY_METADATA_KEY];
          const resources = data.resources;
          if (
            typeof data.id !== "string" ||
            typeof projectKey !== "string" ||
            !Array.isArray(resources)
          ) {
            continue;
          }

          approvals.noteRequest(
            data.id,
            projectKey,
            resources.filter((r): r is string => typeof r === "string")
          );
          continue;
        }

        if (event.type === "permission.replied") {
          const reply = data.reply;
          if (typeof data.requestID !== "string") continue;
          if (reply !== "once" && reply !== "always" && reply !== "reject") continue;

          await approvals.noteReply(data.requestID, reply);
        }
      }
    } catch {
      // The subscription ended (unload or abort); nothing to clean up.
    }
  })();
}
