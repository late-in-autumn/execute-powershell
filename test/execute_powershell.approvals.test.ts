import { describe, it, expect, afterEach } from "bun:test";
import {
  approvalsStorageKey,
  createExternalDirectoryApprovals,
  globCovers,
  watchPermissionEvents,
} from "../src/tools/approvals.js";
import {
  EXTERNAL_DIRECTORY_ASK_MESSAGE,
  EXTERNAL_DIRECTORY_ASK_MESSAGE_WITH_MEMORY,
  EXTERNAL_DIRECTORY_METADATA_KEY,
  PROJECT_KEY_METADATA_KEY,
  createExternalDirectoryAskHook,
  markExternalDirectoryMetadata,
} from "../src/tools/permission_hook.js";
import { createExternalApprovalsTool } from "../src/tools/external_approvals_tool.js";
import {
  createFakePluginContext,
  createTestTool,
  mockBunSpawn,
  toGlob,
  TEST_DIR,
  TEST_EXTERNAL_DIR,
} from "./helpers/v2.js";

const EXTERNAL_GLOB = toGlob(TEST_EXTERNAL_DIR);

describe("globCovers", () => {
  it("matches an identical glob", () => {
    expect(globCovers(EXTERNAL_GLOB, EXTERNAL_GLOB)).toBe(true);
  });

  it("lets a broader glob cover a narrower one", () => {
    const broader = toGlob(TEST_EXTERNAL_DIR.replace(/[\\/]external$/, ""));
    const narrower = toGlob(TEST_EXTERNAL_DIR);

    expect(globCovers(broader, narrower)).toBe(true);
  });

  it("does not let a narrower glob cover a broader one", () => {
    const broader = toGlob(TEST_EXTERNAL_DIR.replace(/[\\/]external$/, ""));

    expect(globCovers(EXTERNAL_GLOB, broader)).toBe(false);
  });

  it("treats ? as exactly one character", () => {
    expect(globCovers("C:/var/log?", "C:/var/log1")).toBe(true);
    expect(globCovers("C:/var/log?", "C:/var/log12")).toBe(false);
  });

  it("normalizes backslashes", () => {
    expect(globCovers("C:\\var\\log\\**", "C:/var/log/external/**")).toBe(true);
  });

  it("covers deeper paths under the approved directory", () => {
    // `dir/**` is a prefix wildcard, so anything below it is covered.
    expect(globCovers(EXTERNAL_GLOB, `${EXTERNAL_GLOB}/deeper`)).toBe(true);
  });

  it("does not cover a sibling directory", () => {
    const sibling = toGlob(`${TEST_EXTERNAL_DIR}-other`);

    expect(globCovers(EXTERNAL_GLOB, sibling)).toBe(false);
  });
});

describe("external directory approvals store", () => {
  it("records globs only for an always reply", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx);

    approvals.noteRequest("req_1", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");
    await approvals.load("test-project");

    expect(approvals.isApproved("test-project", [EXTERNAL_GLOB])).toBe(true);
    expect(await approvals.list("test-project")).toEqual([EXTERNAL_GLOB]);
  });

  it("ignores once and reject replies", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx);

    approvals.noteRequest("req_once", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_once", "once");
    approvals.noteRequest("req_reject", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_reject", "reject");
    await approvals.load("test-project");

    expect(approvals.isApproved("test-project", [EXTERNAL_GLOB])).toBe(false);
    expect(await approvals.list("test-project")).toEqual([]);
  });

  it("ignores replies for unknown requests", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx);

    await approvals.noteReply("req_unknown", "always");
    await approvals.load("test-project");

    expect(await approvals.list("test-project")).toEqual([]);
  });

  it("requires every resource to be covered", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx);
    const other = toGlob(`${TEST_EXTERNAL_DIR}-other`);

    approvals.noteRequest("req_1", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");
    await approvals.load("test-project");

    expect(approvals.isApproved("test-project", [EXTERNAL_GLOB])).toBe(true);
    expect(approvals.isApproved("test-project", [EXTERNAL_GLOB, other])).toBe(false);
  });

  it("scopes approvals to a project", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx);

    approvals.noteRequest("req_1", "project-a", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");

    await approvals.load("project-a");
    await approvals.load("project-b");

    expect(approvals.isApproved("project-a", [EXTERNAL_GLOB])).toBe(true);
    expect(approvals.isApproved("project-b", [EXTERNAL_GLOB])).toBe(false);
  });

  it("persists to plugin storage under a project-scoped key", async () => {
    const { ctx, storage } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx);

    approvals.noteRequest("req_1", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");

    expect(storage.get(approvalsStorageKey("test-project"))).toEqual([EXTERNAL_GLOB]);
  });

  it("reads previously stored approvals", async () => {
    const { ctx, storage } = createFakePluginContext();
    storage.set(approvalsStorageKey("test-project"), [EXTERNAL_GLOB]);
    const approvals = createExternalDirectoryApprovals(ctx);

    await approvals.load("test-project");

    expect(approvals.isApproved("test-project", [EXTERNAL_GLOB])).toBe(true);
  });

  it("clears one glob or all of them", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx);
    const other = toGlob(`${TEST_EXTERNAL_DIR}-other`);

    approvals.noteRequest("req_1", "test-project", [EXTERNAL_GLOB, other]);
    await approvals.noteReply("req_1", "always");

    await approvals.clear("test-project", EXTERNAL_GLOB);
    expect(await approvals.list("test-project")).toEqual([other]);

    await approvals.clear("test-project");
    expect(await approvals.list("test-project")).toEqual([]);
  });

  it("records nothing when disabled", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx, { enabled: false });

    approvals.noteRequest("req_1", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");
    await approvals.load("test-project");

    expect(approvals.isApproved("test-project", [EXTERNAL_GLOB])).toBe(false);
    expect(await approvals.list("test-project")).toEqual([]);
  });
});

