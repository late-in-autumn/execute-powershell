import { describe, it, expect, beforeEach, afterEach } from "bun:test";

import {
  assertPowerShellVersion,
  clearPowerShellVersionCache,
  isAtLeast,
  parsePowerShellVersion,
  probePowerShellVersion,
  MINIMUM_POWERSHELL_VERSION,
} from "../src/tools/powershell_exe";
import { mockBunSpawn, setupSpawnMock, createStreamFromString } from "./helpers/v2.js";

describe("parsePowerShellVersion", () => {
  it("parses a plain release version", () => {
    expect(parsePowerShellVersion("7.4.6")).toEqual({
      major: 7,
      minor: 4,
      patch: 6,
      raw: "7.4.6",
    });
  });

  it("parses versions with prerelease/build suffixes", () => {
    expect(parsePowerShellVersion("7.5.0-preview.1")?.raw).toBe("7.5.0");
    expect(parsePowerShellVersion("8.0.0-rc.2+build")?.major).toBe(8);
  });

  it("finds the version inside surrounding output", () => {
    expect(parsePowerShellVersion("\r\n7.4.1\r\n")?.raw).toBe("7.4.1");
  });

  it("returns null for garbage", () => {
    expect(parsePowerShellVersion("")).toBeNull();
    expect(parsePowerShellVersion("not a version")).toBeNull();
  });
});

describe("isAtLeast", () => {
  const v = (raw: string) => parsePowerShellVersion(raw)!;

  it("accepts the minimum and anything newer", () => {
    expect(isAtLeast(v("7.4.0"), 7, 4)).toBe(true);
    expect(isAtLeast(v("7.4.6"), 7, 4)).toBe(true);
    expect(isAtLeast(v("7.10.0"), 7, 4)).toBe(true);
    expect(isAtLeast(v("8.0.0"), 7, 4)).toBe(true);
  });

  it("rejects older versions", () => {
    expect(isAtLeast(v("7.3.9"), 7, 4)).toBe(false);
    expect(isAtLeast(v("7.0.0"), 7, 4)).toBe(false);
    expect(isAtLeast(v("6.2.4"), 7, 4)).toBe(false);
    expect(isAtLeast(v("5.1.19041"), 7, 4)).toBe(false);
  });
});

describe("probePowerShellVersion / assertPowerShellVersion", () => {
  let restoreSpawn: (() => void) | undefined;

  beforeEach(() => {
    clearPowerShellVersionCache();
  });

  afterEach(() => {
    restoreSpawn?.();
    restoreSpawn = undefined;
    clearPowerShellVersionCache();
  });

  it("probes the version via an -EncodedCommand probe and parses it", async () => {
    let probedCmd: string[] | undefined;
    restoreSpawn = mockBunSpawn((args: any) => {
      probedCmd = args.cmd;
      return {
        stdout: createStreamFromString("7.4.6"),
        stderr: createStreamFromString(""),
        exited: Promise.resolve(0),
        pid: 1,
      } as unknown as ReturnType<typeof Bun.spawn>;
    });

    const version = await probePowerShellVersion("/fake/pwsh");

    expect(version.raw).toBe("7.4.6");
    expect(probedCmd).toContain("-EncodedCommand");
    expect(probedCmd).toContain("-NoProfile");
    expect(probedCmd).toContain("-NonInteractive");
  });

  it("caches the probe per executable path", async () => {
    const base = setupSpawnMock({ version: "7.5.1" });
    let calls = 0;
    restoreSpawn = mockBunSpawn((args: any) => {
      calls++;
      return base(args);
    });

    const a = await probePowerShellVersion("/fake/pwsh-cache");
    const b = await probePowerShellVersion("/fake/pwsh-cache");

    expect(a.raw).toBe("7.5.1");
    expect(b.raw).toBe("7.5.1");
    expect(calls).toBe(1);
  });

  it("throws when the probe exits non-zero", async () => {
    restoreSpawn = mockBunSpawn((args: any) => {
      const decoded = Buffer.from(
        (args.cmd as string[])[(args.cmd as string[]).indexOf("-EncodedCommand") + 1],
        "base64"
      ).toString("utf16le");
      if (decoded.includes("PSVersionTable")) {
        return {
          stdout: createStreamFromString(""),
          stderr: createStreamFromString("boom"),
          exited: Promise.resolve(1),
          pid: 1,
        } as unknown as ReturnType<typeof Bun.spawn>;
      }
      return {
        stdout: createStreamFromString(""),
        stderr: createStreamFromString(""),
        exited: Promise.resolve(0),
        pid: 1,
      } as unknown as ReturnType<typeof Bun.spawn>;
    });

    await expect(probePowerShellVersion("/fake/pwsh-broken")).rejects.toThrow(
      /Could not determine the PowerShell version/
    );
  });

  it("does not cache failures", async () => {
    let fail = true;
    restoreSpawn = mockBunSpawn((args: any) => {
      const decoded = Buffer.from(
        (args.cmd as string[])[(args.cmd as string[]).indexOf("-EncodedCommand") + 1],
        "base64"
      ).toString("utf16le");
      if (decoded.includes("PSVersionTable")) {
        return fail
          ? ({
              stdout: createStreamFromString(""),
              stderr: createStreamFromString("boom"),
              exited: Promise.resolve(1),
              pid: 1,
            } as unknown as ReturnType<typeof Bun.spawn>)
          : ({
              stdout: createStreamFromString("7.4.0"),
              stderr: createStreamFromString(""),
              exited: Promise.resolve(0),
              pid: 1,
            } as unknown as ReturnType<typeof Bun.spawn>);
      }
      return {
        stdout: createStreamFromString(""),
        stderr: createStreamFromString(""),
        exited: Promise.resolve(0),
        pid: 1,
      } as unknown as ReturnType<typeof Bun.spawn>;
    });

    await expect(probePowerShellVersion("/fake/pwsh-flaky")).rejects.toThrow();
    fail = false;
    const version = await probePowerShellVersion("/fake/pwsh-flaky");
    expect(version.raw).toBe("7.4.0");
  });

  it("assertPowerShellVersion accepts 7.4+", async () => {
    restoreSpawn = mockBunSpawn({ version: "7.4.0" });
    await expect(
      assertPowerShellVersion("/fake/pwsh-ok", MINIMUM_POWERSHELL_VERSION)
    ).resolves.toMatchObject({ raw: "7.4.0" });
  });

  it("assertPowerShellVersion rejects 7.3 and 5.1 with a clear message", async () => {
    restoreSpawn = mockBunSpawn({ version: "7.3.10" });
    await expect(assertPowerShellVersion("/fake/pwsh-old")).rejects.toThrow(
      /requires PowerShell 7\.4 or newer.*7\.3\.10/s
    );

    clearPowerShellVersionCache();
    restoreSpawn = mockBunSpawn({ version: "5.1.19041.4046" });
    await expect(assertPowerShellVersion("/fake/pwsh-51")).rejects.toThrow(
      /requires PowerShell 7\.4 or newer/
    );
  });
});
