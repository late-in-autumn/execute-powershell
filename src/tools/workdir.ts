import path from "path";
import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import type { PluginContext, ToolExecContext } from "./runtime.js";
import type { ExternalDirectoryApprovals } from "./approvals.js";
import { markExternalDirectoryMetadata } from "./permission_hook.js";

/**
 * Collects the resolved paths that fall outside the allowed boundary.
 *
 * Paths are normalized and deduplicated; an empty result means no
 * `external_directory` check is needed.
 */
/**
 * Best-effort physical resolution: follows junctions/symlinks for paths that
 * exist, so a link inside the boundary that points outside is seen as
 * external. Falls back to the lexical path when the target does not exist or
 * cannot be resolved.
 */
export function realpathBestEffort(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function findExternalDirectories(
  resolvedPaths: readonly string[],
  allowedRoots: readonly string[]
): string[] {
  const externalDirs = new Set<string>();

  for (const p of resolvedPaths) {
    const normalized = path.normalize(realpathBestEffort(p));
    if (!isWithinBoundary(normalized, allowedRoots)) {
      externalDirs.add(normalized);
    }
  }

  return Array.from(externalDirs);
}

/** Builds the recursive globs OpenCode matches `external_directory` rules against. */
export function toExternalDirectoryGlobs(dirs: readonly string[]): string[] {
  return dirs.map((dir) => dir.replace(/\\/g, "/") + "/**");
}

const PATH_AWARE_COMMANDS = new Set([
  "cd",
  "chdir",
  "set-location",
  "sl",
  "push-location",
  "pushd",
  "remove-item",
  "ri",
  "rm",
  "del",
  "erase",
  "copy-item",
  "copy",
  "cp",
  "cpi",
  "move-item",
  "move",
  "mv",
  "mi",
  "new-item",
  "ni",
  "mkdir",
  "md",
  "get-content",
  "gc",
  "cat",
  "type",
  "set-content",
  "sc",
  "add-content",
  "ac",
  "out-file",
  "get-childitem",
  "gci",
  "ls",
  "dir",
]);

const PATH_VALUE_PARAMS = new Set([
  "path",
  "literalpath",
  "destination",
  "source",
  "filepath",
  "outfilepath",
]);

const NO_VALUE_SWITCHES = new Set([
  "recurse",
  "force",
  "name",
  "file",
  "directory",
]);

type ParameterExpectation = "none" | "path" | "skip";

/**
 * Asks for external_directory permission for one or more resolved paths.
 *
 * All paths are normalized and deduplicated before the permission check.
 * Only paths outside the allowed boundary trigger a permission prompt.
 *
 * The assert carries metadata that marks it as this plugin's boundary check, so
 * the evaluate hook can force an approval prompt: V2 allows external
 * directories by default, which would otherwise make this check inert. When a
 * `projectKey` is supplied it travels in the same metadata, letting the
 * permission event watcher record an `always` reply against that project.
 *
 * No `save` patterns are passed. The engine's saved rules apply to every tool's
 * `external_directory` checks, while this plugin's approvals are scoped to its
 * own boundary checks and are stored per project instead.
 *
 * @param ctx - The plugin context
 * @param context - The tool execution context
 * @param resolvedPaths - Absolute, normalized paths the command may touch
 * @param allowedRoots - Boundary roots that do not require permission
 * @param options - Project scope and approvals store for durable approvals
 */
export async function assertExternalDirectories(
  ctx: PluginContext,
  context: ToolExecContext,
  resolvedPaths: string[],
  allowedRoots: string[],
  options: { projectKey?: string; approvals?: ExternalDirectoryApprovals } = {}
): Promise<void> {
  const externalDirs = findExternalDirectories(resolvedPaths, allowedRoots);
  if (externalDirs.length === 0) return;

  const globPatterns = toExternalDirectoryGlobs(externalDirs);

  if (options.approvals && options.projectKey) {
    // Load before asserting so the evaluate hook sees stored approvals.
    await options.approvals.load(options.projectKey);
  }

  await ctx.permission.assert({
    sessionID: context.sessionID,
    agent: context.agent,
    action: "external_directory",
    resources: globPatterns,
    metadata: markExternalDirectoryMetadata(allowedRoots, options.projectKey),
    source: { type: "tool", messageID: context.messageID, id: context.id },
  });
}

/**
 * Extract path-like directory targets from PowerShell command text.
 *
 * This mirrors OpenCode's bash behavior: best-effort extraction for path-aware
 * commands so external_directory can be enforced for command arguments, not just workdir.
 */
const LOCATION_COMMANDS = new Set([
  "cd",
  "chdir",
  "set-location",
  "sl",
  "push-location",
  "pushd",
]);

export function extractPowerShellCommandDirectories(
  command: string,
  cwd: string
): string[] {
  const tokens = tokenizePowerShell(command);
  const segments = splitCommandSegments(tokens);
  const result = new Set<string>();
  // Track the current directory across segments so that
  // `Set-Location C:\Windows; Get-Content .\x` resolves `.\x` against
  // C:\Windows, not against the spawn workdir.
  let current = cwd;

  for (const segment of segments) {
    const commandInfo = parseSegment(segment);
    if (!commandInfo) continue;

    const { commandName, args } = commandInfo;
    if (!PATH_AWARE_COMMANDS.has(commandName)) continue;

    let expectation: ParameterExpectation = "none";
    let firstPathArg: string | null = null;
    for (const arg of args) {
      const stripped = stripOuterQuotes(arg);
      if (!stripped) continue;

      if (expectation === "path") {
        const resolved = resolvePathLike(current, stripped);
        if (resolved) {
          result.add(resolveDirectoryTarget(resolved));
          if (firstPathArg === null) firstPathArg = resolved;
        }
        expectation = "none";
        continue;
      }

      if (expectation === "skip") {
        expectation = "none";
        continue;
      }

      if (stripped.startsWith("-")) {
        const inlinePath = parseInlinePathParameter(stripped);
        if (inlinePath) {
          const resolved = resolvePathLike(current, inlinePath);
          if (resolved) {
            result.add(resolveDirectoryTarget(resolved));
            if (firstPathArg === null) firstPathArg = resolved;
          }
          expectation = "none";
          continue;
        }

        const param = stripped.replace(/^-+/, "").toLowerCase();
        if (PATH_VALUE_PARAMS.has(param)) {
          expectation = "path";
        } else if (NO_VALUE_SWITCHES.has(param) || param.includes(":")) {
          expectation = "none";
        } else {
          expectation = "skip";
        }
        continue;
      }

      const resolved = resolvePathLike(current, stripped);
      if (resolved) {
        result.add(resolveDirectoryTarget(resolved));
        if (firstPathArg === null) firstPathArg = resolved;
      }
    }

    // Location-changing commands update the tracked cwd for later segments.
    if (LOCATION_COMMANDS.has(commandName) && firstPathArg) {
      current = firstPathArg;
    }
  }

  return Array.from(result);
}

function tokenizePowerShell(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const char = command[i];

    if (quote) {
      current += char;

      if (char === quote) {
        if (quote === "'" && command[i + 1] === "'") {
          current += command[++i];
          continue;
        }
        if (quote === '"' && command[i - 1] === "`") {
          continue;
        }
        quote = null;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    if (char === "|" || char === ";") {
      if (current) {
        tokens.push(current);
        current = "";
      }
      tokens.push(char);
      continue;
    }

    current += char;
  }

  if (current) tokens.push(current);
  return tokens;
}

function splitCommandSegments(tokens: string[]): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];

  for (const token of tokens) {
    if (token === "|" || token === ";") {
      if (current.length > 0) segments.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }

  if (current.length > 0) segments.push(current);
  return segments;
}

function parseSegment(segment: string[]): { commandName: string; args: string[] } | null {
  const working = [...segment];
  while (working.length > 0 && (working[0] === "&" || working[0] === ".")) {
    working.shift();
  }
  if (working.length === 0) return null;

  const commandName = stripOuterQuotes(working[0]).toLowerCase();
  if (!commandName) return null;

  return {
    commandName,
    args: working.slice(1),
  };
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
      return trimmed.slice(1, -1);
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseInlinePathParameter(token: string): string | null {
  const normalized = token.replace(/^-+/, "");
  const separatorIndex = normalized.indexOf(":");
  if (separatorIndex <= 0) return null;

  const paramName = normalized.slice(0, separatorIndex).toLowerCase();
  const value = normalized.slice(separatorIndex + 1);
  if (!PATH_VALUE_PARAMS.has(paramName)) return null;

  const stripped = stripOuterQuotes(value);
  return stripped.length > 0 ? stripped : null;
}

function resolvePathLike(cwd: string, value: string): string | null {
  if (!value) return null;
  if (value.startsWith("http://") || value.startsWith("https://")) return null;

  if (value === "~") {
    return os.homedir();
  }

  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.resolve(os.homedir(), value.slice(2));
  }

  if (/^\$home$/i.test(value)) {
    return os.homedir();
  }

  if (/^\$home[\\/]/i.test(value)) {
    return path.resolve(os.homedir(), value.slice(6));
  }

  if (value.startsWith("$")) return null;

  // Skip PowerShell provider paths like HKLM:\, Env:\ etc.
  if (/^[A-Za-z]{2,}:[\\/]/.test(value)) return null;

  if (isAbsolutePathLike(value)) {
    return path.normalize(value);
  }

  return path.resolve(cwd, value);
}

function isAbsolutePathLike(value: string): boolean {
  return (
    path.isAbsolute(value) ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("\\\\")
  );
}

function resolveDirectoryTarget(resolvedPath: string): string {
  try {
    const stats = statSync(resolvedPath);
    if (stats.isDirectory()) return path.normalize(resolvedPath);
    return path.dirname(resolvedPath);
  } catch {
    // Fall back to heuristic for non-existent paths.
  }

  if (resolvedPath.endsWith(path.sep)) return path.normalize(resolvedPath);
  if (path.extname(path.basename(resolvedPath))) {
    return path.dirname(resolvedPath);
  }
  return path.normalize(resolvedPath);
}

/**
 * Resolves a workdir argument to an absolute path.
 *
 * Rules:
 * 1. If workdirArg is omitted, uses '.' semantics (resolves to contextDirectory)
 * 2. If workdirArg is absolute, returns it normalized
 * 3. If workdirArg is relative, resolves it against contextDirectory
 *
 * @param contextDirectory - The base directory from context
 * @param workdirArg - Optional workdir argument (can be relative, absolute, or omitted)
 * @returns The absolute, normalized path
 */
export function resolveWorkdir(
  contextDirectory: string,
  workdirArg?: string
): string {
  const rawWorkdir = workdirArg ?? ".";
  const resolved =
    path.isAbsolute(rawWorkdir)
      ? path.normalize(rawWorkdir)
      : path.resolve(contextDirectory, rawWorkdir);
  // Resolve junctions/symlinks where possible so a workdir that is a link
  // pointing outside the project is seen (and prompted for) as external.
  return realpathBestEffort(resolved);
}

/**
 * Checks if a resolved path is within the allowed boundary roots.
 *
 * A path is considered "within boundary" if:
 * - It exactly matches an allowed root
 * - It starts with an allowed root path + path separator
 * - The root is "/" (Unix root allows all paths)
 *
 * @param resolvedPath - The absolute, normalized path to check
 * @param allowedRoots - Array of allowed root paths (should be absolute and normalized)
 * @returns true if the path is within any of the allowed roots
 */
export function isWithinBoundary(
  resolvedPath: string,
  allowedRoots: readonly string[]
): boolean {
  // Windows filesystems are case-insensitive; compare accordingly there.
  const ci = process.platform === "win32";
  const normalizeForCompare = (p: string) => {
    const n = path.normalize(p);
    return ci ? n.toLowerCase() : n;
  };
  const normalizedPath = normalizeForCompare(resolvedPath);
  return allowedRoots.some((root) => {
    const normalizedRoot = normalizeForCompare(root);

    // Exact match
    if (normalizedPath === normalizedRoot) {
      return true;
    }

    // Root "/" allows everything on Unix
    if (path.normalize(root) === "/") {
      return true;
    }

    // Ensure root has trailing separator for proper prefix check
    const rootWithSep = normalizedRoot.endsWith(path.sep)
      ? normalizedRoot
      : normalizedRoot + path.sep;

    return normalizedPath.startsWith(rootWithSep);
  });
}

/**
 * Reports whether a path is a filesystem or drive root (`/`, `C:\`, a UNC share root).
 *
 * Such a root must never be treated as an internal boundary root: it would make
 * every path on that volume internal and render the check vacuous.
 */
export function isFilesystemRoot(candidate: string): boolean {
  const normalized = path.normalize(candidate);
  return path.parse(normalized).root === normalized;
}

/**
 * Builds the list of allowed boundary roots for a tool call.
 *
 * Roots come from the **session** only: its active directory and, when it can
 * be detected, its project worktree root. The plugin instance's own location is
 * deliberately excluded — it is not necessarily where the session lives.
 *
 * Filesystem and drive roots are dropped, mirroring V1's refusal to treat a
 * root worktree (`/`) as internal.
 *
 * @param sessionDirectory - The session's active directory
 * @param worktree - The session's project worktree root, if known
 * @returns Array of allowed root paths (absolute, normalized)
 */
export function buildAllowedRoots(
  sessionDirectory: string,
  worktree?: string
): string[] {
  const roots: string[] = [];

  for (const candidate of [sessionDirectory, worktree]) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;

    const normalized = path.normalize(realpathBestEffort(candidate));
    if (isFilesystemRoot(normalized)) continue;
    if (!roots.includes(normalized)) roots.push(normalized);
  }

  return roots;
}