describe("watchPermissionEvents", () => {
  function askedEvent(requestID: string, projectKey = "test-project") {
    return {
      type: "permission.asked",
      data: {
        id: requestID,
        sessionID: "ses_test",
        action: "external_directory",
        resources: [EXTERNAL_GLOB],
        metadata: markExternalDirectoryMetadata([TEST_DIR], projectKey),
      },
    };
  }

  it("records an always reply for this plugin's request", async () => {
    const { ctx } = createFakePluginContext({
      permissionEvents: [
        askedEvent("req_1"),
        {
          type: "permission.replied",
          data: { sessionID: "ses_test", requestID: "req_1", reply: "always" },
        },
      ],
    });
    const approvals = createExternalDirectoryApprovals(ctx);
    watchPermissionEvents(ctx, approvals);

    // Let the async subscription drain.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await approvals.load("test-project");

    expect(approvals.isApproved("test-project", [EXTERNAL_GLOB])).toBe(true);
  });

  it("ignores a once reply", async () => {
    const { ctx } = createFakePluginContext({
      permissionEvents: [
        askedEvent("req_1"),
        {
          type: "permission.replied",
          data: { sessionID: "ses_test", requestID: "req_1", reply: "once" },
        },
      ],
    });
    const approvals = createExternalDirectoryApprovals(ctx);
    watchPermissionEvents(ctx, approvals);

    await new Promise((resolve) => setTimeout(resolve, 10));
    await approvals.load("test-project");

    expect(approvals.isApproved("test-project", [EXTERNAL_GLOB])).toBe(false);
  });

  it("ignores requests that are not this plugin's", async () => {
    const { ctx } = createFakePluginContext({
      permissionEvents: [
        {
          type: "permission.asked",
          data: {
            id: "req_other",
            sessionID: "ses_test",
            action: "external_directory",
            resources: [EXTERNAL_GLOB],
            metadata: { someOtherPlugin: true },
          },
        },
        {
          type: "permission.replied",
          data: { sessionID: "ses_test", requestID: "req_other", reply: "always" },
        },
      ],
    });
    const approvals = createExternalDirectoryApprovals(ctx);
    watchPermissionEvents(ctx, approvals);

    await new Promise((resolve) => setTimeout(resolve, 10));
    await approvals.load("test-project");

    expect(approvals.isApproved("test-project", [EXTERNAL_GLOB])).toBe(false);
  });
});

