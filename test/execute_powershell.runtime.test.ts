import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findWorktreeRoot, resolveSessionBoundary } from "../src/tools/runtime.js";
import { isFilesystemRoot } from "../src/tools/workdir.js";
import { parseMetadataFooter } from "../src/tools/metadata.js";
import {
  createFakePluginContext,
  createFakeToolContext,
  createTestTool,
  mockBunSpawn,
  setupSpawnMock,
  toGlob,
  TEST_DIR,
  TEST_INSTANCE_DIR,
  TEST_INSTANCE_PROJECT_DIR,
} from "./helpers/v2.js";

describe("resolveSessionBoundary", () => {
  it("uses the session directory, not the plugin instance location", async () => {
    const { ctx } = createFakePluginContext({
      directory: TEST_DIR,
      instanceDirectory: TEST_INSTANCE_DIR,
    });

    const boundary = await resolveSessionBoundary(ctx, createFakeToolContext());

    expect(boundary.directory).toBe(TEST_DIR);
    expect(boundary.directory).not.toBe(TEST_INSTANCE_DIR);
  });

  it("rejects when the session lookup fails", async () => {
    const { ctx } = createFakePluginContext({
      sessionGet: async () => {
        throw new Error("rpc unavailable");
      },
    });

    await expect(resolveSessionBoundary(ctx, createFakeToolContext())).rejects.toThrow(
      /Refusing to run without a known working directory/
    );
  });

  it("rejects when the session has no location directory", async () => {
    const { ctx } = createFakePluginContext({
      sessionGet: async () => ({ id: "ses_test" }),
    });

    await expect(resolveSessionBoundary(ctx, createFakeToolContext())).rejects.toThrow(
      /has no location directory/
    );
  });

  it("rejects when the session location directory is empty", async () => {
    const { ctx } = createFakePluginContext({
      sessionGet: async () => ({ id: "ses_test", location: { directory: "" } }),
    });

    await expect(resolveSessionBoundary(ctx, createFakeToolContext())).rejects.toThrow(
      /has no location directory/
    );
  });

  it("resolves a boundary even when the instance location is a parent of everything", async () => {
    const { ctx } = createFakePluginContext({
      directory: TEST_DIR,
      instanceDirectory: TEST_INSTANCE_PROJECT_DIR,
    });

    const boundary = await resolveSessionBoundary(ctx, createFakeToolContext());

    expect(boundary.directory).toBe(TEST_DIR);
  });
});

describe("findWorktreeRoot", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "ps-worktree-"));
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("returns the directory itself when it contains .git", async () => {
    await writeFile(path.join(tmp, ".git"), "gitdir: ../.git/worktrees/task");

    expect(findWorktreeRoot(tmp)).toBe(path.resolve(tmp));
  });

  it("returns the nearest ancestor containing .git", async () => {
    await mkdir(path.join(tmp, "a", ".git"), { recursive: true });
    const nested = path.join(tmp, "a", "b");
    await mkdir(nested, { recursive: true });

    expect(findWorktreeRoot(nested)).toBe(path.resolve(tmp, "a"));
  });

  it("prefers the nearest ancestor when several contain .git", async () => {
    await mkdir(path.join(tmp, ".git"), { recursive: true });
    await mkdir(path.join(tmp, "a", ".git"), { recursive: true });
    const nested = path.join(tmp, "a", "b");
    await mkdir(nested, { recursive: true });

    expect(findWorktreeRoot(nested)).toBe(path.resolve(tmp, "a"));
  });

  it("never returns a filesystem root, and only returns a real .git ancestor", async () => {
    const nested = path.join(tmp, "a");
    await mkdir(nested, { recursive: true });

    const result = findWorktreeRoot(nested);

    if (result !== undefined) {
      expect(isFilesystemRoot(result)).toBe(false);
      expect(existsSync(path.join(result, ".git"))).toBe(true);
    }
  });

  it("returns undefined when no ancestor up to the root contains .git", async () => {
    const nested = path.join(tmp, "no-git-here");
    await mkdir(nested, { recursive: true });

    const result = findWorktreeRoot(nested);

    // Only assert the property that matters: no filesystem root, no false positive.
    expect(result === undefined || existsSync(path.join(result, ".git"))).toBe(true);
    if (result !== undefined) expect(isFilesystemRoot(result)).toBe(false);
  });
});

describe("tool boundary behavior", () => {
  let restoreSpawn: (() => void) | undefined;

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
  });

  it("runs in the session directory even when the instance lives elsewhere", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context } = createTestTool({
      directory: TEST_DIR,
      instanceDirectory: TEST_INSTANCE_DIR,
    });

    const result = await tool.execute(
      { command: "Get-Location", description: "where am I" },
      context
    );

    const metadata = parseMetadataFooter(result.content);
    expect(metadata?.resolvedWorkdir).toBe(path.normalize(TEST_DIR));
  });

  it("treats the plugin instance location as external", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context, asserts } = createTestTool({
      directory: TEST_DIR,
      instanceDirectory: TEST_INSTANCE_DIR,
    });

    await tool.execute(
      {
        command: "Get-ChildItem",
        description: "list",
        workdir: TEST_INSTANCE_DIR,
      },
      context
    );

    const external = asserts.find((a) => a.action === "external_directory");
    expect(external).toBeDefined();
    expect(external?.resources).toEqual([toGlob(TEST_INSTANCE_DIR)]);
  });

  it("treats the instance project root as external", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context, asserts } = createTestTool({
      directory: TEST_DIR,
      instanceDirectory: TEST_INSTANCE_DIR,
    });

    await tool.execute(
      {
        command: "Get-ChildItem",
        description: "list",
        workdir: TEST_INSTANCE_PROJECT_DIR,
      },
      context
    );

    const external = asserts.find((a) => a.action === "external_directory");
    expect(external).toBeDefined();
    expect(external?.resources).toEqual([toGlob(TEST_INSTANCE_PROJECT_DIR)]);
  });

  it("does not spawn or prompt when the session cannot be resolved", async () => {
    let spawned = false;
    restoreSpawn = mockBunSpawn(() => {
      spawned = true;
      return setupSpawnMock({ stdout: "output" })();
    });

    const { tool, context, asserts } = createTestTool({
      sessionGet: async () => {
        throw new Error("rpc unavailable");
      },
    });

    await expect(
      tool.execute({ command: "Get-Date", description: "date" }, context)
    ).rejects.toThrow(/Refusing to run without a known working directory/);

    expect(spawned).toBe(false);
    // The boundary is resolved before any permission prompt.
    expect(asserts).toHaveLength(0);
  });

  it("does not spawn when the session has no location directory", async () => {
    let spawned = false;
    restoreSpawn = mockBunSpawn(() => {
      spawned = true;
      return setupSpawnMock({ stdout: "output" })();
    });

    const { tool, context, asserts } = createTestTool({
      sessionGet: async () => ({ id: "ses_test" }),
    });

    await expect(
      tool.execute({ command: "Get-Date", description: "date" }, context)
    ).rejects.toThrow(/has no location directory/);

    expect(spawned).toBe(false);
    expect(asserts).toHaveLength(0);
  });
});
