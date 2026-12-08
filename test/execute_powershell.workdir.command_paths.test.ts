import { describe, it, expect } from "bun:test";
import os from "node:os";
import path from "node:path";
import { extractPowerShellCommandDirectories } from "../src/tools/workdir.js";

// Absolute fixtures on every platform; expectations come from node:path.
const cwd = process.platform === "win32" ? "C:\\home\\user\\project" : "/home/user/project";
const externalDir = process.platform === "win32" ? "C:\\var\\log" : "/var/log";
const externalFile = path.join(externalDir, "system.log");
const externalDirName = path.dirname(externalFile);

describe("extractPowerShellCommandDirectories", () => {
  it("extracts the external directory from a -Path argument", () => {
    const dirs = extractPowerShellCommandDirectories(
      `Get-Content -Path '${externalFile}'`,
      cwd
    );

    expect(dirs).toContain(externalDirName);
  });

  it("extracts relative path arguments against cwd", () => {
    const dirs = extractPowerShellCommandDirectories("Get-Content ./logs/app.log", cwd);

    expect(dirs).toContain(path.dirname(path.resolve(cwd, "./logs/app.log")));
  });

  it("tracks Set-Location across segments so later paths resolve against the new cwd", () => {
    const sub = path.join(cwd, "sub");
    // Without tracking, ./f.txt would resolve against cwd; with tracking it
    // resolves against cwd/sub.
    const dirs = extractPowerShellCommandDirectories("Set-Location ./sub; Get-Content ./f.txt", cwd);

    expect(dirs).toContain(sub);
    // without tracking, ./f.txt would resolve against the original cwd
    expect(dirs).not.toContain(path.normalize(cwd));
  });

  it("extracts inline path parameters", () => {
    const dirs = extractPowerShellCommandDirectories(
      `Get-Content -Path:${externalFile}`,
      cwd
    );

    expect(dirs).toContain(externalDirName);
  });

  it("extracts path arguments across pipeline segments", () => {
    const first = path.join(externalDir, "a.txt");
    const second = path.join(externalDir, "b.txt");

    const dirs = extractPowerShellCommandDirectories(
      `Get-Content ${first} | Set-Content ${second}`,
      cwd
    );

    expect(dirs).toContain(externalDirName);
  });

  it("ignores non path-aware commands", () => {
    const dirs = extractPowerShellCommandDirectories("Get-Process -Name chrome", cwd);

    expect(dirs).toEqual([]);
  });

  it("ignores PowerShell provider paths", () => {
    const dirs = extractPowerShellCommandDirectories(
      "Get-Content HKLM:\\Software\\MyKey",
      cwd
    );

    expect(dirs).toEqual([]);
  });

  it("resolves ~/ paths against the home directory", () => {
    const dirs = extractPowerShellCommandDirectories(
      "Get-Content ~/Documents/report.txt",
      cwd
    );

    expect(dirs).toContain(path.join(os.homedir(), "Documents"));
  });

  it("resolves $HOME paths against the home directory", () => {
    const dirs = extractPowerShellCommandDirectories(
      "Get-Content $HOME/Documents/report.txt",
      cwd
    );

    expect(dirs).toContain(path.join(os.homedir(), "Documents"));
  });
});
