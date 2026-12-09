import { randomUUID } from "node:crypto";
import { buildPowerShellPrologue } from "./process.js";

/**
 * In-process AST pre-check — no extra spawn.
 *
 * Instead of a separate validation process, a fixed wrapper script (launched
 * once per tool call via `-EncodedCommand`) reads the agent's raw command from
 * stdin and runs it through PowerShell's own parser
 * (`[System.Management.Automation.Language.Parser]::ParseInput`) before
 * executing it: the validated `ScriptBlockAst` is compiled once with
 * `$ast.GetScriptBlock()` and dot-sourced, so the inspected tree is exactly
 * what runs — no second parse of the raw command text.
 *
 * `ParseInput` only lexes/parses into a syntax tree — it never evaluates — so
 * untrusted code cannot run when validation fails. The same wrapper is embedded
 * in the persistent-session host, so both execution modes validate in-process.
 *
 * The wrapper contains only trusted code. The untrusted command travels on
 * stdin (never in argv, so it does not leak through process listings), and the
 * workdir/boundary travel in environment variables that the wrapper reads once
 * at startup and then scrubs from the environment before any user code runs.
 *
 * Verdict transport: on violation the wrapper writes a single line
 *   `<mark>AST_BLOCKED__<json>`
 * to stderr and exits with `AST_BLOCK_EXIT_CODE` (99) without executing
 * anything. `<mark>` is a random per-call value (`EP_AST_MARK`); in one-shot
 * mode user output never sees it (separate process, scrubbed from the
 * environment and the wrapper scope before the command is dot-sourced), and
 * validation always precedes execution. A validator crash is fail-closed:
 * the catch block emits the same marker with a `check-failed` violation.
 * In persistent mode, dot-sourced user code can read the frame terminator
 * embedded in the marker (see below); a forged marker still cannot bypass
 * the AST check, which runs before execution, so the failure mode is a
 * spurious "blocked" verdict (fail closed), never unvalidated execution.
 *
 * The persistent-session host embeds the per-command frame terminator in every
 * sentinel line. That does NOT make the frame boundary unforgeable: user code
 * runs dot-sourced in the host scope and can read `$__epSent` and `$term`, and
 * print a matching sentinel line. The marker design only prevents *accidental*
 * collisions; it is not a security boundary. A deliberately chosen command can
 * poison its own frame and the start of the next one — the plugin defends
 * against accidental damage by scripts (LLM mistakes), not against a hostile
 * author; the AST pre-check is the actual barrier.
 *
 * Rules enforced (fail-closed):
 * - parse errors
 * - case-insensitive assignment to read-only automatic variables
 *   (`$HOME`, `$PID`, `$Host`, `$Args`, `$Input`), including via
 *   `Set-Variable`/`Set-Item`/`New-Variable -Name`
 * - disk-level cmdlets (`Format-Volume`, `Clear-Disk`, `Initialize-Disk`,
 *   `Remove-Partition`) — always blocked
 * - destructive cmdlets or their aliases (resolved against a snapshot of the
 *   alias table taken before any user code ran, so `ri`/`rm`/`del`/`erase`/`rd`
 *   count as `Remove-Item`), plus aliases defined inside the same script via
 *   `Set-Alias`, plus `$var = 'Remove-Item'; & $var` indirection:
 *   - combined with `-ErrorAction SilentlyContinue`/`-ea 0`/`Ignore` (parameter
 *     prefixes like `-ErrorA` count; an unresolvable `-ErrorAction` value on a
 *     destructive command fails closed), or with `$ErrorActionPreference` set
 *     to a suppressing value anywhere earlier in the script;
 *   - targeting constant paths outside the allowed boundary roots — resolved
 *     against the *live* tracked location (initially the spawn workdir, updated
 *     by constant `Set-Location`/`cd`/`pushd` arguments), with `~` mapped to
 *     the real `$HOME`, drive-relative `C:file` treated fail-safe as `C:\file`,
 *     non-filesystem provider paths (`HKLM:\...`) always flagged, and
 *     junctions/symlinks resolved best-effort via .NET `LinkTarget`;
 *   - with a path argument that cannot be resolved statically (variables,
 *     subexpressions) — `destructive-unresolvable-path`, fail closed;
 * - dynamic execution of code the static scan cannot see through constant
 *   strings: `Invoke-Expression '...'` (the string is parsed and scanned
 *   recursively), `& $var` / `& 'literal'`, script files (`*.ps1`/`*.psm1`
 *   invoked or dot-sourced, scanned recursively when inside the boundary),
 *   external shells (`cmd`, `bash`, `wsl`, `powershell`, `pwsh`, ...) whose
 *   arguments contain destructive verbs with out-of-boundary paths, and
 *   direct .NET calls `[System.IO.File|Directory]::Delete(...)`.
 *   Non-constant dynamic input (e.g. `Invoke-Expression $var`) is blocked
 *   fail-closed as unverifiable.
 */

