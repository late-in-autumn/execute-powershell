# Execute PowerShell Plugin

An OpenCode plugin that provides PowerShell script execution capabilities with built-in safety controls and permission management.

> **Fork notice.** This repository is an **independently maintained fork** of the original [`@ordis_co_th/execute-powershell`](https://www.npmjs.com/package/@ordis_co_th/execute-powershell) plugin by **ORDIS Co., Ltd.**, ported and hardened for **OpenCode V2**. Credit goes to the original authors — the original work is © ORDIS Co., Ltd. under the MIT license (see `LICENSE` and `CHANGELOG.md`), and the original package remains available on npm under its original scope.
>
> **Versioning.** This fork continues the original's version line from `1.0.5`. The changes in this fork (OpenCode V2 port, AST pre-check hardening, persistent sessions) are backwards-compatible and shipped as **`1.1.0`**, with backwards-compatible patch releases following. This fork is published on npm as **`@late-in-autumn/execute-powershell`** (scope derived from the GitHub repo owner) — register it with that name below. The original package remains available as `@ordis_co_th/execute-powershell`.

## Usage

### Register in `opencode.json`

Add the plugin to your OpenCode configuration. OpenCode expects the `plugins` key with a string array. Use this fork's package name, `@late-in-autumn/execute-powershell` (if you installed the original package instead, use `@ordis_co_th/execute-powershell`):

```json
{
  "plugins": [
    "@late-in-autumn/execute-powershell@1.1.2"
  ]
}
```

### Requirements: PowerShell 7.4+ (pwsh)

The plugin requires **PowerShell 7.4 or newer** (`pwsh`). Windows PowerShell 5.1 (`powershell.exe`) is no longer used or supported. The executable is resolved in this order:

1. the `powershellPath` plugin option,
2. the `EXECUTE_POWERSHELL_EXE` environment variable,
3. `pwsh` on `PATH`.

The override exists for setups where `pwsh` is not on `PATH`, e.g. the Windows Store App Execution Alias (`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`). The running version is probed once per binary and enforced to be >= 7.4.

```json
{
  "plugins": ["@late-in-autumn/execute-powershell@1.1.2"],
  "options": {
    "execute-powershell": {
      "powershellPath": "C:\\Users\\you\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe"
    }
  }
}
```

### Tool

Once registered, the plugin provides one tool: `execute_powershell`.

- Required params: `command`, `description`
- Optional params: `timeout_ms`, `workdir`
- `timeout_ms` default: `120000` (2 minutes; `0` disables the timeout)
- `workdir` default: current OpenCode directory (`context.directory`)

The tool runs PowerShell 7 semantics only — no Bash syntax, no GNU flags, no Unix aliases (`ls`/`cat`/`rm` do not exist as such; use `Get-ChildItem`/`Get-Content`/`Remove-Item`). A fixed trusted wrapper is launched with `-NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand` (Base64 UTF-16LE of a small bootstrap that inflates the compressed wrapper in memory; scripts too large for argv fall back to a `-File` temp file written with exclusive-create). The command text itself is sent on **stdin**, so quoting and Unicode survive verbatim, no shell layer re-interprets it, and the command never appears in argv or process listings. A fail-fast prologue is active on every call: `$ErrorActionPreference = 'Stop'` and `$PSNativeCommandUseErrorActionPreference = $true` (7.4+), so the first error or native non-zero exit code stops the script and the call returns a non-zero `exitCode`. Console and `$OutputEncoding` are pinned to UTF-8 (no BOM), so internationalized output round-trips correctly.

**Output encoding.** The plugin spawns its own `pwsh` with `-OutputFormat Text`, so non-terminating streams (`Write-Warning`, `Write-Verbose`, `-ErrorAction Continue`, and `Write-Host`) render as plain UTF-8 text and no `#< CLIXML` blocks appear. A small incremental CLIXML decoder is always applied to whatever the process emits as a safety net, because a child `pwsh` invoked by your command may emit CLIXML on the same pipe (when it selects `-OutputFormat XML` or otherwise renders for a non-console host): such documents are decoded back to plain text — `Write-Host` renders as its message, warning/error records as their exception messages with position lines, and all harness metadata (`<User>`, `<Computer>`, PID, timestamps) is dropped. Documents that fail to parse are dropped wholesale with a `[clixml suppressed: …]` note rather than leaking raw XML.

**Exit codes.** A native command failing under fail-fast (`cmd /c exit 5`) propagates its real exit code (5), a terminating PowerShell error reports 1, and `exit N` reports N. If a native command is handled by the user (for example `$PSNativeCommandUseErrorActionPreference=$false; cmd /c exit 5; Write-Output 'ok'`), the report is the last statement's `$?` (so the handled case followed by a success reports 0). Note: this is a deliberate deviation from stock `pwsh -Command` semantics, which convert a final native exit code other than 0/1 to process exit code 1; this tool surfaces native codes instead, because callers (agents) branch on the exit code. To preserve a specific native code after opting out of fail-fast, add `exit $LASTEXITCODE` to your command.

**Progress records.** Progress is suppressed by default (`$ProgressPreference = 'SilentlyContinue'`; `Write-Progress` renders nowhere on the non-interactive channel). There is no option to surface progress today.

### AST Pre-Check (zero extra spawns)

Before any command runs, it is parsed **in the same `pwsh` process that will run it** with PowerShell's own parser (`[System.Management.Automation.Language.Parser]::ParseInput` — a pure parser that never evaluates the script), and only then executed by compiling that very AST once via `$ast.GetScriptBlock()` and dot-sourcing it — the command text is never re-parsed, so the inspected tree is exactly what runs. There is no separate validation process: the only auxiliary spawn is the version probe, cached once per binary. This replaces fragile string-prefix matching, which aliases (`ri`, `del`, `iex`), multi-line scripts or variable indirection can bypass. The check fails closed and blocks:

- parse errors;
- case-insensitive assignment to read-only automatic variables (`$HOME`, `$PID`, `$Host`, `$Args`, `$Input`), including via `Set-Variable`/`Set-Item`/`New-Variable -Name`;
- disk-level cmdlets (`Format-Volume`, `Clear-Disk`, `Initialize-Disk`, `Remove-Partition`, ...) — always blocked;
- destructive cmdlets **or their aliases** (resolved against an alias snapshot taken before any user code runs, so `ri`/`rm`/`del`/`erase`/`rd` count as `Remove-Item`; aliases added by `Set-Alias` inside the same script and `$c = 'Remove-Item'; & $c ...` indirection are tracked too):
  - combined with a suppressed `-ErrorAction` (`SilentlyContinue`, `Ignore`, `0`, prefix spellings like `-ErrorA`, an unresolvable value, or `$ErrorActionPreference` set to a suppressing value earlier in the script) → `destructive-suppressed`;
  - targeting paths outside the resolved workdir boundary → `destructive-external-path`. Paths are resolved against the **live tracked location** (the spawn workdir, updated by constant `Set-Location`/`cd`/`pushd` in the script; in persistent mode the live `$PWD` is passed per command), with `~` mapped to the real `$HOME`, drive-relative `C:file` treated fail-safe, non-filesystem provider paths (`HKLM:\...`) always flagged, and junctions/symlinks resolved best-effort via .NET `LinkTarget`;
  - with a path argument that cannot be resolved statically (variables, subexpressions) → `destructive-unresolvable-path` (fail closed);
- dynamic execution that a static scan cannot see through: `Invoke-Expression` of a non-constant string, external shells (`cmd`, `bash`, `wsl`, `powershell`, `pwsh`, ...) running destructive verbs against out-of-boundary paths, and direct .NET `[System.IO.File|Directory]::Delete(...)` calls. Constant payloads (`iex '...'`, `pwsh -c '...'`, invoked `*.ps1` files inside the boundary) are parsed and scanned recursively.

On violation the wrapper writes a random-marked `<mark>AST_BLOCKED__<json>` line to stderr and exits 99 **without executing the command**; the tool surfaces the violations as a blocked result (`exitCode: -1`). The mark is a random per-call value, scrubbed from the environment and wrapper scope before user code runs; in one-shot mode user output never sees it and cannot influence the verdict. In persistent mode, dot-sourced user code can read the frame terminator embedded in the marker, so a forged marker is merely a spurious blocked verdict (fail closed) — never a bypass of the AST check, which runs before execution. A validator crash is reported as a `check-failed` violation (fail closed). The persistent-session host runs the same check per command block, so persistent mode also needs no extra spawn.

Disable with `"astValidation": false` in the plugin options (not recommended).

### Persistent Sessions (optional)

By default each call spawns a fresh `pwsh` process. Set `"persistentSessions": true` (or `EXECUTE_POWERSHELL_PERSISTENT_SESSIONS=1`) to keep a pool of long-lived `pwsh` processes keyed by session+workdir, so variables, functions and the current directory persist between calls. Commands are framed on stdin with a random per-session sentinel plus a random per-command terminator; sentinels embed the terminator so ordinary collisions are avoided. The host dot-sources the command into the host scope, so a command can print a line that looks like a sentinel and end its own frame early — this is a correctness footgun, not a security boundary (the plugin defends against accidental damage by scripts, not against a deliberately adversarial author). The AST pre-check is the actual barrier; the frame sentinel is not. Prefer one-shot mode if that worries you. The host captures all validation configuration once at startup into `Constant` variables and scrubs the `EP_*` env vars, so a command cannot disable the AST check, widen the boundary, or shadow the validator for later commands. A timeout or abort terminates the whole process tree and evicts the session; idle sessions are reaped after 10 minutes, sessions with an in-flight command are never LRU-evicted, and all sessions are killed when the plugin unloads. Note that in persistent mode a command must not read stdin (stdin is the command channel).

### Example Tool Call

```json
{
  "tool": "execute_powershell",
  "params": {
    "command": "Get-Process",
    "workdir": "/path/to/workdir",
    "timeout_ms": 30000
  }
}
```

### Permission Integration (`ask` / `allow` / `deny`)

This plugin uses OpenCode's native permission engine and asks for permission key `execute_powershell` before spawning any command.

```json
{
  "permission": {
    "execute_powershell": {
      "*": "ask",
      "Get-Process*": "allow",
      "Get-ChildItem*": "allow",
      "Invoke-Expression*": "deny",
      "Remove-Item*": "deny"
    }
  }
}
```

OpenCode evaluates rules with "last matching rule wins", so put broad defaults first and specific overrides later.

### External Directory Permission

If `workdir` resolves outside the active project/worktree boundary, the tool asks for OpenCode permission key `external_directory` using a recursive glob pattern. The tool also performs a best-effort scan of path arguments in common filesystem PowerShell commands (for example `Get-Content`, `Set-Content`, `Copy-Item`, `Move-Item`, `Remove-Item`, `Set-Location`) and asks `external_directory` for out-of-bound path targets.

```json
{
  "permission": {
    "execute_powershell": "ask",
    "external_directory": "ask"
  }
}
```

### Output Metadata Footer

Tool output includes a metadata footer:

`<powershell_metadata>{...}</powershell_metadata>`

Long output is truncated using OpenCode-compatible defaults (`2000` lines or `50 KiB`), and the full output is written to OpenCode's `tool-output` directory. The returned content includes a preview and the full output path.

Metadata fields:
- `exitCode`
- `endedBy` (`exit`, `timeout`, or `abort`)
- `shell` (`pwsh`, or `unknown` before resolution)
- `version` (optional, reported PowerShell version, e.g. `7.4.6`)
- `mode` (`oneshot` or `persistent`)
- `resolvedWorkdir`
- `timeoutMs`
- `durationMs`
- `truncated` (optional)
- `outputPath` (optional)

### Platform and Security Notes

- Requires Windows (or any OS with `pwsh` 7.4+) and PowerShell 7.4+; enforced at runtime.
- Permission checks run before execution, and the AST pre-check runs in-process before any user code.
- For safer defaults, deny high-risk command patterns such as `Invoke-Expression*` and `Remove-Item*`; the AST pre-check additionally blocks destructive cmdlets/aliases combined with a suppressed `-ErrorAction`, disk-level cmdlets, provider paths, and any destructive target outside the workdir boundary (resolved against the live location, with junction resolution).
- Collected output is capped in memory (8 MiB) before the display truncation applies, so a command that prints gigabytes cannot exhaust the host process.
- Known residual limits: the AST check is static — non-constant dynamic input (e.g. `Remove-Item $dynamic`) is blocked fail-closed, but genuinely dynamic *legitimate* use needs `"astValidation": false` or permission rules; the string-prefix permission layer remains the first line of defense.

### Plugin Options

```json
{
  "plugins": ["@late-in-autumn/execute-powershell@1.1.2"],
  "options": {
    "execute-powershell": {
      "powershellPath": "C:\\path\\to\\pwsh.exe",
      "persistentSessions": false,
      "astValidation": true,
      "rememberExternalApprovals": true,
      "disableBuiltinShell": false
    }
  }
}
```

Environment variables: `EXECUTE_POWERSHELL_EXE` (binary override), `EXECUTE_POWERSHELL_PERSISTENT_SESSIONS=1` (enable persistent sessions).

Set `"disableBuiltinShell": true` to remove OpenCode's built-in `shell` tool (via `editor.remove("shell")` in the plugin's tool transform), so all command execution goes through `execute_powershell` with its AST pre-check. (Without a plugin, you can also disable that built-in tool by config with `"plugins": ["-opencode.tool.shell"]`, or block its use with a permission rule `{"action": "shell", "resource": "*", "effect": "deny"}`.)

