import { describe, it, expect } from "bun:test";
import path from "path";
import { resolveWorkdir } from "../src/tools/workdir";

// Fixtures are absolute on every platform, and expectations are derived from
// node:path so the suite asserts behaviour rather than one OS's separators.
const contextDir =
  process.platform === "win32" ? "C:\\home\\user\\project" : "/home/user/project";
const externalDir =
  process.platform === "win32" ? "C:\\var\\log" : "/var/log";

describe("resolveWorkdir", () => {
  describe("omitted workdir (defaults to context directory)", () => {
    it("returns the context directory when workdirArg is undefined", () => {
      expect(resolveWorkdir(contextDir, undefined)).toBe(path.resolve(contextDir));
    });

    it("returns the context directory when workdirArg is omitted", () => {
      expect(resolveWorkdir(contextDir)).toBe(path.resolve(contextDir));
    });
  });

  describe("relative paths", () => {
    it("resolves './subdir' inside the context directory", () => {
      const result = resolveWorkdir(contextDir, "./subdir");

      expect(path.isAbsolute(result)).toBe(true);
      expect(result).toBe(path.resolve(contextDir, "subdir"));
      expect(result.startsWith(path.resolve(contextDir))).toBe(true);
    });

    it("resolves 'subdir' (without ./) the same way", () => {
      expect(resolveWorkdir(contextDir, "subdir")).toBe(
        path.resolve(contextDir, "subdir")
      );
    });

    it("resolves '../sibling' outside the context directory", () => {
      const result = resolveWorkdir(contextDir, "../sibling");

      expect(path.isAbsolute(result)).toBe(true);
      expect(result).toBe(path.resolve(contextDir, "../sibling"));
      expect(result.startsWith(path.resolve(contextDir) + path.sep)).toBe(false);
    });

    it("resolves '.' to the context directory", () => {
      expect(resolveWorkdir(contextDir, ".")).toBe(path.resolve(contextDir));
    });

    it("resolves nested relative paths", () => {
      expect(resolveWorkdir(contextDir, "./a/b/c")).toBe(
        path.resolve(contextDir, "a/b/c")
      );
    });

    it("accepts backslash-separated relative paths", () => {
      const result = resolveWorkdir(contextDir, "subdir\\nested");

      expect(path.isAbsolute(result)).toBe(true);
      expect(result).toBe(path.resolve(contextDir, "subdir\\nested"));
    });
  });

  describe("absolute paths", () => {
    it("returns an absolute path normalized, without joining the context", () => {
      const absolutePath = path.join(externalDir, "system");

      const result = resolveWorkdir(contextDir, absolutePath);

      expect(result).toBe(path.normalize(absolutePath));
      expect(result.startsWith(path.resolve(contextDir))).toBe(false);
    });

    it("normalizes redundant separators", () => {
      const messy = path.join(externalDir, "", "system");

      expect(resolveWorkdir(contextDir, messy)).toBe(path.normalize(messy));
    });

    it("normalizes '..' segments", () => {
      const withParent = path.join(externalDir, "..", "system");

      expect(resolveWorkdir(contextDir, withParent)).toBe(path.normalize(withParent));
    });

    it("normalizes '.' segments", () => {
      const withDot = path.join(externalDir, ".", "system");

      expect(resolveWorkdir(contextDir, withDot)).toBe(path.normalize(withDot));
    });

    it("handles a trailing separator", () => {
      const withTrailing = externalDir + path.sep;

      const result = resolveWorkdir(contextDir, withTrailing);

      expect(path.isAbsolute(result)).toBe(true);
      expect(result).toBe(path.normalize(withTrailing));
    });
  });

  describe("deterministic resolution", () => {
    it("returns the same result for the same inputs (idempotent)", () => {
      expect(resolveWorkdir(contextDir, "./subdir")).toBe(
        resolveWorkdir(contextDir, "./subdir")
      );
    });

    it("handles different context directories independently", () => {
      const first = resolveWorkdir(path.join(contextDir, "one"), "./subdir");
      const second = resolveWorkdir(path.join(contextDir, "two"), "./subdir");

      expect(first).toBe(path.resolve(path.join(contextDir, "one"), "subdir"));
      expect(second).toBe(path.resolve(path.join(contextDir, "two"), "subdir"));
      expect(first).not.toBe(second);
    });
  });

  describe("edge cases", () => {
    it("treats an empty string as the context directory", () => {
      expect(resolveWorkdir(contextDir, "")).toBe(path.resolve(contextDir));
    });

    it("handles a path made only of separators", () => {
      const result = resolveWorkdir(contextDir, path.sep);

      expect(path.isAbsolute(result)).toBe(true);
      // On POSIX a bare separator is the filesystem root; on Windows it is
      // drive-relative and resolves to the context drive's root.
      const expected =
        process.platform === "win32" ? path.parse(contextDir).root : path.normalize(path.sep);
      expect(result).toBe(expected);
    });

    it("resolves multiple levels of parent traversal", () => {
      const deep = path.join(contextDir, "a", "b", "c");

      expect(resolveWorkdir(deep, "../../d")).toBe(path.resolve(deep, "../../d"));
    });
  });
});