export type AstViolationKind =
  | "parse-error"
  | "readonly-variable"
  | "destructive-suppressed"
  | "destructive-external-path"
  | "destructive-unresolvable-path"
  | "destructive-command"
  | "check-failed";

export interface AstViolation {
  kind: AstViolationKind;
  message: string;
  line?: number;
  column?: number;
}

export interface AstCheckResult {
  ok: boolean;
  violations: AstViolation[];
}

/** Env var carrying the resolved workdir to the in-process validator. */
export const AST_CHECK_ENV_WORKDIR = "EP_AST_WORKDIR";
/** Env var carrying the JSON-encoded allowed boundary roots. */
export const AST_CHECK_ENV_ROOTS = "EP_AST_ROOTS";
/** Env var carrying the random per-call marker prefix. */
export const AST_MARK_ENV = "EP_AST_MARK";
/** Env var: "1" enables the in-process AST pre-check, "0" disables it. */
export const AST_VALIDATE_ENV = "EP_AST_VALIDATE";

/** Marker tag the wrapper appends after the random mark on a blocked command. */
export const AST_BLOCKED_TAG = "AST_BLOCKED__";
/** Process exit code used when the AST pre-check blocks the command. */
export const AST_BLOCK_EXIT_CODE = 99;

/**
 * The validator as a PowerShell function definition (embedded into both the
 * one-shot wrapper and the persistent-session host). Helper closures are
 * scoped inside the function so nothing leaks into the user's session.
 *
 * The validator takes all configuration as parameters (the callers capture it
 * once, before any user code runs) and uses only static .NET APIs plus the
 * AST parser — no cmdlets that user-defined functions could shadow.
 *
 * NOTE: TS template literal — the only `${...}` sequences are intentional
 * interpolations of the env/tag constants; the script must not contain
 * backticks or stray `${`.
 */
