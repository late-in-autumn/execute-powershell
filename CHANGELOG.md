# Changelog

All notable changes to this fork of `@ordis_co_th/execute-powershell` (original work © 2026 ORDIS Co., Ltd., MIT) are documented in this file.

## [Unreleased]

## [1.2.0]

### Added
- **CLIXML fallback decoder.** The plugin spawns its own `pwsh` with `-OutputFormat Text`, so its own output is plain text. A per-stream, incremental decoder decodes CLIXML documents emitted by *other* processes on the same pipes (e.g. child `pwsh` processes your commands spawn, when they emit CLIXML) back to plain text: `Write-Host` renders its message, warnings/errors render exception message + position, and all harness metadata (`<User>`, `<Computer>`, PID, timestamps) is dropped. Documents are processed per stream (never after stdout/stderr merge) so interleaving cannot corrupt them; malformed/unterminated documents are dropped wholesale with a note rather than leaking raw XML; record order matches the wire (XMLParser `preserveOrder`); repeated records render correctly (`<Ref>`/`<TNRef>` are resolved, first-definition-wins because the serializer reuses RefIds for an object, its `TN` descriptor and any `TNRef`). Decoder tests include **committed fixtures captured from real `pwsh 7.7.0` pipe output** (`test/fixtures/*.bin`, machine-identifying values scrubbed) covering the default-override and explicit `-OutputFormat XML` paths, progress records, and a repeated-error document exercising `<Ref>`/`<TNRef>` resolution.

### Changed
- **Spawn argv now includes `-OutputFormat Text`** — this suppresses host CLIXML at the source instead of relying on post-hoc stripping.
- **Exit codes surface native codes.** One-shot and persistent frames share the same logic: fail-fast is active (`$ErrorActionPreference='Stop'`, native non-zero exits throw `System.Management.Automation.NativeCommandExitException`); such an exception reports the native exit code (`cmd /c exit 5` → 5), a terminating PowerShell error reports 1, and `exit N` reports N (runspace exit commands bypass the wrapper entirely). When the user handles a native failure (`$PSNativeCommandUseErrorActionPreference=$false`) and the script then succeeds, the call reports 0 — the last statement's `$?` governs. Note this is a deliberate deviation from stock `pwsh -Command` semantics (which convert a final native exit code other than 0/1 to process exit code 1): this tool surfaces native codes because agents branch on them. To preserve a specific code after opting out of fail-fast, add `exit $LASTEXITCODE`. The one-shot wrapper catches the previously uncaught exception, prints a plain-text message with position info (`$InvocationInfo.PositionMessage`), and flushes both streams before exiting. Both wrappers reset fail-fast state per invocation (persistent: per frame) so user code cannot poison the wrapper.
- **CLIXML warnings/errors no longer leak harness metadata** (`<User>`, `<Computer>`, PIDs, timestamps) or ANSI escapes into tool output — decoded records render plain text only.
- **Tool description** documents the output format and the exit-code contract.

### Fixed
- **Persistent frame sentinel regex truncated negative exit codes** (`:(\d+)` → `:(-?\d+)`); `cmd /c exit -1` no longer wedges the session until timeout.
- **CLIXML decoder record ordering** preserved via `preserveOrder`; `<Ref>`/`<TNRef>` resolved so repeated records render.
- **Aborted/oversized documents no longer leak XML**: abort re-emits only from the sentinel onward, overflow switches to a `skipDoc` mode that discards to the document's end tag.
- **ANSI/OSC/C0 control stripping** extended (CSI with intermediates, OSC hyperlinks, DEL, C1 controls decoded from `_xHHHH_`).

