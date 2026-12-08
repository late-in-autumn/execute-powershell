import type { PermissionEvaluation } from "@opencode/plugin/promise/permission";
import type { ExternalDirectoryApprovals } from "./approvals.js";

/**
 * Metadata key that marks an `external_directory` permission check raised by
 * this plugin. The evaluate hook only touches evaluations carrying it, so the
 * plugin never changes permission outcomes for other tools.
 */
export const EXTERNAL_DIRECTORY_METADATA_KEY = "execute_powershell.external_directory";

/** Metadata key carrying the project the approvals are scoped to. */
export const PROJECT_KEY_METADATA_KEY = "execute_powershell.projectKey";

/** Message attached to the prompt when this plugin forces an approval. */
export const EXTERNAL_DIRECTORY_ASK_MESSAGE =
  "execute_powershell wants to access paths outside the session boundary.";

/** Message used when an `always` reply is remembered for the project. */
export const EXTERNAL_DIRECTORY_ASK_MESSAGE_WITH_MEMORY =
  "execute_powershell wants to access paths outside the session boundary. " +
  "Choosing 'always' remembers these paths for this project.";

/** Builds the metadata that marks an `external_directory` assert as ours. */
export function markExternalDirectoryMetadata(
  boundary: readonly string[],
  projectKey?: string
): Record<string, unknown> {
  return {
    [EXTERNAL_DIRECTORY_METADATA_KEY]: true,
    boundary: [...boundary],
    ...(projectKey === undefined
      ? {}
      : { [PROJECT_KEY_METADATA_KEY]: projectKey }),
  };
}

/** Reports whether an evaluation belongs to this plugin's boundary check. */
export function isOwnExternalDirectoryEvaluation(
  event: Pick<PermissionEvaluation, "action" | "metadata">
): boolean {
  return (
    event.action === "external_directory" &&
    event.metadata?.[EXTERNAL_DIRECTORY_METADATA_KEY] === true
  );
}

/**
 * Forces an approval prompt for this plugin's out-of-boundary paths.
 *
 * V2's base policy allows `external_directory`, so without this the boundary
 * check would never prompt. A configured `deny` still blocks, and an existing
 * `ask` is left alone; only a silent `allow` is upgraded.
 *
 * When an approvals store is supplied, resources already approved for the
 * project are left alone, so a user's `always` reply stops re-prompting.
 */
export function createExternalDirectoryAskHook(
  approvals?: ExternalDirectoryApprovals
) {
  return (event: PermissionEvaluation): void => {
    if (!isOwnExternalDirectoryEvaluation(event)) return;

    const projectKey = event.metadata?.[PROJECT_KEY_METADATA_KEY];
    if (
      approvals &&
      typeof projectKey === "string" &&
      approvals.isApproved(projectKey, event.resources)
    ) {
      return;
    }

    if (event.effect !== "allow") return;

    event.effect = "ask";
    event.message = approvals?.enabled
      ? EXTERNAL_DIRECTORY_ASK_MESSAGE_WITH_MEMORY
      : EXTERNAL_DIRECTORY_ASK_MESSAGE;
  };
}