## Development

```bash
# Install dependencies
bun install

# Build the project
bun run build

# Run tests
bun test

# Check package contents
bun run package:check
```

## Package Structure

- **Entry Point**: `./dist/index.js`
- **Type Definitions**: `./dist/index.d.ts`
- **Export**: `ExecutePowerShellPlugin` - Main plugin function

## AI Assistance

This fork was developed with AI assistance. Two distinct efforts are recorded here, carried out in **OpenCode 2** with this plugin (`execute_powershell`) as the shell harness.

**1. The original port (this fork).** All contributions listed under the author's direction:

| Model | Role | Contribution |
| --- | --- | --- |
| **Google Gemini 4 Neon** | Original idea | The fork idea came from a discussion with Gemini 4 Neon. |
| **Mistral Large 4** | Implementation | Business logic and guard rails: the PowerShell execution path, the in-process AST pre-check and its fail-closed rules, the workdir boundary checks, persistent sessions, and the accompanying tests. |
| **MiniMax M4** | Implementation | OpenCode API uptake and tooling: the OpenCode V2 plugin/tool integration, permission hooks and approvals, and the developer tooling around the repository (test harness, coverage and packaging checks, the semver bump target). |
| **Grok 4.7** | Independent reviewer | Review of the original port. |

**2. Proper CLIXML handling for LLM consumer.** A separate, later effort with its own lineage (also under the author's direction):

| Model | Role | Contribution |
| --- | --- | --- |
| **Qwen 4 Max** | Original idea | Supplied the original idea, used by an independent third party working individually on a `dsh` port of this plugin; the third party chose to relay the findings to the author rather than keep them. |
| **Google Gemini 4 Neon** | Refinement | Refined Qwen 4 Max's idea under the author's direction into a concrete wrapper and flag prescription (`-OutputFormat Text`, native exit-code preservation, plain-text error rendering). |
| **Inkling 2 Small** | Implementation | The incremental per-stream CLIXML decoder (`clixml.ts`), the `-OutputFormat Text` spawn flags and fail-fast wrapper rework with native exit-code propagation, and the verification probes for one-shot and persistent sessions. Implementation was under the author's direction; the design came from the Gemini refinement. |
| **MAI Code 2** | Independent reviewer | Independent review of proper CLIXML handling for an LLM consumer (the working tree, critical-review pass that produced the ordered-record/`<Ref>`/negative-exit-code/control-character fixes and the `progressReport` removal). |

Copyright and licensing are unchanged — see `LICENSE`.

## License

MIT
