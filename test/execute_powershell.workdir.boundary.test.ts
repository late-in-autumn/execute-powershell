import { describe, it, expect } from "bun:test";
import path from "path";
import { isWithinBoundary, buildAllowedRoots, isFilesystemRoot, resolveWorkdir } from "../src/tools/workdir";
import { TEST_DIR, TEST_PROJECT_DIR, TEST_WORKTREE_DIR } from "./helpers/v2.js";

describe("isWithinBoundary", () => {
  describe("single root boundary", () => {
    const allowedRoots = ["/home/user/project"];

    it("returns true for exact root match", () => {
      const result = isWithinBoundary("/home/user/project", allowedRoots);
      expect(result).toBe(true);
    });

    it("returns true for path inside root (single level)", () => {
      const result = isWithinBoundary("/home/user/project/src", allowedRoots);
      expect(result).toBe(true);
    });

    it("returns true for path inside root (nested)", () => {
      const result = isWithinBoundary(
        "/home/user/project/src/components/Button",
        allowedRoots
      );
      expect(result).toBe(true);
    });

    it("returns false for path outside root (sibling)", () => {
      const result = isWithinBoundary("/home/user/other-project", allowedRoots);
      expect(result).toBe(false);
    });

    it("returns false for path outside root (parent)", () => {
      const result = isWithinBoundary("/home/user", allowedRoots);
      expect(result).toBe(false);
    });

    it("returns false for path with similar prefix", () => {
      const result = isWithinBoundary("/home/user/project-backup", allowedRoots);
      expect(result).toBe(false);
    });

    it("returns false for completely different path", () => {
      const result = isWithinBoundary("/var/log", allowedRoots);
      expect(result).toBe(false);
    });
  });

  describe("multiple roots boundary", () => {
    const allowedRoots = ["/home/user/project", "/home/user/worktree"];

    it("returns true for first root (exact match)", () => {
      const result = isWithinBoundary("/home/user/project", allowedRoots);
      expect(result).toBe(true);
    });

    it("returns true for second root (exact match)", () => {
      const result = isWithinBoundary("/home/user/worktree", allowedRoots);
      expect(result).toBe(true);
    });

    it("returns true for path inside first root", () => {
      const result = isWithinBoundary("/home/user/project/src", allowedRoots);
      expect(result).toBe(true);
    });

    it("returns true for path inside second root", () => {
      const result = isWithinBoundary("/home/user/worktree/test", allowedRoots);
      expect(result).toBe(true);
    });

    it("returns false for path outside both roots", () => {
      const result = isWithinBoundary("/home/user/other", allowedRoots);
      expect(result).toBe(false);
    });
  });

  describe("path normalization", () => {
    const allowedRoots = ["/home/user/project"];

    it("normalizes path with redundant separators", () => {
      const result = isWithinBoundary("/home/user//project//src", allowedRoots);
      expect(result).toBe(true);
    });

    it("normalizes root with redundant separators", () => {
      const result = isWithinBoundary("/home/user/project/src", [
        "/home/user//project",
      ]);
      expect(result).toBe(true);
    });

    it("handles path with dot segments", () => {
      const result = isWithinBoundary(
        "/home/user/project/./src",
        allowedRoots
      );
      expect(result).toBe(true);
    });
  });

  describe("edge cases", () => {
    it("returns false for empty allowed roots", () => {
      const result = isWithinBoundary("/home/user/project", []);
      expect(result).toBe(false);
    });

    it("handles root path (Unix)", () => {
      const result = isWithinBoundary("/", ["/"]);
      expect(result).toBe(true);
    });

    it("handles root path with subdir", () => {
      const result = isWithinBoundary("/home", ["/"]);
      expect(result).toBe(true);
    });

    it("handles paths that look similar but are different", () => {
      const allowedRoots = ["/home/user/project"];
      const result = isWithinBoundary("/home/user/projects", allowedRoots);
      expect(result).toBe(false);
    });

    it("handles paths with trailing separator on root", () => {
      const allowedRoots = ["/home/user/project/"];
      const result = isWithinBoundary("/home/user/project/src", allowedRoots);
      expect(result).toBe(true);
    });
  });

  describe("platform considerations", () => {
    it("uses correct path separator for boundary check", () => {
      // This test documents that we use path.sep for separator
      // On Unix: "/", on Windows: "\\"
      const allowedRoots = ["/home/user/project"];
      const result = isWithinBoundary("/home/user/project/src", allowedRoots);
      expect(result).toBe(true);
    });
  });
});