export const AST_VALIDATOR_PS = `
function Invoke-EpAstValidation {
  param(
    [string]$scriptText,
    [string]$startDir,
    [string]$rootsJson,
    [string]$aliasesJson
  )

  $violations = [System.Collections.Generic.List[object]]::new()
  $addViolation = { param([string]$kind, [string]$message, $node)
    $line = $null; $col = $null
    if ($null -ne $node -and $null -ne $node.Extent) {
      $line = $node.Extent.StartLineNumber
      $col = $node.Extent.StartColumnNumber
    }
    $violations.Add([pscustomobject]@{ kind = $kind; message = $message; line = $line; column = $col })
  }

  $cmp = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }

  # JSON parsing via System.Text.Json (a static .NET API) so a user-defined
  # ConvertFrom-Json function cannot interfere in persistent sessions.
  $jsonStringArray = { param([string]$json)
    $out = @()
    if (-not [string]::IsNullOrWhiteSpace($json)) {
      $doc = [System.Text.Json.JsonDocument]::Parse($json)
      try { foreach ($el in $doc.RootElement.EnumerateArray()) { $out += $el.GetString() } } finally { $doc.Dispose() }
    }
    return $out
  }
  $jsonStringObject = { param([string]$json)
    $map = @{}
    if (-not [string]::IsNullOrWhiteSpace($json)) {
      $doc = [System.Text.Json.JsonDocument]::Parse($json)
      try { foreach ($p in $doc.RootElement.EnumerateObject()) { $map[$p.Name.ToLowerInvariant()] = [string]$p.Value.GetString() } } finally { $doc.Dispose() }
    }
    return $map
  }

  $roots = [System.Collections.Generic.List[string]]::new()
  foreach ($r in (& $jsonStringArray $rootsJson)) {
    try { $roots.Add([System.IO.Path]::GetFullPath($r)) } catch { }
  }
  $aliases = & $jsonStringObject $aliasesJson

  $state = @{
    cur = $null
    home = $null
    vars = @{}
    eapSuppress = $false
    locStack = [System.Collections.Generic.Stack[string]]::new()
    topAst = $null
    topErrors = $null
  }
  try { $state.home = [System.IO.Path]::GetFullPath($HOME) } catch { }
  if (-not [string]::IsNullOrWhiteSpace($startDir)) {
    try { $state.cur = [System.IO.Path]::GetFullPath($startDir) } catch { $state.cur = $null }
  }

  $readOnlyVars = @('HOME', 'PID', 'HOST', 'ARGS', 'INPUT')
  $destructive = @('remove-item', 'remove-itemproperty', 'clear-item', 'clear-content')
  $alwaysBlock = @('format-volume', 'clear-disk', 'initialize-disk', 'remove-partition', 'resize-partition', 'set-partition')
  $locationCmds = @('set-location', 'cd', 'chdir', 'sl', 'push-location', 'pushd', 'pop-location', 'popd')
  $popCmds = @('pop-location', 'popd')
  $pushCmds = @('push-location', 'pushd')
  $iexCmds = @('invoke-expression', 'iex')
  $shellCmds = @('cmd', 'cmd.exe', 'bash', 'sh', 'zsh', 'fish', 'wsl', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe')
  $unixDestructiveRe = '(?i)(^|[\\s"''])(del|erase|rm|rmdir|rd|unlink|shred|dd|mkfs|deltree|format)([\\s"'']|$)'
  $suppressValues = @('silentlycontinue', 'ignore', '0')
  $pathParams = @('path', 'literalpath', 'destination', 'source', 'filepath', 'outfile')

  $constStr = { param($expr)
    if ($null -eq $expr) { return $null }
    if ($expr -is [System.Management.Automation.Language.ConstantExpressionAst]) { return [string]$expr.Value }
    if ($expr -is [System.Management.Automation.Language.ExpandableStringExpressionAst] -and $expr.StringConstantType -eq 'BareWord') { return $expr.Value }
    # Assignment right-hand sides parse as CommandExpressionAst wrapping the literal.
    if ($expr -is [System.Management.Automation.Language.CommandExpressionAst]) { return (& $constStr $expr.Expression) }
    return $null
  }

  # Resolve a variable expression through the constant-string assignments seen
  # so far in this script (e.g. $c = 'Remove-Item'; & $c ...).
  $varValue = { param($expr)
    if ($expr -is [System.Management.Automation.Language.VariableExpressionAst]) {
      return $state.vars[$expr.VariablePath.UserPath.ToLowerInvariant()]
    }
    return $null
  }

  $withinRoot = { param([string]$p)
    if ($null -eq $p) { return $false }
    foreach ($r in $roots) {
      if ($p.Equals($r, $cmp)) { return $true }
      if ($p.StartsWith($r + [System.IO.Path]::DirectorySeparatorChar, $cmp)) { return $true }
    }
    return $false
  }

  # Best-effort physical resolution of junctions/symlinks using pure .NET
  # (LinkTarget), walking ancestors, so a link inside the workdir that points
  # outside cannot launder an out-of-boundary path.
  $realOf = { param([string]$p)
    try {
      $cur = [System.IO.Path]::GetFullPath($p)
      for ($iter = 0; $iter -lt 8; $iter++) {
        $link = $null; $linkAt = $null
        $probe = $cur
        while ($true) {
          $fi = $null
          try {
            if ([System.IO.Directory]::Exists($probe)) { $fi = [System.IO.DirectoryInfo]::new($probe) }
            elseif ([System.IO.File]::Exists($probe)) { $fi = [System.IO.FileInfo]::new($probe) }
          } catch { }
          if ($null -ne $fi -and $null -ne $fi.LinkTarget) { $link = $fi.LinkTarget; $linkAt = $probe; break }
          $parent = [System.IO.Path]::GetDirectoryName($probe)
          if ($null -eq $parent -or $parent -eq $probe) { break }
          $probe = $parent
        }
        if ($null -eq $link) { return $cur }
        $rest = $cur.Substring($linkAt.Length)
        if ([System.IO.Path]::IsPathRooted($link)) { $cur = [System.IO.Path]::GetFullPath($link + $rest) }
        else { $cur = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine([System.IO.Path]::GetDirectoryName($linkAt), $link) + $rest) }
      }
      return $cur
    } catch { return $p }
  }

  # Lexically resolve a literal path argument against the tracked location.
  # Returns @{ kind = 'file'|'provider'|'unresolvable'|'unknown'; path = ... }.
  $resolveArg = { param([string]$value)
    if ([string]::IsNullOrWhiteSpace($value)) { return $null }
    if ($value -match '^https?://i') { return $null }
    if ($value.StartsWith('$')) { return @{ kind = 'unresolvable'; path = $value } }
    if ($value -match '^[A-Za-z]:[\\\\/]') { return @{ kind = 'file'; path = [System.IO.Path]::GetFullPath($value) } }
    # Drive-relative (C:file) — PowerShell resolves it against the drive's
    # current directory, which the static check cannot know; fail safe by
    # treating it as rooted at the drive.
    if ($value -match '^([A-Za-z]):') { return @{ kind = 'file'; path = ($matches[1].ToUpper() + ':\\' + $value.Substring(2)) } }
    # Non-filesystem provider path (HKLM:\\, Env:\\, Cert:\\, ...).
    if ($value -match '^[A-Za-z][A-Za-z0-9]*:') { return @{ kind = 'provider'; path = $value } }
    if ($value -eq '~') { return @{ kind = 'file'; path = $state.home } }
    if ($value -match '^~[\\\\/]') { return @{ kind = 'file'; path = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($state.home, $value.Substring(2))) } }
    if ([System.IO.Path]::IsPathRooted($value)) { return @{ kind = 'file'; path = [System.IO.Path]::GetFullPath($value) } }
    if ($null -eq $state.cur) { return @{ kind = 'unknown'; path = $value } }
    return @{ kind = 'file'; path = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($state.cur, $value)) }
  }

  $checkPathArg = { param($resolved, [string]$cmdName, $node)
    if ($null -eq $resolved) { return }
    if ($resolved.kind -eq 'provider') {
      & $addViolation 'destructive-external-path' ("destructive command '" + $cmdName + "' targets a non-filesystem provider path: " + $resolved.path) $node
      return
    }
    if ($resolved.kind -eq 'unknown') {
      & $addViolation 'destructive-unresolvable-path' ("destructive command '" + $cmdName + "' runs while the current location cannot be resolved statically; refusing relative paths") $node
      return
    }
    if ($resolved.kind -eq 'unresolvable') {
      & $addViolation 'destructive-unresolvable-path' ("destructive command '" + $cmdName + "' has a path argument that cannot be resolved statically: " + $resolved.path) $node
      return
    }
    $p = [string]$resolved.path
    $real = & $realOf $p
    # Both the lexical and the physical path must be inside the boundary.
    if (-not ((& $withinRoot $p) -and (& $withinRoot $real))) {
      & $addViolation 'destructive-external-path' ("destructive command '" + $cmdName + "' targets a path outside the workdir boundary: " + $real) $node
    }
  }

  $scan = { param([string]$text, [int]$depth)
    if ($depth -gt 4) { return }
    $tokens = $null; $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$parseErrors)
    foreach ($e in $parseErrors) {
      & $addViolation 'parse-error' $e.Message $e
    }
    # Capture the top-level AST so the caller can compile the very tree that
    # was inspected via GetScriptBlock() instead of re-parsing the raw text.
    if ($depth -eq 0) { $state.topAst = $ast; $state.topErrors = $parseErrors }

    # Pre-pass: assignments — read-only vars, constant-string variable tracking,
    # and ErrorActionPreference suppression.
    foreach ($a in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true)) {
      foreach ($v in $a.Left.FindAll({ param($n) $n -is [System.Management.Automation.Language.VariableExpressionAst] }, $false)) {
        if ($readOnlyVars -contains $v.VariablePath.UserPath.ToUpperInvariant()) {
          & $addViolation 'readonly-variable' ('assignment to read-only automatic variable $' + $v.VariablePath.UserPath) $a
        }
      }
      if ($a.Left -is [System.Management.Automation.Language.VariableExpressionAst]) {
        $lname = $a.Left.VariablePath.UserPath
        $rval = & $constStr $a.Right
        if ($lname -eq 'ErrorActionPreference') {
          if ($null -ne $rval -and $suppressValues -contains $rval.ToLowerInvariant()) { $state.eapSuppress = $true }
        } elseif ($null -ne $rval) {
          $state.vars[$lname.ToLowerInvariant()] = $rval
        }
      }
    }

    # Commands, in document order so Set-Alias/Set-Location earlier in the
    # script affect later commands.
    foreach ($cmd in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)) {
      $el0 = $cmd.CommandElements[0]
      $name = & $constStr $el0
      if ($null -eq $name) { $name = & $varValue $el0 }
      if ($null -eq $name) { $name = $el0.Extent.Text.Trim("'", '"') }
      $lname = $name.ToLowerInvariant()
      $target = $name
      if ($aliases.ContainsKey($lname)) { $target = ($aliases[$lname] -split '\\s+')[0] }
      $resolved = $target.ToLowerInvariant()

      # Set-Alias defined in this script affects later commands in it.
      if ($resolved -eq 'set-alias') {
        $sargs = @()
        for ($i = 1; $i -lt $cmd.CommandElements.Count; $i++) {
          $v = & $constStr $cmd.CommandElements[$i]
          if ($null -eq $v) { $v = & $varValue $cmd.CommandElements[$i] }
          if ($null -ne $v) { $sargs += $v }
        }
        if ($sargs.Count -ge 2) { $aliases[$sargs[0].ToLowerInvariant()] = ($sargs[1] -split '\\s+')[0] }
        continue
      }

      # Location changes update the tracked current directory.
      if ($locationCmds -contains $resolved) {
        if ($popCmds -contains $resolved) {
          if ($state.locStack.Count -gt 0) { $state.cur = $state.locStack.Pop() }
          continue
        }
        $larg = $null
        for ($i = 1; $i -lt $cmd.CommandElements.Count; $i++) {
          $el = $cmd.CommandElements[$i]
          if ($el -is [System.Management.Automation.Language.CommandParameterAst]) {
            $pn = $el.ParameterName.ToLowerInvariant()
            $isLocPath = ($pn -eq 'path' -or $pn -eq 'literalpath' -or 'path'.StartsWith($pn) -or 'literalpath'.StartsWith($pn))
            if (-not $isLocPath) { continue }
            # Only consume the following token for path parameters, never for
            # switches (otherwise "-rf ~" would eat the "~" positional).
            $argExpr = $el.Argument
            if ($null -eq $argExpr -and $i + 1 -lt $cmd.CommandElements.Count -and $cmd.CommandElements[$i + 1] -is [System.Management.Automation.Language.ExpressionAst]) { $argExpr = $cmd.CommandElements[$i + 1]; $i++ }
            $larg = & $constStr $argExpr
            if ($null -eq $larg) { $larg = & $varValue $argExpr }
            continue
          }
          if ($null -eq $larg) {
            $larg = & $constStr $el
            if ($null -eq $larg) { $larg = & $varValue $el }
          }
        }
        $oldCur = $state.cur
        if ($null -eq $larg) { $state.cur = $state.home }
        else {
          $r = & $resolveArg $larg
          if ($null -ne $r -and $r.kind -eq 'file') { $state.cur = & $realOf $r.path } else { $state.cur = $null }
        }
        if ($pushCmds -contains $resolved) { $state.locStack.Push($oldCur) }
        continue
      }

      # Disk-level cmdlets are always blocked.
      if ($alwaysBlock -contains $resolved) {
        & $addViolation 'destructive-command' ("disk-level cmdlet '" + $target + "' is always blocked") $cmd
        continue
      }

      # Destructive cmdlets/aliases: check suppression and every path argument.
      if ($destructive -contains $resolved) {
        $suppress = $state.eapSuppress
        for ($i = 1; $i -lt $cmd.CommandElements.Count; $i++) {
          $el = $cmd.CommandElements[$i]
          if ($el -is [System.Management.Automation.Language.CommandParameterAst]) {
            $pname = $el.ParameterName.ToLowerInvariant()
            $isEa = ($pname -eq 'erroraction') -or ('erroraction'.StartsWith($pname))
            $isPath = $false
            foreach ($pp in $pathParams) { if ($pp -eq $pname -or $pp.StartsWith($pname)) { $isPath = $true; break } }
            # Only consume the following token for parameters we inspect, never
            # for switches (otherwise "-rf ~" would eat the "~" positional).
            if (-not $isEa -and -not $isPath) { continue }
            $argExpr = $el.Argument
            if ($null -eq $argExpr -and $i + 1 -lt $cmd.CommandElements.Count -and $cmd.CommandElements[$i + 1] -is [System.Management.Automation.Language.ExpressionAst]) { $argExpr = $cmd.CommandElements[$i + 1]; $i++ }
            if ($isEa) {
              $v = & $constStr $argExpr
              if ($null -eq $v) { $v = & $varValue $argExpr }
              # Unresolvable or suppressing value on a destructive command: fail closed.
              if ($null -eq $v -or $suppressValues -contains $v.ToLowerInvariant()) { $suppress = $true }
              continue
            }
            if ($isPath) {
              if ($null -eq $argExpr) { continue }
              $v = & $constStr $argExpr
              if ($null -eq $v) { $v = & $varValue $argExpr }
              if ($null -eq $v) { & $checkPathArg @{ kind = 'unresolvable'; path = $argExpr.Extent.Text } $target $cmd }
              else { & $checkPathArg (& $resolveArg $v) $target $cmd }
              continue
            }
            continue
          }
          if ($el -is [System.Management.Automation.Language.ExpressionAst]) {
            $v = & $constStr $el
            if ($null -eq $v) { $v = & $varValue $el }
            if ($null -eq $v) { & $checkPathArg @{ kind = 'unresolvable'; path = $el.Extent.Text } $target $cmd }
            else { & $checkPathArg (& $resolveArg $v) $target $cmd }
          }
        }
        if ($suppress) {
          & $addViolation 'destructive-suppressed' ("destructive command '" + $target + "' combined with a suppressed ErrorAction") $cmd
        }
        continue
      }

      # Invoke-Expression / iex: scan constant string payloads recursively;
      # non-constant payloads are unverifiable — fail closed.
      if ($iexCmds -contains $resolved) {
        $scanned = $false
        for ($i = 1; $i -lt $cmd.CommandElements.Count; $i++) {
          $el = $cmd.CommandElements[$i]
          if ($el -is [System.Management.Automation.Language.CommandParameterAst]) { continue }
          if ($el -isnot [System.Management.Automation.Language.ExpressionAst]) { continue }
          $v = & $constStr $el
          if ($null -eq $v) { $v = & $varValue $el }
          if ($null -ne $v) { & $scan $v ($depth + 1); $scanned = $true }
        }
        if (-not $scanned) {
          & $addViolation 'destructive-command' ("dynamic execution via '" + $target + "' with a non-constant argument cannot be statically verified") $cmd
        }
        continue
      }

      # External shells: flag destructive verbs with out-of-boundary paths in
      # their arguments; recurse into -c/-Command/-File payloads when constant.
      if ($shellCmds -contains $resolved) {
        $constArgs = @()
        for ($i = 1; $i -lt $cmd.CommandElements.Count; $i++) {
          $el = $cmd.CommandElements[$i]
          if ($el -is [System.Management.Automation.Language.CommandParameterAst]) {
            $pn = $el.ParameterName.ToLowerInvariant()
            $isPayload = ($pn -eq 'command' -or $pn -eq 'c' -or $pn -eq 'encodedcommand' -or $pn -eq 'ec' -or $pn -eq 'file' -or $pn -eq 'f')
            if (-not $isPayload) { continue }
            $argExpr = $el.Argument
            if ($null -eq $argExpr -and $i + 1 -lt $cmd.CommandElements.Count -and $cmd.CommandElements[$i + 1] -is [System.Management.Automation.Language.ExpressionAst]) { $argExpr = $cmd.CommandElements[$i + 1]; $i++ }
            if ($isPayload) {
              $v = & $constStr $argExpr
              if ($null -ne $v) {
                if ($pn -eq 'file' -or $pn -eq 'f') {
                  $r = & $resolveArg $v
                  if ($null -ne $r -and $r.kind -eq 'file') {
                    if (& $withinRoot $r.path) {
                      try { & $scan ([System.IO.File]::ReadAllText($r.path)) ($depth + 1) } catch { }
                    } else {
                      & $addViolation 'destructive-external-path' ("'" + $target + "' runs a script outside the workdir boundary: " + $r.path) $cmd
                    }
                  }
                } else {
                  & $scan $v ($depth + 1)
                }
              }
            }
            continue
          }
          if ($el -is [System.Management.Automation.Language.ExpressionAst]) {
            $v = & $constStr $el
            if ($null -eq $v) { $v = & $varValue $el }
            if ($null -ne $v) { $constArgs += $v }
          }
        }
        $joined = $constArgs -join ' '
        if ($joined -match $unixDestructiveRe) {
          foreach ($tok in ($joined -split '\\s+')) {
            $t = $tok.Trim("'", '"')
            if ($t.Length -eq 0) { continue }
            if ($t.StartsWith('-') -or $t.StartsWith('/')) { continue }
            if ($t -match $unixDestructiveRe) { continue }
            $r = & $resolveArg $t
            if ($null -ne $r) { & $checkPathArg $r $target $cmd }
          }
        }
        continue
      }

      # Script files invoked/dot-sourced directly: scan their content when the
      # file is inside the boundary; block out-of-boundary script files.
      if ($name -match '\\.ps1$' -or $name -match '\\.psm1$') {
        $r = & $resolveArg $name
        if ($null -ne $r) {
          if ($r.kind -eq 'file') {
            if (& $withinRoot (& $realOf $r.path)) {
              try { & $scan ([System.IO.File]::ReadAllText($r.path)) ($depth + 1) } catch { }
            } else {
              & $addViolation 'destructive-external-path' ("script file outside the workdir boundary: " + $r.path) $cmd
            }
          } elseif ($r.kind -ne 'unresolvable') {
            & $checkPathArg $r $target $cmd
          }
        }
        continue
      }

      # Set-Variable/Set-Item/New-Variable targeting read-only variables.
      if ($resolved -eq 'set-variable' -or $resolved -eq 'set-item' -or $resolved -eq 'new-variable') {
        for ($i = 1; $i -lt $cmd.CommandElements.Count; $i++) {
          $el = $cmd.CommandElements[$i]
          if ($el -is [System.Management.Automation.Language.CommandParameterAst] -and $el.ParameterName.ToLowerInvariant() -eq 'name') {
            $argExpr = $el.Argument
            if ($null -eq $argExpr -and $i + 1 -lt $cmd.CommandElements.Count -and $cmd.CommandElements[$i + 1] -is [System.Management.Automation.Language.ExpressionAst]) { $argExpr = $cmd.CommandElements[$i + 1]; $i++ }
            $v = & $constStr $argExpr
            if ($null -ne $v -and $readOnlyVars -contains $v.ToUpperInvariant()) {
              & $addViolation 'readonly-variable' ('setting read-only automatic variable $' + $v + " via " + $target) $cmd
            }
          }
        }
        continue
      }
    }

    # Direct .NET calls: [System.IO.File|Directory]::Delete('path') etc.
    foreach ($im in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.InvokeMemberExpressionAst] }, $true)) {
      $member = & $constStr $im.Member
      if ($null -eq $member) { $member = $im.Member.Extent.Text }
      if (@('delete') -contains $member.ToLowerInvariant()) {
        # For static calls ([System.IO.File]::Delete) Target is null; match the
        # whole extent text instead.
        $t = $im.Extent.Text
        if ($t -match 'System\\.IO\\.(File|Directory)') {
          foreach ($arg in $im.Arguments) {
            $v = & $constStr $arg
            if ($null -eq $v) { $v = & $varValue $arg }
            if ($null -eq $v) { & $checkPathArg @{ kind = 'unresolvable'; path = $arg.Extent.Text } ('net ' + $t) $im }
            else { & $checkPathArg (& $resolveArg $v) ('net ' + $t) $im }
          }
        }
      }
    }
  }

  & $scan $scriptText 0
  # Compile the validated top-level AST once; skip compilation when the parse
  # produced errors (those are already reported as violations and the caller
  # blocks before executing anything).
  $sb = $null
  if ($null -ne $state.topAst -and $null -ne $state.topErrors -and $state.topErrors.Count -eq 0) {
    try { $sb = $state.topAst.GetScriptBlock() } catch { $sb = $null }
  }
  return [pscustomobject]@{ violations = $violations.ToArray(); scriptBlock = $sb }
}
`;

