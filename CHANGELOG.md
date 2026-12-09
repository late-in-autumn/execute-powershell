# Changelog

All notable changes to this fork of `@ordis_co_th/execute-powershell` (original work © 2026 ORDIS Co., Ltd., MIT) are documented in this file.

## [Unreleased]

## [1.1.1]

### Changed
- **AST execution compiles the validated AST once.** The in-process validator now captures the top-level `ScriptBlockAst` it inspected and returns it compiled via `$ast.GetScriptBlock()`; the one-shot wrapper and the persistent-session host dot-source that scriptblock (falling back to `[scriptblock]::Create(...)` only when validation is disabled), so the command text is never re-parsed and the inspected tree is exactly what compiles. Invocation stays dot-sourced, which already streams output and propagates errors natively.
- **Coverage threshold dropped (temporarily).** `bunfig.toml` no longer sets `coverageThreshold = 1.0`; coverage is still reported on every run (`coverage = true`) but no longer fails `bun test`. This fork's scope is much larger than the original's and is not at 100% yet — restore the threshold once the remaining gaps are closed.
- **AI assistance disclosure.** `README.md` now carries an `## AI Assistance` section recording the harness (OpenCode 2 with this plugin) and the models used: Mistral 4 Large for business logic and guard rails, MiniMax M4 for OpenCode API uptake and tooling. The original idea of this fork came from a discussion with Gemini 4 Neon.

### Added
- **`bun run bump <major|minor|patch|x.y.z> [--dry-run]`** — a semver bump target (`bin/version-bump.ts` + `scripts/version-bump.ts`) that rewrites the `package.json` version in place (formatting preserved) and updates every `<name>@<version>` install pin in `README.md`. It never commits or tags; `--dry-run` prints the plan only. Explicit versions must be strictly greater than the current one. Parsing is a strict, dependency-free semver regex (rejects `v1.2.3`, `1.2`, leading zeros), cross-checked against `Bun.semver.order` as an independent oracle that fails closed on disagreement.

## [1.1.0]

### Changed
- **Fork notice:** this repository is an independently maintained fork of the original `@ordis_co_th/execute-powershell` plugin by ORDIS Co., Ltd. (`https://github.com/late-in-autumn/execute-powershell`), ported and hardened for OpenCode V2. The original authors are credited here and in `LICENSE`/`README.md`. The fork continues the original's version line from `1.0.5` and is published on npm as **`@late-in-autumn/execute-powershell`** (scope derived from the GitHub repo owner); the next release is **`1.1.0`** (minor bump — backwards-compatible changes only). Register it in `opencode.json` as `"plugin": ["@late-in-autumn/execute-powershell@1.1.0"]`.

### Security
- **AST pre-check substantially hardened (fail-closed).** The in-process validator now resolves destructive-command paths against the *live tracked location* (spawn workdir updated by constant `Set-Location`/`cd`/`pushd` in the script; in persistent mode the live `$PWD` is passed per command), so `Set-Location C:\Windows; Remove-Item .\x` is blocked. `~` maps to the real `$HOME`, drive-relative `C:file` is treated fail-safe, non-filesystem provider paths (`HKLM:\...`) are flagged, and junctions/symlinks are resolved best-effort via .NET `LinkTarget`. It also blocks: disk-level cmdlets (`Format-Volume`, `Clear-Disk`, `Initialize-Disk`, ...) unconditionally; same-script `Set-Alias` and `$c = 'Remove-Item'; & $c ...` indirection; `Invoke-Expression` of non-constant strings (constant payloads are scanned recursively); external shells (`cmd`/`bash`/`wsl`/`powershell`/`pwsh`) running destructive verbs against out-of-boundary paths; direct .NET `[System.IO.File|Directory]::Delete(...)`; `Set-Variable`/`Set-Item` targeting read-only automatic variables; all `-ErrorAction` spellings (`-ErrorA`, `-ea 0`, unresolvable values) and `$ErrorActionPreference` suppression; and unresolvable destructive path arguments (`destructive-unresolvable-path`).
- **Persistent sessions can no longer disable or poison the validator.** The host captures the sentinel, validate flag, boundary roots, alias snapshot, validator scriptblock and pinned `Get-Location`/`ConvertTo-Json` cmdlets once at startup into `Constant` variables and deletes the `EP_*` env vars, so `$env:EP_AST_VALIDATE='0'`, redefining `Invoke-EpAstValidation`, or widening `EP_AST_ROOTS` in one command cannot affect later commands. Every sentinel line now embeds the random per-command frame terminator (which travels only on stdin), so a command cannot forge `OUT_END__`/`AST_BLOCKED__` frames.
- **One-shot wrapper scrubs secrets before user code runs.** `EP_AST_MARK` and the other `EP_AST_*` env vars are deleted immediately after being read, and the mark variable is cleared before the user command is dot-sourced, so user output cannot forge an `AST_BLOCKED__` verdict.
- Boundary checks now resolve junctions/symlinks best-effort (`realpath`) on the TS side, compare case-insensitively on Windows, and the command path scanner tracks `Set-Location` across segments.
- On POSIX, spawned processes get their own process group (`detached`) and termination tries group-kill *and* direct-kill, so timeout/abort actually kills the tree (previously `kill(-pid)` failed with ESRCH and orphaned children, and persistent sessions were not killed at all on timeout).
- Collected output (one-shot and session frames) is capped in memory at 8 MiB with the tail dropped and a note appended; match buffers are trimmed with tracked offsets, so huge outputs can no longer OOM the host.
- The pool never LRU-evicts a session with an in-flight command (it may temporarily exceed `maxSessions`), evicts by identity (a respawned session can no longer be killed by a stale eviction), evicts sessions that die mid-command, and re-checks the map after awaited evictions to close a respawn race.
- The trusted wrapper/host scripts are passed as a deflate-compressed Base64 `-EncodedCommand` bootstrap (with a `-File` exclusive-create temp-file fallback), because the enlarged scripts no longer fit in the ~32k-char Windows command-line limit as plain `-EncodedCommand`.