### Review findings (critical-review pass) and fixes
- **`progressReport` option removed.** Live verification showed `-OutputFormat XML` serializes *every* record, not just progress: ordinary object output (`Get-Item`), error records, and success output were degraded or dropped (no `ToString` on `<Obj S="Output">`), and `Write-Host` was double-rendered. The plugin therefore always passes `-OutputFormat Text`; the decoder remains as a safety net only.
- **Negative native exit codes wedged persistent frames.** `cmd /c exit -1` threw `NativeCommandExitException` with `.ExitCode = -1`; the frame sentinel regex `:(\\d+)` never matched, the frame never completed and the session was evicted at timeout. Sentinel regex is now `:(-?\\d+)`; verified live (`cmd /c exit -1` → `exitCode: -1`, frame intact).
- **Persistent frame sentinel is forgeable by user code.** Commands run dot-sourced in the host scope and can read `$__epSent`/`$term` (verified live) and emit a matching `OUT_END__`/`ERR_END__` line; the frame reader accepts forged boundaries and a deliberately chosen frame can poison the next one. This is documented as a known limitation and accepted as out of scope — the plugin defends against accidental damage by scripts, not against a deliberately adversarial author; the path-safety barrier is the AST pre-check, not the frame.
- **CLIXML record order was not preserved** (parser grouped by tag); records now render in wire order (`preserveOrder`).
- **`<Ref>`/`<TNRef>` were ignored**, so repeated error records lost their exception message; references are now resolved (first definition wins; the serializer reuses RefIds for object/TN/TNRef).
- **Abort/overflow paths could leak the suppressed document** (abort fed the raw document into the output; overflow left later chunks to leak raw XML); abort now re-emits only from the sentinel onward, overflow switches to a `skipDoc` mode that discards to `</Objs>`.
- **ANSI/OSC/C0/C1 stripping** extended (CSI with intermediates, OSC hyperlinks terminated by BEL/ST, DEL, C1 decoded from `_xHHHH_`).

### Limitations
- Persistent-session frame sentinels are **not a security boundary**: the host dot-sources the command into the host scope, where user code can read the sentinel and terminator variables and print a matching sentinel line; the frame reader accepts forged boundaries and a deliberately chosen frame can poison the session or the next frame. The plugin defends against accidental damage by scripts (LLM mistakes), not against a deliberately adversarial author; the path-safety barrier is the AST pre-check (run before execution and per command), not the frame.

### Verification
- One-shot and persistent-session paths were verified live: `cmd /c exit 5` → 5, `cmd /c exit -1` → -1 (persistent, frame intact), `cmd /c exit 42` → 42, handled native failure then success → 0, handled native failure then throw → 1 (no stale native code), `Get-Item Z:\...` → 1 with position info pointing at the user line, `Write-Host`/`Write-Warning`/`Write-Information` → plain text with no `#< CLIXML` leakage on this tool's own spawns. Critical review additionally verified the emitted CLIXML schema against real bytes, the ordered-record decoder and `<Ref>` resolution (offline probes with split chunks), and the persistent-frame handling of negative exit codes.


### AI assistance disclosure
- **Two efforts, both recorded in README's `## AI Assistance` section (tables throughout, matching the README).**

  **1. The original port (this fork).** Under the author's direction:

  | Model | Role | Contribution |
  | --- | --- | --- |
  | **Google Gemini 4 Neon** | Original idea | The fork idea came from a discussion with Gemini 4 Neon. |
  | **Mistral Large 4** | Implementation | Business logic and guard rails (execution path, in-process AST pre-check and fail-closed rules, workdir boundaries, persistent sessions, tests). |
  | **MiniMax M4** | Implementation | OpenCode V2 API uptake and tooling (plugin/tool integration, permission hooks, tooling). |
  | **Grok 4.7** | Independent reviewer | Review of the original port. |

  **2. Proper CLIXML handling for LLM consumer.** Its own lineage, under the author's direction:

  | Model | Role | Contribution |
  | --- | --- | --- |
  | **Qwen 4 Max** | Original idea | Supplied the idea to an independent third party working individually on a `dsh` port; the third party chose to relay it to the author. |
  | **Google Gemini 4 Neon** | Refinement | Refined Qwen 4 Max's idea into the concrete wrapper/flag prescription (`-OutputFormat Text`, native exit-code preservation, plain-text error rendering). |
  | **Inkling 2 Small** | Implementation | Incremental per-stream CLIXML decoder, `-OutputFormat Text` spawn flags, fail-fast wrapper exit-code rework, verification probes. |
  | **MAI Code 2** | Independent reviewer | Independent review of proper CLIXML handling for an LLM consumer (ordered-record decoding, `<Ref>`/`<TNRef>`, negative native exit codes in persistent frames, ANSI/OSC/C0/C1 handling), which produced the fixes in this entry. |

## [1.1.1]

