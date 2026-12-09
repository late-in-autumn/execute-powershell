import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Strict semver (semver.org): `major.minor.patch[-prerelease][+build]`.
 * Numeric identifiers may not carry leading zeros, and prerelease identifiers
 * are either numeric or contain at least one non-digit.
 */
export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
  build?: string;
}

export type BumpLevel = "major" | "minor" | "patch";

export function parseSemver(version: string): Semver {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) throw new Error(`Not a valid semver version: "${version}"`);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] ? { prerelease: match[4] } : {}),
    ...(match[5] ? { build: match[5] } : {}),
  };
}

export function formatSemver(version: Semver): string {
  let text = `${version.major}.${version.minor}.${version.patch}`;
  if (version.prerelease) text += `-${version.prerelease}`;
  if (version.build) text += `+${version.build}`;
  return text;
}

/** semver.org precedence: numeric identifiers rank below alphanumeric ones. */
function comparePrerelease(a: string, b: string): number {
  const left = a.split(".");
  const right = b.split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i];
    const y = right[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** Returns a negative number when `a` precedes `b`, 0 when equal, positive otherwise. */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  // A version without a prerelease outranks one with it.
  if (!left.prerelease && !right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

/**
 * Standard semver bump. A prerelease graduates to its release on `patch`
 * (1.2.3-beta.1 -> 1.2.3); `minor`/`major` reset the lower fields.
 */
export function bumpSemver(current: string, level: BumpLevel): string {
  const version = parseSemver(current);
  if (level === "major") {
    return formatSemver({ major: version.major + 1, minor: 0, patch: 0 });
  }
  if (level === "minor") {
    return formatSemver({ major: version.major, minor: version.minor + 1, patch: 0 });
  }
  if (version.prerelease) {
    return formatSemver({ major: version.major, minor: version.minor, patch: version.patch });
  }
  return formatSemver({
    major: version.major,
    minor: version.minor,
    patch: version.patch + 1,
  });
}

/**
 * Independent precedence oracle: `Bun.semver.order(a, b)`, or null when the
 * runtime does not provide it. It is deliberately *not* the source of truth —
 * Bun's engine is lenient (`1.2` orders as a version, `v1.2.0` equals
 * `1.2.0`), while {@link parseSemver} stays strict.
 */
export type SemverOrderOracle = ((a: string, b: string) => number) | null;

function bunOrderOracle(): SemverOrderOracle {
  const bun = (
    globalThis as { Bun?: { semver?: { order?: (a: string, b: string) => number } } }
  ).Bun;
  const order = bun?.semver?.order;
  if (typeof order !== "function") return null;
  const semver = bun!.semver!;
  return (a, b) => order.call(semver, a, b);
}

/**
 * Cross-checks the regex precedence logic against an independent semver engine
 * and fails closed on disagreement, so a parser bug cannot silently produce a
 * bad release version.
 *
 * Returns the oracle's ordering, or null when no oracle is available.
 * `Bun.semver.satisfies` is intentionally unused: range satisfaction excludes
 * prereleases (`1.1.1-rc.1` does not satisfy `>1.1.0`), so it cannot gate
 * prerelease targets.
 */
export function crossCheckSemverOrder(
  current: string,
  target: string,
  oracle: SemverOrderOracle = bunOrderOracle()
): number | null {
  if (!oracle) return null;
  let result: number;
  try {
    result = oracle(current, target);
  } catch (error) {
    throw new Error(
      `semver cross-check failed: the oracle rejected "${current}" / "${target}" (${
        error instanceof Error ? error.message : String(error)
      })`
    );
  }
  const ours = compareSemver(current, target);
  if (Math.sign(result) !== Math.sign(ours)) {
    throw new Error(
      `semver cross-check disagreement for ${current} vs ${target}: ` +
        `regex says ${ours}, oracle says ${result}`
    );
  }
  return result;
}

export interface ResolveOptions {
  /** Set to false to skip the {@link crossCheckSemverOrder} oracle. */
  crossCheck?: boolean;
  /** Injectable oracle for tests; defaults to `Bun.semver.order` when present. */
  oracle?: SemverOrderOracle;
}

/**
 * Resolves the target version from a bump level (`major`/`minor`/`patch`) or an
 * explicit version. Explicit versions must be strictly greater than the
 * current one — this tool only ever moves forward.
 */
export function resolveTargetVersion(
  current: string,
  arg: string,
  options: ResolveOptions = {}
): string {
  const level = arg.trim().toLowerCase();
  const target =
    level === "major" || level === "minor" || level === "patch"
      ? bumpSemver(current, level)
      : formatSemver(parseSemver(arg));
  if (compareSemver(target, current) <= 0) {
    throw new Error(`Target version ${target} must be greater than the current ${current}`);
  }
  if (options.crossCheck !== false) {
    crossCheckSemverOrder(current, target, "oracle" in options ? options.oracle : undefined);
  }
  return target;
}

/**
 * Rewrites the top-level `"version"` field in place so the rest of the
 * manifest (key order, indentation, trailing newline) is preserved byte for byte.
 */
export function updatePackageJsonText(text: string, target: string): string {
  const pattern = /("version"\s*:\s*")([^"]*)(")/;
  if (!pattern.test(text)) throw new Error('package.json has no "version" field');
  return text.replace(pattern, `$1${target}$3`);
}

/** Replaces `<name>@<current>` install pins (README snippets) with the new version. */
export function updateInstallPins(
  text: string,
  packageName: string,
  current: string,
  target: string
): { text: string; count: number } {
  const needle = `${packageName}@${current}`;
  const count = text.split(needle).length - 1;
  return { text: text.split(needle).join(`${packageName}@${target}`), count };
}

export interface BumpPlan {
  packageName: string;
  current: string;
  target: string;
  packageJson: { path: string; text: string };
  readme: { path: string; text: string; pins: number } | null;
}

export function planBump(options: {
  rootDir: string;
  arg: string;
  readFile: (path: string) => string;
}): BumpPlan {
  const packageJsonPath = resolve(options.rootDir, "package.json");
  const packageJsonText = options.readFile(packageJsonPath);
  const manifest = JSON.parse(packageJsonText) as { name?: unknown; version?: unknown };
  if (typeof manifest.name !== "string" || typeof manifest.version !== "string") {
    throw new Error("package.json must declare string `name` and `version` fields");
  }

  const target = resolveTargetVersion(manifest.version, options.arg);
  const updatedManifest = updatePackageJsonText(packageJsonText, target);
  const parsedUpdated = JSON.parse(updatedManifest) as { version?: unknown };
  if (parsedUpdated.version !== target) {
    throw new Error(`failed to update package.json version to ${target}`);
  }

  const readmePath = resolve(options.rootDir, "README.md");
  let readme: BumpPlan["readme"] = null;
  let readmeText: string | null = null;
  try {
    readmeText = options.readFile(readmePath);
  } catch {
    readmeText = null;
  }
  if (readmeText !== null) {
    const updated = updateInstallPins(readmeText, manifest.name, manifest.version, target);
    if (updated.count > 0) {
      readme = { path: readmePath, text: updated.text, pins: updated.count };
    }
  }

  return {
    packageName: manifest.name,
    current: manifest.version,
    target,
    packageJson: { path: packageJsonPath, text: updatedManifest },
    readme,
  };
}

const USAGE = `Usage: bun run bump <major|minor|patch|x.y.z> [--dry-run]

Bumps the package.json version (and any "<name>@<version>" install pins in
README.md). No git commit or tag is created — review the diff, then commit.`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = argv.filter((a) => a !== "--dry-run");
  const dryRun = argv.includes("--dry-run");
  const [arg] = args;
  if (!arg || arg.startsWith("-")) {
    console.error(USAGE);
    process.exit(1);
  }

  try {
    const plan = planBump({
      rootDir: resolve(import.meta.dir, ".."),
      arg,
      readFile: (path) => readFileSync(path, "utf-8"),
    });

    console.log(`${plan.packageName}: ${plan.current} -> ${plan.target}`);
    console.log(`  package.json  ${plan.packageJson.path}`);
    if (plan.readme) {
      console.log(`  README.md     ${plan.readme.path} (${plan.readme.pins} install pin(s))`);
    }

    if (dryRun) {
      console.log("dry run: no files written");
      return;
    }

    writeFileSync(plan.packageJson.path, plan.packageJson.text);
    if (plan.readme) writeFileSync(plan.readme.path, plan.readme.text);
    console.log(`✓ bumped to ${plan.target} (uncommitted — review with git diff)`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