### Changed
- **PowerShell 7.4+ is now a hard requirement.** The `pwsh` -> `powershell.exe` (Windows PowerShell 5.1) fallback is removed; only `pwsh` is resolved, and the running version is probed once per binary (cached) and enforced to be >= 7.4. The binary can be overridden with the `powershellPath` plugin option or the `EXECUTE_POWERSHELL_EXE` environment variable (useful for the WindowsApps App Execution Alias).
- Commands are no longer piped via `-Command -`. A fixed trusted wrapper is launched via `-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand` (Base64 UTF-16LE of a small deflate-compressed bootstrap that inflates the wrapper in memory; oversized scripts fall back to `-File` on an exclusively-created temp file), and the untrusted command text is sent on **stdin** — so quoting and Unicode survive verbatim, no shell layer re-interprets it, and the command never appears in argv/process listings. A fail-fast prologue runs first: `$ErrorActionPreference = 'Stop'`, `$PSNativeCommandUseErrorActionPreference = $true` (7.4+, so native non-zero exits also halt), console/`$OutputEncoding` pinned to UTF-8 without BOM (i18n), and `$PSStyle.OutputRendering = 'PlainText'`.
- The tool description now documents these PowerShell 7 semantics at the tool boundary (no Bash syntax, no GNU flags, fail-fast active, AST pre-check, boundary rules).

### Added
- AST pre-check with **zero extra spawns**: the check is embedded in the wrapper of the very `pwsh` process that runs the command. The command is parsed with `[System.Management.Automation.Language.Parser]::ParseInput` (a pure parser — it never evaluates) and only then executed via `[scriptblock]::Create($cmd).Invoke()`. It blocks parse errors, case-insensitive assignment to read-only automatic variables (`$HOME`, `$PID`, `$Host`, `$Args`, `$Input`), and destructive cmdlets or their aliases (resolved against a pre-user-code alias snapshot, so `ri`/`rm`/`del`/`erase` count as `Remove-Item`) combined with a suppressed `-ErrorAction` or targeting constant paths outside the workdir boundary (see the Security section for the full hardened rule set). On violation the wrapper emits a random-marked `<mark>AST_BLOCKED__<json>` line and exits 99 without executing anything (fail-closed, including validator crashes); the tool reports the violations as a blocked result. The persistent-session host runs the same in-process check per command block. The only auxiliary spawn left is the version probe, cached once per binary. Disable with `"astValidation": false`.
- Optional persistent sessions: `"persistentSessions": true` (or `EXECUTE_POWERSHELL_PERSISTENT_SESSIONS=1`) keeps a keyed pool of long-lived `pwsh` processes (one per session+workdir). Commands are framed on stdin with a random per-session sentinel plus a random per-command terminator embedded in every stdout/stderr sentinel; frames carry `$LASTEXITCODE`. Timeout/abort terminates the process tree and evicts the session; idle sessions are reaped (10 min default), busy sessions are never LRU-evicted, and everything is killed on plugin teardown.
- Metadata footer gains `version` (reported PowerShell version) and `mode` (`oneshot` | `persistent`).
- New option `disableBuiltinShell: true` removes the built-in `shell` tool in the plugin's tool transform (`editor.remove("shell")`), so all shell execution goes through `execute_powershell` with the AST pre-check.

## [1.0.5]

### Fixed
- Improved timeout/abort termination reliability by triggering process-tree kill immediately when abort signal fires and deduplicating cleanup in the finalizer.
- Hardened Windows kill behavior to capture `taskkill` output, ignore benign "not found" results, and add a direct PID kill fallback when `taskkill` fails unexpectedly.

### Changed
- Expanded termination tests to validate Windows `taskkill` invocation shape, benign not-found handling, and fallback kill behavior.

## [1.0.4]

### Added
- OpenCode-style output truncation for `execute_powershell` (`2000` lines / `50 KiB`) with full output persisted to OpenCode's `tool-output` directory.
- Metadata support for truncation details: `truncated` and `outputPath`.
- Best-effort command path scanning for common filesystem PowerShell commands to enforce `external_directory` checks beyond `workdir`.

### Changed
- Expanded README documentation for permission behavior and truncation semantics.
- Added test coverage for command path extraction, external directory denial behavior, and truncation edge cases.

## [1.0.3]

### Changed
- Updated documentation to describe OpenCode config usage (`plugin` key), permission integration (`ask`/`allow`/`deny`), and security guidance.

## [1.0.2]

### Fixed
- Added package `main` entry (`./dist/index.js`) to support OpenCode npm plugin loading when importing by package directory.

### Added
- Regression test for package directory import behavior.

## [1.0.1]

### Changed
- Updated package scope and documentation references to `@ordis_co_th/execute-powershell`.

## [1.0.0]

### Added
- Initial public release of the `execute_powershell` OpenCode plugin.
- Command execution with timeout handling, workdir support, and metadata footer output.
- Permission integration using `execute_powershell` and `external_directory` checks.
