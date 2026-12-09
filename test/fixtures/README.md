# CLIXML fixtures

Real bytes captured from **pwsh 7.7.0**, committed for decoder tests. The plugin's own pwsh is always spawned with `-OutputFormat Text`, so these represent what *child* pwsh processes emit when they render non-console output with CLIXML — the plugin must decode or suppress such documents.

Machine-identifying values were scrubbed in place: the user name/computer/PID/thread IDs and the `TimeGenerated` timestamp were replaced with synthetic ones. Layout, record order, nesting, `RefId` graph and the `#< CLIXML` marker line are preserved exactly as captured.

Captured (`-OutputFormat XML` where noted):

- `child_xml_default_stdout.bin` / `child_xml_default_stderr.bin` — child `pwsh -EncodedCommand` with **no** `-OutputFormat` override running `Write-Host 'HOST_OK'; Write-Warning 'WARN_OK'; 'PLAIN_OK'`: stdout stays plain text; stderr is CLIXML (information record for the Write-Host, warning record).
- `child_xml_explicit_stdout.bin` / `child_xml_explicit_stderr.bin` — same command with explicit `-OutputFormat XML`: stdout is CLIXML (`S S="Output"` records), stderr is the same CLIXML information/warning records.
- `child_xml_text_stdout.bin` / `child_xml_text_stderr.bin` — same command with `-OutputFormat Text`: plain text, stderr empty. Captured with `[Console]::OutputEncoding = UTF8` pinned in the child so the localized `警告` prefix is valid UTF-8; the warning line retains ANSI color escapes (`ESC[33;1m … ESC[0m`) intentionally, so the passthrough test exercises control-sequence stripping on real bytes. (An earlier capture of this file was rendered by pwsh under the system GBK/936 locale and its bytes were read as UTF-8, mangling `警告` as `锟斤拷`/`ï¿½ï¿½`; it was re-captured, not patched.)
- `progress_xml_stdout.bin` / `progress_xml_stderr.bin` — child `pwsh -OutputFormat XML` with two `Write-Progress` calls (`Processing`, then `Completed`); progress records appear under `Obj S="progress"` in stderr.
- `errors_xml_stdout.bin` / `errors_xml_stderr.bin` — child `pwsh -OutputFormat XML` with `[Console]::OutputEncoding`/`InputEncoding` pinned to UTF-8 (matching this plugin's own spawn shape) running two `Get-Item` calls against non-existent `Z:\...` paths with `-ErrorAction Continue`: stderr contains CLIXML for both error records; the second references the first's `Exception`/`InvocationInfo` via `RefId` (`<Ref/>`-style resolution is what the decoder's ordered+`Ref`-aware walker handles). The UTF-8 pin is part of the captured command itself, so the serialized `<S N="Line">`/`Statement`/`PositionMessage` fields faithfully include it — this is authentic pwsh serialization, not contamination, and is what a tool author's real wrapper would see.

Not captured: a fully truncated child document (child killed mid-document). The decoder's unterminated/abort/overflow paths are covered by synthetic inputs in `test/clixml.test.ts` because reproducing an actual half-written XML document at the OS pipe level is flaky; the synthetic inputs mirror the real wrapper's byte layout for the marker line and document boundary.

Regeneration: re-run the commands above through `pwsh` with piped stdout/stderr on this machine, then re-apply the same scrubs (user/computer/PID/timestamps). Do not hand-edit the document structure.