describe("isFilesystemRoot", () => {
  const filesystemRoot = path.parse(process.cwd()).root;

  it("detects the filesystem root", () => {
    expect(isFilesystemRoot(filesystemRoot)).toBe(true);
  });

  it("is false for an ordinary directory", () => {
    expect(isFilesystemRoot(TEST_DIR)).toBe(false);
  });

  it("is false for a directory with a trailing separator", () => {
    expect(isFilesystemRoot(TEST_DIR + path.sep)).toBe(false);
  });
});

describe("buildAllowedRoots", () => {
  it("always includes the session directory", () => {
    const roots = buildAllowedRoots(TEST_DIR);

    expect(roots).toEqual([path.normalize(TEST_DIR)]);
  });

  it("includes the session worktree root", () => {
    const roots = buildAllowedRoots(TEST_DIR, TEST_WORKTREE_DIR);

    expect(roots).toEqual([
      path.normalize(TEST_DIR),
      path.normalize(TEST_WORKTREE_DIR),
    ]);
  });

  it("deduplicates roots that normalize to the same path", () => {
    const roots = buildAllowedRoots(TEST_DIR, TEST_DIR);

    expect(roots).toEqual([path.normalize(TEST_DIR)]);
  });

  it("ignores empty and undefined entries", () => {
    expect(buildAllowedRoots(TEST_DIR, "")).toEqual([path.normalize(TEST_DIR)]);
    expect(buildAllowedRoots(TEST_DIR, undefined)).toEqual([
      path.normalize(TEST_DIR),
    ]);
  });

  it("never treats a filesystem or drive root as internal", () => {
    const filesystemRoot = path.parse(process.cwd()).root;

    expect(buildAllowedRoots(filesystemRoot)).toEqual([]);
    expect(buildAllowedRoots(filesystemRoot, filesystemRoot)).toEqual([]);
    expect(buildAllowedRoots(TEST_DIR, filesystemRoot)).toEqual([
      path.normalize(TEST_DIR),
    ]);
  });

  it("returns an empty list when nothing usable is provided", () => {
    expect(buildAllowedRoots("")).toEqual([]);
    expect(buildAllowedRoots("", undefined)).toEqual([]);
  });

  it("normalizes roots", () => {
    const messy = path.join(TEST_DIR, "src", "..");

    expect(buildAllowedRoots(messy)).toEqual([path.normalize(TEST_DIR)]);
  });
});

describe("integration: resolveWorkdir + isWithinBoundary + buildAllowedRoots", () => {
  const roots = buildAllowedRoots(TEST_DIR, TEST_WORKTREE_DIR);

  it("validates a resolved path against the boundary", () => {
    const insideSession = resolveWorkdir(TEST_DIR, "./src/components");
    expect(isWithinBoundary(insideSession, roots)).toBe(true);

    const insideWorktree = resolveWorkdir(TEST_WORKTREE_DIR, "./build");
    expect(isWithinBoundary(insideWorktree, roots)).toBe(true);
  });

  it("rejects paths traversing outside the boundary", () => {
    const outside = resolveWorkdir(TEST_DIR, "../../var/log");
    expect(isWithinBoundary(outside, roots)).toBe(false);
  });

  it("rejects a sibling project directory that is not a root", () => {
    expect(isWithinBoundary(TEST_PROJECT_DIR, roots)).toBe(false);
  });

  it("accepts exact boundary roots", () => {
    expect(isWithinBoundary(TEST_DIR, roots)).toBe(true);
    expect(isWithinBoundary(TEST_WORKTREE_DIR, roots)).toBe(true);
  });
});
