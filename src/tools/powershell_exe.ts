import { encodePowerShellScript } from "./process.js";

/**
 * Environment variable that overrides the pwsh binary path. Useful when
 * `pwsh` is not on PATH but exists at a known location, e.g. the Windows
 * Store App Execution Alias at
 * `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`.
 */
export const POWERSHELL_EXE_ENV = "EXECUTE_POWERSHELL_EXE";

/** Minimum supported PowerShell version (Core). Windows PowerShell 5.1 is not supported. */
export const MINIMUM_POWERSHELL_VERSION = { major: 7, minor: 4 } as const;

export interface PowerShellExecutable {
  kind: "pwsh";
  path: string;
}

export interface PowerShellVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

/**
 * Resolves the PowerShell 7 executable.
 *
 * Precedence: explicit `path` option > `EXECUTE_POWERSHELL_EXE` env var >
 * `pwsh` on PATH. There is deliberately no fallback to `powershell.exe`
 * (Windows PowerShell 5.1): it lacks the 7.4+ semantics this plugin relies on
 * (`$PSNativeCommandUseErrorActionPreference`, `$PSStyle`, AST APIs behave
 * differently), so it is a hard requirement, not a fallback.
 */
export function resolvePowerShellExecutable(
  options: { path?: string; env?: NodeJS.ProcessEnv } = {}
): PowerShellExecutable {
  const env = options.env ?? process.env;
  const override = options.path ?? env[POWERSHELL_EXE_ENV];
  if (typeof override === "string" && override.trim().length > 0) {
    return { kind: "pwsh", path: override.trim() };
  }

  const pwshPath = Bun.which("pwsh");
  if (pwshPath) {
    return { kind: "pwsh", path: pwshPath };
  }

  throw new Error(
    "PowerShell 7.4+ (pwsh) was not found on PATH. Install PowerShell 7.4 or newer " +
      "(https://aka.ms/powershell), or point this plugin at the pwsh binary with the " +
      `\`${POWERSHELL_EXE_ENV}\` environment variable or the \`powershellPath\` plugin option ` +
      "(for example the WindowsApps App Execution Alias). " +
      "Windows PowerShell 5.1 (powershell.exe) is no longer supported."
  );
}

/** One-shot probe script: prints the running PowerShell version, UTF-8 encoded. */
const VERSION_PROBE_SCRIPT =
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
  "[Console]::Out.Write($PSVersionTable.PSVersion.ToString())";

/** Parses a version string like `7.4.6` (possibly with a prerelease suffix). */
export function parsePowerShellVersion(text: string): PowerShellVersion | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: `${match[1]}.${match[2]}.${match[3]}`,
  };
}

export function isAtLeast(
  version: PowerShellVersion,
  major: number,
  minor: number
): boolean {
  if (version.major !== major) return version.major > major;
  return version.minor >= minor;
}

const versionCache = new Map<string, Promise<PowerShellVersion>>();

/** Clears the cached version probes. Intended for tests. */
export function clearPowerShellVersionCache(): void {
  versionCache.clear();
}

/**
 * Runs the version probe against `exePath` once and caches the result per path.
 */
export function probePowerShellVersion(exePath: string): Promise<PowerShellVersion> {
  const cached = versionCache.get(exePath);
  if (cached) return cached;

  const probe = (async () => {
    const proc = Bun.spawn({
      cmd: [
        exePath,
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodePowerShellScript(VERSION_PROBE_SCRIPT),
      ],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    const version = parsePowerShellVersion(stdout);
    if (exitCode !== 0 || !version) {
      throw new Error(
        `Could not determine the PowerShell version of ${exePath} ` +
          `(exit code ${exitCode}): ${stdout.trim()}${stderr.trim()}`.trim()
      );
    }
    return version;
  })();

  versionCache.set(exePath, probe);
  // Do not cache failures: a transient spawn error should not poison the path.
  probe.catch(() => versionCache.delete(exePath));
  return probe;
}

/**
 * Asserts that `exePath` runs PowerShell at least `MINIMUM_POWERSHELL_VERSION`.
 * The probe runs once per path and is cached for the process lifetime.
 */
export async function assertPowerShellVersion(
  exePath: string,
  minimum: { major: number; minor: number } = MINIMUM_POWERSHELL_VERSION
): Promise<PowerShellVersion> {
  const version = await probePowerShellVersion(exePath);
  if (!isAtLeast(version, minimum.major, minimum.minor)) {
    throw new Error(
      `execute_powershell requires PowerShell ${minimum.major}.${minimum.minor} or newer, ` +
        `but ${exePath} reports version ${version.raw}. ` +
        "Upgrade pwsh, or set the `powershellPath` plugin option / " +
        `\`${POWERSHELL_EXE_ENV}\` environment variable to a PowerShell ${minimum.major}.${minimum.minor}+ binary.`
    );
  }
  return version;
}