/**
 * Composes the fixed one-shot wrapper: fail-fast prologue, the AST validator,
 * one-time config capture (env vars are scrubbed immediately afterwards), stdin
 * read, in-process validation, then execution of the command.
 *
 * The wrapper is trusted code; the command arrives on stdin. When validation is
 * enabled and fails, the wrapper emits the blocked marker and exits 99 without
 * ever invoking the command scriptblock. The random mark is removed from the
 * environment and from the wrapper scope before user code is dot-sourced, so a
 * forged-looking blocked line is meaningless for anything that has not already
 * been validated — in one-shot mode user output cannot influence the verdict
 * (it runs in a separate process and never sees the mark); the worst a poisoned
 * line achieves is an extra blocked-verdict report, never bypass of the check.
 * In persistent mode, the embedded terminator is readable by dot-sourced user
 * code, so a command can emit a sentinel-shaped line — the AST check still runs
 * before execution and the frame only ever wraps an already-validated script.
 */
export function composeOneShotWrapper(): string {
  return `${buildPowerShellPrologue()}
${AST_VALIDATOR_PS}
$__epMark = $env:${AST_MARK_ENV}
$__epValidate = ($env:${AST_VALIDATE_ENV} -eq '1')
$__epWorkdir = $env:${AST_CHECK_ENV_WORKDIR}
$__epRoots = $env:${AST_CHECK_ENV_ROOTS}
$__epAliasesMap = @{}
foreach ($a in Get-Alias) { $__epAliasesMap[$a.Name.ToLowerInvariant()] = [string]$a.Definition }
$__epAliasesJson = ($__epAliasesMap | ConvertTo-Json -Compress)
# Scrub the configuration from the environment before any user code can run.
Remove-Item Env:${AST_MARK_ENV} -ErrorAction SilentlyContinue
Remove-Item Env:${AST_VALIDATE_ENV} -ErrorAction SilentlyContinue
Remove-Item Env:${AST_CHECK_ENV_WORKDIR} -ErrorAction SilentlyContinue
Remove-Item Env:${AST_CHECK_ENV_ROOTS} -ErrorAction SilentlyContinue
$__epCmd = (New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false))).ReadToEnd()
$__epSb = $null
if ($__epValidate) {
  $__epFailed = $false
  $__epViolations = @()
  try {
    $__epResult = Invoke-EpAstValidation $__epCmd $__epWorkdir $__epRoots $__epAliasesJson
    $__epViolations = @($__epResult.violations)
    $__epSb = $__epResult.scriptBlock
  } catch { $__epFailed = $true; $__epViolations = @([pscustomobject]@{ kind = 'check-failed'; message = 'AST validator error: ' + $_.ToString() }) }
  if ($__epFailed -or $__epViolations.Count -gt 0) {
    $__epJson = ConvertTo-Json -InputObject ([pscustomobject]@{ ok = $false; violations = $__epViolations }) -Compress -Depth 6
    [Console]::Error.WriteLine($__epMark + '${AST_BLOCKED_TAG}' + $__epJson)
    exit ${AST_BLOCK_EXIT_CODE}
  }
}
# The mark must not be readable by the user command.
Remove-Variable __epMark -ErrorAction SilentlyContinue
# Reset so a user command that ends without a native call reports 0 (never
# inherits a stale value from the wrapper itself).
$global:LASTEXITCODE = 0
# Execute the scriptblock compiled from the very AST that was validated — no
# re-parse of the raw command. Fall back to Create only when validation was
# disabled (no AST was produced). Dot-sourced so $? and $global:LASTEXITCODE
# reflect the user command's own last statement; the tail below references no
# wrapper locals, so nothing can be shadowed. Fail-fast is active, so a native
# non-zero exit or a terminating error throws here and is caught: native
# failures report the real exit code, everything else reports 1. Without
# fail-fast (user disabled it) the call returns normally and the tail decides.
# Capture $? immediately after the call: any later statement would overwrite it.
$__epTarget = if ($null -ne $__epSb) { $__epSb } else { [scriptblock]::Create($__epCmd) }
$__epOk = $true
try {
  . $__epTarget
  $__epOk = $?
} catch {
  $__epEx = $_.Exception
  if ($__epEx -isnot [System.Management.Automation.NativeCommandExitException] -and $null -ne $__epEx.InnerException -and $__epEx.InnerException -is [System.Management.Automation.NativeCommandExitException]) {
    $__epEx = $__epEx.InnerException
  }
  $__epMsg = [string]$__epEx.Message
  if ($null -ne $_.ErrorDetails -and -not [string]::IsNullOrEmpty($_.ErrorDetails.Message) -and $_.ErrorDetails.Message -ne $__epMsg) {
    $__epMsg = $__epMsg + [Environment]::NewLine + $_.ErrorDetails.Message
  }
  [Console]::Error.WriteLine($__epMsg)
  $__epPos = $null
  if ($null -ne $_.InvocationInfo) { $__epPos = $_.InvocationInfo.PositionMessage }
  if (-not [string]::IsNullOrEmpty($__epPos)) { [Console]::Error.WriteLine($__epPos) }
  [Console]::Error.Flush()
  if ($__epEx -is [System.Management.Automation.NativeCommandExitException]) { exit $__epEx.ExitCode }
  exit 1
}
# No terminating error: $? reflects the user command's own last statement
# (pwsh -Command parity). $LASTEXITCODE is deliberately NOT consulted here:
# it is not reset by successful cmdlets, so it would report stale native
# failures from earlier in the script (stock -Command semantics convert a
# failing last native command without fail-fast to 1; add an explicit
# exit of $LASTEXITCODE in the command to preserve a specific code).
if (-not $__epOk) { exit 1 }
exit 0
`;
}

