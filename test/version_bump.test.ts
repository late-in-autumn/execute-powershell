import { describe, it, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  bumpSemver,
  compareSemver,
  crossCheckSemverOrder,
  formatSemver,
  parseSemver,
  planBump,
  resolveTargetVersion,
  updateInstallPins,
  updatePackageJsonText,
} from "../scripts/version-bump";

describe("parseSemver / formatSemver", () => {
  it("parses plain and suffixed versions", () => {
    expect(parseSemver("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseSemver("1.2.3-beta.1")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: "beta.1",
    });
    expect(parseSemver("1.2.3+build.5")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      build: "build.5",
    });
  });

  it("rejects non-semver input", () => {
    for (const bad of ["1.2", "v1.2.3", "1.2.3.4", "", "latest"]) {
      expect(() => parseSemver(bad)).toThrow();
    }
  });

  it("rejects leading zeros in numeric identifiers (strict semver)", () => {
    for (const bad of ["01.2.3", "1.02.3", "1.2.03", "1.2.3-01", "1.2.3-alpha.01"]) {
      expect(() => parseSemver(bad)).toThrow();
    }
    // alphanumeric identifiers may start with zeros
    expect(parseSemver("1.2.3-01a").prerelease).toBe("01a");
    expect(parseSemver("1.2.3-0").prerelease).toBe("0");
  });

  it("round-trips", () => {
    for (const v of ["1.2.3", "0.0.1", "2.0.0-rc.1", "1.0.0+meta"]) {
      expect(formatSemver(parseSemver(v))).toBe(v);
    }
  });
});

describe("bumpSemver", () => {
  it("bumps each level", () => {
    expect(bumpSemver("1.1.0", "patch")).toBe("1.1.1");
    expect(bumpSemver("1.1.0", "minor")).toBe("1.2.0");
    expect(bumpSemver("1.1.0", "major")).toBe("2.0.0");
  });

  it("resets lower fields", () => {
    expect(bumpSemver("1.4.9", "minor")).toBe("1.5.0");
    expect(bumpSemver("1.4.9", "major")).toBe("2.0.0");
  });

  it("graduates a prerelease on patch and drops it on minor/major", () => {
    expect(bumpSemver("1.2.3-beta.1", "patch")).toBe("1.2.3");
    expect(bumpSemver("1.2.3-beta.1", "minor")).toBe("1.3.0");
    expect(bumpSemver("1.2.3-beta.1", "major")).toBe("2.0.0");
  });
});

describe("compareSemver", () => {
  it("orders by precedence", () => {
    expect(compareSemver("1.0.0", "1.0.1")).toBeLessThan(0);
    expect(compareSemver("1.1.0", "1.0.9")).toBeGreaterThan(0);
    expect(compareSemver("2.0.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareSemver("1.2.3", "1.2.3")).toBe(0);
  });

  it("ranks prereleases below their release and orders identifiers", () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0")).toBeLessThan(0);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.2")).toBeLessThan(0);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBeLessThan(0);
    expect(compareSemver("1.0.0-alpha", "1.0.0-alpha.1")).toBeLessThan(0);
  });
});

describe("crossCheckSemverOrder (Bun.semver.order oracle)", () => {
  const pairs: Array<[string, string, number]> = [
    ["1.1.0", "1.2.0", -1],
    ["1.2.0", "1.1.0", 1],
    ["1.2.3", "1.2.3", 0],
    ["1.0.0", "1.0.0-alpha", 1],
    ["1.0.0-alpha", "1.0.0-alpha.1", -1],
    ["1.0.0-alpha.1", "1.0.0-alpha.beta", -1],
    ["1.0.0", "1.0.0+meta", 0],
    ["1.1.0", "1.1.1-rc.1", -1],
  ];

  it("agrees with the regex precedence on every probe", () => {
    for (const [a, b] of pairs) {
      // the real Bun oracle, when available, must not disagree
      expect(() => crossCheckSemverOrder(a, b)).not.toThrow();
      expect(crossCheckSemverOrder(a, b)).toBe(Math.sign(compareSemver(a, b)));
    }
  });

  it("returns null when no oracle is available", () => {
    expect(crossCheckSemverOrder("1.1.0", "1.2.0", null)).toBeNull();
  });

  it("fails closed when the oracle disagrees with the regex", () => {
    // 1.2.0 > 1.1.0, so an oracle claiming the opposite must be rejected
    const lying = () => 1;
    expect(() => crossCheckSemverOrder("1.1.0", "1.2.0", lying)).toThrow(/disagreement/);
  });

  it("fails closed when the oracle rejects a version", () => {
    const throwing = () => {
      throw new Error("Invalid SemVer: nope");
    };
    expect(() => crossCheckSemverOrder("1.1.0", "1.2.0", throwing)).toThrow(/cross-check failed/);
  });
});

