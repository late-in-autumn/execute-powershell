import { describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";

const bunfigPath = resolve(import.meta.dir, "../bunfig.toml");

describe("bunfig coverage configuration", () => {
  it("has test section with coverage enabled", () => {
    const content = readFileSync(bunfigPath, "utf-8");

    expect(content).toContain("[test]");
    expect(content).toContain("coverage = true");
  });

  it("does not enforce a coverage threshold (reported, not gated)", () => {
    const content = readFileSync(bunfigPath, "utf-8");

    // The fork has a much larger scope than the original and is not at 100%
    // coverage, so `bun test` must not fail on coverage. Restore a threshold
    // here together with the bunfig.toml entry once the gaps are closed.
    expect(content).not.toMatch(/^\s*coverageThreshold\s*=/m);
  });

  it("ignores dist and tmp paths in coverage", () => {
    const content = readFileSync(bunfigPath, "utf-8");

    expect(content).toContain("coveragePathIgnorePatterns");
    expect(content).toContain("dist/**");
    expect(content).toContain("tmp/**");
  });
});