let cachedWrapper: string | undefined;
/** The one-shot wrapper, constant and cached. */
export function oneShotWrapper(): string {
  cachedWrapper ??= composeOneShotWrapper();
  return cachedWrapper;
}

/** A fresh random marker prefix for one tool call. */
export function newAstMark(): string {
  return `__EP_${randomUUID().replace(/-/g, "")}_`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeViolation(raw: unknown): AstViolation {
  const v = (raw ?? {}) as Record<string, unknown>;
  const kind = typeof v.kind === "string" ? (v.kind as AstViolationKind) : "check-failed";
  const message = typeof v.message === "string" ? v.message : "unknown AST violation";
  const violation: AstViolation = { kind, message };
  if (typeof v.line === "number") violation.line = v.line;
  if (typeof v.column === "number") violation.column = v.column;
  return violation;
}

export interface AstBlockedExtraction {
  violations: AstViolation[];
  /** Output with the blocked-marker line removed. */
  stripped: string;
}

/**
 * Detects the `<mark>AST_BLOCKED__<json>` line in combined process output.
 * Returns the parsed violations and the output with the marker line stripped,
 * or null when the marker is absent (validation passed or was disabled).
 *
 * Marker presence alone is authoritative: in one-shot mode the wrapper only
 * ever writes it before any user code has run and pairs it with exit code 99;
 * in persistent mode the mark additionally embeds the per-command frame
 * terminator, which user code never sees.
 */
export function extractAstBlocked(output: string, mark: string): AstBlockedExtraction | null {
  const re = new RegExp(`${escapeRegExp(mark)}${AST_BLOCKED_TAG}([^\\r\\n]*)(\\r\\n|\\r|\\n)?`);
  const match = re.exec(output);
  if (!match) return null;

  let violations: AstViolation[];
  try {
    const parsed = JSON.parse(match[1]) as { violations?: unknown };
    violations = Array.isArray(parsed.violations)
      ? parsed.violations.map(normalizeViolation)
      : [{ kind: "check-failed", message: "AST pre-check blocked the command (unparseable verdict)" }];
  } catch {
    violations = [{ kind: "check-failed", message: "AST pre-check blocked the command (invalid verdict payload)" }];
  }

  const stripped = output.slice(0, match.index) + output.slice(match.index + match[0].length);
  return { violations, stripped };
}

/** Formats violations for a model-visible refusal message. */
export function formatAstViolations(violations: AstViolation[]): string {
  return violations
    .map((v) => {
      const where =
        typeof v.line === "number" ? ` at line ${v.line}, column ${v.column ?? 1}` : "";
      return `[${v.kind}]${where} ${v.message}`;
    })
    .join("\n");
}