describe("resolveTargetVersion", () => {
  it("accepts levels case-insensitively", () => {
    expect(resolveTargetVersion("1.1.0", "Minor")).toBe("1.2.0");
    expect(resolveTargetVersion("1.1.0", " patch ")).toBe("1.1.1");
  });

  it("accepts an explicit greater version", () => {
    expect(resolveTargetVersion("1.1.0", "2.0.0")).toBe("2.0.0");
    expect(resolveTargetVersion("1.1.0", "1.1.1-rc.1")).toBe("1.1.1-rc.1");
  });

  it("rejects equal, lower and malformed explicit versions", () => {
    expect(() => resolveTargetVersion("1.1.0", "1.1.0")).toThrow(/greater/);
    expect(() => resolveTargetVersion("1.1.0", "1.0.9")).toThrow(/greater/);
    expect(() => resolveTargetVersion("1.1.0", "nope")).toThrow(/semver/);
  });

  it("cross-checks against the oracle by default and can be opted out", () => {
    const lying = () => 1; // contradicts 1.2.0 > 1.1.0
    expect(() => resolveTargetVersion("1.1.0", "minor", { oracle: lying })).toThrow(/disagreement/);
    expect(() => resolveTargetVersion("1.1.0", "minor", { crossCheck: false, oracle: lying })).not.toThrow();
    expect(resolveTargetVersion("1.1.0", "minor", { crossCheck: false, oracle: lying })).toBe("1.2.0");
  });
});

describe("updatePackageJsonText", () => {
  it("rewrites only the version value and preserves formatting", () => {
    const text = '{\n  "name": "pkg",\n  "version": "1.1.0",\n  "scripts": {}\n}\n';
    const updated = updatePackageJsonText(text, "1.2.0");
    expect(updated).toBe('{\n  "name": "pkg",\n  "version": "1.2.0",\n  "scripts": {}\n}\n');
    expect(JSON.parse(updated).version).toBe("1.2.0");
  });

  it("throws when no version field exists", () => {
    expect(() => updatePackageJsonText('{ "name": "pkg" }', "1.0.0")).toThrow(/version/);
  });
});

describe("updateInstallPins", () => {
  it("replaces every pin and reports the count", () => {
    const text = 'a "@scope/pkg@1.1.0" b "@scope/pkg@1.1.0" c "@scope/other@1.1.0"';
    const { text: updated, count } = updateInstallPins(text, "@scope/pkg", "1.1.0", "1.2.0");
    expect(count).toBe(2);
    expect(updated).toContain('"@scope/pkg@1.2.0"');
    expect(updated).toContain('"@scope/other@1.1.0"');
    expect(updated).not.toContain("@scope/pkg@1.1.0");
  });

  it("is a no-op when no pins match", () => {
    const { text: updated, count } = updateInstallPins("nothing here", "@scope/pkg", "1.1.0", "1.2.0");
    expect(count).toBe(0);
    expect(updated).toBe("nothing here");
  });
});

describe("planBump", () => {
  function fixture(withReadme: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "ep-bump-"));
    const pkg = '{\n  "name": "@scope/pkg",\n  "version": "1.1.0"\n}\n';
    writeFileSync(join(dir, "package.json"), pkg);
    if (withReadme) {
      writeFileSync(
        join(dir, "README.md"),
        'install "@scope/pkg@1.1.0"\nand "@scope/pkg@1.1.0"\n'
      );
    }
    return dir;
  }

  const readFile = (path: string) => readFileSync(path, "utf-8");

  it("plans the manifest and README pin updates without writing", () => {
    const dir = fixture(true);
    try {
      const plan = planBump({ rootDir: dir, arg: "minor", readFile });
      expect(plan.current).toBe("1.1.0");
      expect(plan.target).toBe("1.2.0");
      expect(JSON.parse(plan.packageJson.text).version).toBe("1.2.0");
      expect(plan.readme?.pins).toBe(2);
      expect(plan.readme?.text).toContain("@scope/pkg@1.2.0");
      // planning must not touch disk
      expect(JSON.parse(readFileSync(plan.packageJson.path, "utf-8")).version).toBe("1.1.0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("omits the README entry when it has no pins or does not exist", () => {
    const withPins = fixture(false);
    try {
      expect(planBump({ rootDir: withPins, arg: "patch", readFile }).readme).toBeNull();
    } finally {
      rmSync(withPins, { recursive: true, force: true });
    }

    const dir = fixture(true);
    try {
      writeFileSync(join(dir, "README.md"), "no pins here\n");
      expect(planBump({ rootDir: dir, arg: "patch", readFile }).readme).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("propagates invalid bump arguments", () => {
    const dir = fixture(false);
    try {
      expect(() => planBump({ rootDir: dir, arg: "banana", readFile })).toThrow(/semver/);
      expect(() => planBump({ rootDir: dir, arg: "1.0.0", readFile })).toThrow(/greater/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a manifest without name/version", () => {
    const dir = mkdtempSync(join(tmpdir(), "ep-bump-"));
    try {
      writeFileSync(join(dir, "package.json"), '{ "name": "pkg" }\n');
      expect(() => planBump({ rootDir: dir, arg: "patch", readFile })).toThrow(/name.*version/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bump target wiring", () => {
  it("is exposed as a package.json script and backed by bin/version-bump.ts", () => {
    const root = resolve(import.meta.dir, "..");
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf-8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.bump).toBe("bun run bin/version-bump.ts");
    expect(readFileSync(resolve(root, "bin/version-bump.ts"), "utf-8")).toContain(
      "../scripts/version-bump"
    );
  });

  it("keeps every README install pin in sync with package.json", () => {
    const root = resolve(import.meta.dir, "..");
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf-8")) as {
      name: string;
      version: string;
    };
    const readme = readFileSync(resolve(root, "README.md"), "utf-8");
    const escaped = pkg.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pins = [...readme.matchAll(new RegExp(`${escaped}@(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)`, "g"))].map(
      (m) => m[1]
    );
    expect(pins.length).toBeGreaterThan(0);
    for (const pin of pins) expect(pin).toBe(pkg.version);
  });
});