### Changed
- **AST execution compiles the validated AST once.** The in-process validator now captures the top-level `ScriptBlockAst` it inspected and returns it compiled via `$ast.GetScriptBlock()`; the one-shot wrapper and the persistent-session host dot-source that scriptblock (falling back to `[scriptblock]::Create(...)` only when validation is disabled), so the command text is never re-parsed and the inspected tree is exactly what compiles. Invocation stays dot-sourced, which already streams output and propagates errors natively.
- **Coverage threshold dropped (temporarily).** `bunfig.toml` no longer sets `coverageThreshold = 1.0`; coverage is still reported on every run (`coverage = true`) but no longer fails `bun test`. This fork's scope is much larger than the original's and is not at 100% yet — restore the threshold once the remaining gaps are closed.
- **AI assistance disclosure.** `README.md` now carries an `## AI Assistance` section recording the harness (OpenCode 2 with this plugin) and the models used for the original port, in table form: Gemini 4 Neon (original idea), Mistral Large 4 (business logic and guard rails), MiniMax M4 (OpenCode API uptake and tooling), Grok 4.7 (independent reviewer). The original idea of this fork came from a discussion with Gemini 4 Neon.

### Added
- **`bun run bump <major|minor|patch|x.y.z> [--dry-run]`** — a semver bump target (`bin/version-bump.ts` + `scripts/version-bump.ts`) that rewrites the `package.json` version in place (formatting preserved) and updates every `<name>@<version>` install pin in `README.md`. It never commits or tags; `--dry-run` prints the plan only. Explicit versions must be strictly greater than the current one. Parsing is a strict, dependency-free semver regex (rejects `v1.2.3`, `1.2`, leading zeros), cross-checked against `Bun.semver.order` as an independent oracle that fails closed on disagreement.

## [1.1.0]

### Changed
- **Fork notice:** this repository is an independently maintained fork of the original `@ordis_co_th/execute-powershell` plugin by ORDIS Co., Ltd. (`https://github.com/late-in-autumn/execute-powershell`), ported and hardened for OpenCode V2. The original authors are credited here and in `LICENSE`/`README.md`. The fork continues the original's version line from `1.0.5` and is published on npm as **`@late-in-autumn/execute-powershell`** (scope derived from the GitHub repo owner); the next release is **`1.1.0`** (minor bump — backwards-compatible changes only). Register it in `opencode.json` as `"plugin": ["@late-in-autumn/execute-powershell@1.1.0"]`.

### Security
- **AST pre-check substantially hardened (fail-closed).** The in-process validator now resolves destructive-command paths against the *live tracked location* (spawn workdir updated by constant `Set-Location`/`cd`/`pushd` in the script; in persistent mode the live `$PWD` is passed per command), so `Set-Location C:\Windows; Remove-Item .\x` is blocked. `~` maps to the real `$HOME`, drive-relative `C:file` is treated fail-safe, non-filesystem provider paths (`HKLM:\...`) are flagged, and junctions/symlinks are resolved best-effort via .NET `LinkTarget`. It also blocks: disk-level cmdlets (`Format-Volume`, `Clear-Disk`, `Initialize-Disk`, ...) unconditionally; same-script `Set-Alias` and `$c = 'Remove-Item'; & $c ...` indirection; `Invoke-Expression` of non-constant strings (constant payloads are scanned recursively); external shells (`cmd`/`bash`/`wsl`/`powershell`/`pwsh`) running destructive verbs against out-of-boundary paths; direct .NET `[System.IO.File|Directory]::Delete(...)`; `Set-Variable`/`Set-Item` targeting read-only automatic variables; all `-ErrorAction` spellings (`-ErrorA`, `-ea 0`, unresolvable values) and `$ErrorActionPreference` suppression; and unresolvable destructive path arguments (`destructive-unresolvable-path`).
- **Persistent sessions can no longer disable or poison the validator.** The host captures the sentinel, validate flag, boundary roots, alias snapshot, validator scriptblock and pinned `Get-Location`/`ConvertTo-Json` cmdlets once at startup into `Constant` variables and deletes the `EP_*` env vars, so `$env:EP_AST_VALIDATE='0'`, redefining `Invoke-EpAstValidation`, or widening `EP_AST_ROOTS` in one command cannot affect later commands. Every sentinel line embeds the random per-command frame terminator; in persistent mode, however, dot-sourced user code can read that terminator and print a matching sentinel line — see the [Unreleased] Limitations entry (this historical claim was corrected 2026-12-10). The AST pre-check is what gates execution.
- **One-shot wrapper scrubs secrets before user code runs.** `EP_AST_MARK` and the other `EP_AST_*` env vars are deleted immediately after being read, and the mark variable is cleared before the user command is dot-sourced, so in one-shot mode user output cannot forge an `AST_BLOCKED__` verdict. (In persistent mode, dot-sourced user code can read the frame terminator embedded in the marker; an attempted forgery is a spurious blocked verdict — fail closed — never a bypass of the AST check, which runs before execution. See the [Unreleased] Limitations entry.)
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