describe("evaluate hook with approvals", () => {
  function evaluation(projectKey = "test-project") {
    return {
      sessionID: "ses_test",
      agent: "build",
      action: "external_directory",
      resources: [EXTERNAL_GLOB],
      metadata: markExternalDirectoryMetadata([TEST_DIR], projectKey),
      source: { type: "tool", messageID: "msg_test", id: "call_test" },
      effect: "allow",
    } as any;
  }

  it("leaves an allow alone once the project approved the path", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx);
    approvals.noteRequest("req_1", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");
    await approvals.load("test-project");

    const event = evaluation();
    createExternalDirectoryAskHook(approvals)(event);

    expect(event.effect).toBe("allow");
    expect(event.message).toBeUndefined();
  });

  it("still forces an ask for unapproved paths", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx);
    await approvals.load("test-project");

    const event = evaluation();
    createExternalDirectoryAskHook(approvals)(event);

    expect(event.effect).toBe("ask");
    expect(event.message).toBe(EXTERNAL_DIRECTORY_ASK_MESSAGE_WITH_MEMORY);
  });

  it("uses the plain message when approvals are disabled", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx, { enabled: false });
    await approvals.load("test-project");

    const event = evaluation();
    createExternalDirectoryAskHook(approvals)(event);

    expect(event.effect).toBe("ask");
    expect(event.message).toBe(EXTERNAL_DIRECTORY_ASK_MESSAGE);
  });

  it("ignores approvals from another project", async () => {
    const { ctx } = createFakePluginContext();
    const approvals = createExternalDirectoryApprovals(ctx);
    approvals.noteRequest("req_1", "project-a", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");
    await approvals.load("project-b");

    const event = evaluation("project-b");
    createExternalDirectoryAskHook(approvals)(event);

    expect(event.effect).toBe("ask");
  });
});

describe("tool integration with durable approvals", () => {
  let restoreSpawn: (() => void) | undefined;

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
  });

  it("prompts on the first out-of-boundary call", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context, prompts } = createTestTool({ directory: TEST_DIR });

    await tool.execute(
      { command: "Get-ChildItem", description: "list", workdir: TEST_EXTERNAL_DIR },
      context
    );

    expect(prompts).toContain("external_directory");
  });

  it("stops prompting once the path is approved for the project", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context, prompts, approvals } = createTestTool({
      directory: TEST_DIR,
    });

    approvals.noteRequest("req_1", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");

    await tool.execute(
      { command: "Get-ChildItem", description: "list", workdir: TEST_EXTERNAL_DIR },
      context
    );

    expect(prompts).toEqual([]);
  });

  it("prompts every time when approvals are disabled", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context, prompts, approvals } = createTestTool({
      directory: TEST_DIR,
      rememberExternalApprovals: false,
    });

    approvals.noteRequest("req_1", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");

    await tool.execute(
      { command: "Get-ChildItem", description: "list", workdir: TEST_EXTERNAL_DIR },
      context
    );

    expect(prompts).toContain("external_directory");
  });

  it("sends the project key in the assert metadata", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context, asserts } = createTestTool({ directory: TEST_DIR });

    await tool.execute(
      { command: "Get-ChildItem", description: "list", workdir: TEST_EXTERNAL_DIR },
      context
    );

    const external = asserts.find((a) => a.action === "external_directory");
    expect(external?.metadata?.[EXTERNAL_DIRECTORY_METADATA_KEY]).toBe(true);
    expect(external?.metadata?.[PROJECT_KEY_METADATA_KEY]).toBe("test-project");
  });
});

describe("powershell_external_approvals tool", () => {
  let restoreSpawn: (() => void) | undefined;

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
  });

  function toolContext() {
    return {
      sessionID: "ses_test",
      agent: "build",
      messageID: "msg_test",
      id: "call_test",
      signal: new AbortController().signal,
      progress: async () => {},
    } as any;
  }

  it("lists the approvals for the current project", async () => {
    const fake = createFakePluginContext({ directory: TEST_DIR });
    const approvals = createExternalDirectoryApprovals(fake.ctx);
    approvals.noteRequest("req_1", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");

    const tool = createExternalApprovalsTool(fake.ctx, approvals);
    const result = await tool.execute({ action: "list" }, toolContext());

    expect(result.content).toContain(EXTERNAL_GLOB);
    expect(result.metadata.count).toBe(1);
  });

  it("reports when nothing is approved", async () => {
    const fake = createFakePluginContext({ directory: TEST_DIR });
    const approvals = createExternalDirectoryApprovals(fake.ctx);
    const tool = createExternalApprovalsTool(fake.ctx, approvals);

    const result = await tool.execute({ action: "list" }, toolContext());

    expect(result.content).toContain("No external directories are approved");
  });

  it("clears approvals so the next call prompts again", async () => {
    restoreSpawn = mockBunSpawn({ stdout: "ok" });
    const { tool, context, prompts, approvals, ctx } = createTestTool({
      directory: TEST_DIR,
    });

    approvals.noteRequest("req_1", "test-project", [EXTERNAL_GLOB]);
    await approvals.noteReply("req_1", "always");

    const clearTool = createExternalApprovalsTool(ctx, approvals);
    await clearTool.execute({ action: "clear" }, context);

    await tool.execute(
      { command: "Get-ChildItem", description: "list", workdir: TEST_EXTERNAL_DIR },
      context
    );

    expect(prompts).toContain("external_directory");
  });
});
