import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ClixmlDecoder, decodeClixmlEscapes } from "../src/tools/clixml.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string) => readFileSync(path.join(FIXTURES, name), "utf-8");

/** Feeds a full string through a decoder in one or split chunks. */
function run(
  decoder: ClixmlDecoder,
  input: string,
  chunk?: (text: string) => string[]
): string {
  const pieces = chunk ? chunk(input) : [input];
  let out = "";
  for (const piece of pieces) out += decoder.feed(piece);
  return out + decoder.flush();
}

const marker = "#< CLIXML\r\n";
const doc = (inner: string) =>
  `<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">${inner}</Objs>`;

describe("decodeClixmlEscapes", () => {
  it("decodes code units and surrogate pairs", () => {
    expect(decodeClixmlEscapes("a_x0041_b")).toBe("aAb");
    expect(decodeClixmlEscapes("_x4E16__x754C_")).toBe("世界");
    expect(decodeClixmlEscapes("_xD83D__xDE00_")).toBe("\uD83D\uDE00");
    expect(decodeClixmlEscapes("plain")).toBe("plain");
  });

});

describe("ClixmlDecoder", () => {
  it("passes plain text through verbatim", () => {
    const d = new ClixmlDecoder();
    expect(run(d, "hello\r\nworld\r\n")).toBe("hello\r\nworld\r\n");
  });

  it("emits the marker line-initial only, passes mid-line markers through", () => {
    const d = new ClixmlDecoder();
    expect(run(d, `x${marker}y`)).toBe(`x${marker}y`);
    const d2 = new ClixmlDecoder();
    expect(run(d2, `${marker}${doc('<S S="Output">hi</S>')}`)).toBe("hi\r\n");
  });

  it("decodes Output records and drops metadata", () => {
    const d = new ClixmlDecoder();
    const input = `${marker}${doc('<S S="Output">HOST_OK</S><S S="Output">_x000D__x000A_</S><S S="Output">PLAIN_OK</S>')}`;
    expect(run(d, input)).toBe("HOST_OK\r\nPLAIN_OK\r\n");
  });

  it("decodes Warning records from both S elements and Obj records (child pwsh)", () => {
    const d = new ClixmlDecoder();
    const sDoc = `${marker}${doc('<S S="warning">WARN_OK</S>')}`;
    expect(run(d, sDoc)).toBe("WARN_OK\r\n");

    const objDoc = `${marker}${doc(
      '<Obj S="information" RefId="0"><TN RefId="0"><T>System.Management.Automation.InformationRecord</T><T>System.Object</T></TN><ToString>HOST_OK</ToString><Props><Obj N="MessageData" RefId="1"><TN RefId="1"><T>System.Management.Automation.HostInformationMessage</T><T>System.Object</T></TN><ToString>HOST_OK</ToString><Props><S N="Message">HOST_OK</S><B N="NoNewLine">false</B><S N="ForegroundColor">Gray</S><S N="BackgroundColor">Black</S></Props></Obj><S N="Source">Write-Host</S><S N="User">AzureAD\\SijieBu</S><U32 N="ProcessId">18116</U32></Props></Obj>'
    )}`;
    const out = run(d, objDoc);
    expect(out).toContain("HOST_OK");
    expect(out).not.toContain("SijieBu");
    expect(out).not.toContain("18116");
    expect(out).not.toContain("CLIXML");
  });

  it("decodes Error records with exception message and position message", () => {
    const d = new ClixmlDecoder();
    const errDoc = `${marker}${doc(
      '<Obj S="Error" RefId="0"><TN RefId="0"><T>System.Management.Automation.ErrorRecord</T><T>System.Object</T></TN><ToString>ERR_OK</ToString><MS><Obj N="Exception" RefId="1"><TN RefId="1"><T>System.Exception</T><T>System.Object</T></TN><ToString>System.Exception: boom</ToString><Props><S N="Message">boom</S></Props></Obj><Obj N="InvocationInfo" RefId="2"><Props><S N="PositionMessage">at line 1: boom happened</S></Props></Obj></MS></Obj>'
    )}`;
    const out = run(d, errDoc);
    expect(out).toContain("boom");
    expect(out).toContain("at line 1: boom happened");
    expect(out).not.toContain("RefId");
    expect(out).not.toContain("InvocationInfo");
  });

  it("renders completed progress records only with progress enabled", () => {
    const progressDoc = `${marker}${doc(
      '<Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T><T>System.Object</T></TN><MS><PR N="Record"><AV>act</AV><PC>50</PC><T>Processing</T><SD>doing</SD></PR></MS></Obj>' +
      '<Obj S="progress" RefId="1"><TN RefId="2"><T>System.Management.Automation.PSCustomObject</T><T>System.Object</T></TN><MS><PR N="Record"><AV>act</AV><PC>-1</PC><T>Completed</T><SD>doing</SD></PR></MS></Obj>'
    )}`;
    const off = new ClixmlDecoder({ progress: false });
    expect(run(off, progressDoc)).toBe("");
    const on = new ClixmlDecoder({ progress: true });
    const out = run(on, progressDoc);
    expect(out).toContain("progress: act completed");
    expect(out).not.toContain("doing");
  });

  it("handles documents split across arbitrary chunk boundaries", () => {
    const full = `${marker}${doc('<S S="Output">SPLIT_OK</S>')}`;
    const splits = [3, 7, 15, 31, 63, 127];
    for (const size of splits) {
      const d = new ClixmlDecoder();
      const pieces: string[] = [];
      for (let i = 0; i < full.length; i += size) pieces.push(full.slice(i, i + size));
      const out = run(d, full, () => pieces);
      expect(out.trimStart()).toBe("SPLIT_OK\r\n");
    }
  });

  it("suppresses unterminated documents at flush, without throwing", () => {
    const d = new ClixmlDecoder();
    expect(run(d, `${marker}${doc('<S S="Output">never closed')}`)).toContain("clixml suppressed");
  });

  it("suppresses malformed XML documents, keeps surrounding text", () => {
    const d = new ClixmlDecoder();
    const out = run(d, `before\r\n${marker}${doc('<S S="Output">unclosed')}after\r\n`);
    expect(out).toContain("before");
    expect(out).toContain("clixml suppressed");
  });

  it("passes raw text between marker and document through verbatim", () => {
    const d = new ClixmlDecoder();
    const input = `${marker}raw error line from child\r\n${doc('<S S="Output">AFTER_RAW</S>')}`;
    const out = run(d, input);
    expect(out).toContain("raw error line from child");
    expect(out).toContain("AFTER_RAW");
    expect(out.indexOf("raw error line")).toBeLessThan(out.indexOf("AFTER_RAW"));
  });

  it("abortPattern ends a document early and keeps the token as text", () => {
    const ABORT = "__EP_SENTINEL_CMD__";
    const d = new ClixmlDecoder({ abortPattern: new RegExp(ABORT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) });
    const input = `${marker}${doc(`<S S="Output">lost`)}${ABORT}OUT_END__:term:0\r\n`;
    const out = run(d, input);
    expect(out).toContain("clixml suppressed");
    expect(out).toContain(`${ABORT}OUT_END__:term:0`);
  });

  it("passes an unterminated marker tail through as text", () => {
    const d = new ClixmlDecoder();
    expect(run(d, "tail text ends with marker-like suffix: #< CLI")).toBe(
      "tail text ends with marker-like suffix: #< CLI"
    );
  });

  it("preserves wire record order across S and Obj kinds", () => {
    const d = new ClixmlDecoder();
    const input = `${marker}${doc('<S S="Output">first</S><Obj S="information" RefId="0"><TN RefId="0"><T>System.Management.Automation.InformationRecord</T><T>System.Object</T></TN><ToString>second</ToString><Props><Obj N="MessageData" RefId="1"><TN RefId="1"><T>System.Management.Automation.HostInformationMessage</T><T>System.Object</T></TN><ToString>second</ToString><Props><S N="Message">second</S><B N="NoNewLine">false</B><S N="ForegroundColor">Gray</S><S N="BackgroundColor">Black</S></Props></Obj><S N="Source">Write-Host</S></Props></Obj><S S="Output">third</S>')}`;
    const out = run(d, input);
    expect(out.indexOf("first")).toBeLessThan(out.indexOf("second"));
    expect(out.indexOf("second")).toBeLessThan(out.indexOf("third"));
  });

  it("resolves Ref/TNRef so repeated error records render identically", () => {
    const inner =
      '<Obj S="Error" RefId="0"><TN RefId="0"><T>System.Management.Automation.ErrorRecord</T><T>System.Object</T></TN><ToString>first boom</ToString><MS><Obj N="Exception" RefId="1"><TN RefId="1"><T>System.Exception</T><T>System.Object</T></TN><ToString>System.Exception: boom</ToString><Props><S N="Message">boom</S></Props></Obj><Obj N="InvocationInfo" RefId="2"><TN RefId="2"><T>System.Management.Automation.InvocationInfo</T><T>System.Object</T></TN><Props><S N="PositionMessage">at line 1: boom</S></Props></Obj></MS></Obj>' +
      '<Obj S="Error" RefId="3"><TN RefId="0" /><ToString>second boom</ToString><MS><Obj N="Exception" RefId="1" /><Obj N="InvocationInfo" RefId="2" /></MS></Obj>';
    const d = new ClixmlDecoder();
    const out = run(d, `${marker}${doc(inner)}`);
    // Both exceptions and positions must render; count occurrences of "boom" and "at line 1"
    const boomCount = (out.match(/boom/g) ?? []).length;
    expect(boomCount).toBeGreaterThanOrEqual(4); // 2 exception messages + 2 position messages (each contains "boom")
    expect(out).toContain("at line 1: boom");
  });

  it("strips OSC hyperlinks and C0/C1 control characters from decoded text", () => {
    const esc = String.fromCharCode(0x1b);
    const nul = String.fromCharCode(0x00);
    const s = `a${esc}]8;;https://example.com${esc}\\link${esc}]8;;${esc}\\b${nul}c\r\n`;
    const d = new ClixmlDecoder();
    const out = run(d, `${marker}${doc(`<S S="Output">${s}</S>`)}`);
    expect(out).not.toContain("]8;;");
    expect(out).not.toContain("example.com");
    expect(out).toContain("alinkbc");
  });

  it("drops the whole document on abort and passes the sentinel through", () => {
    const ABORT = "__EP_SENTINEL_CMD__";
    const d = new ClixmlDecoder({ abortPattern: new RegExp(ABORT) });
    // Document never closes; the abort token appears inside it (this is what a
    // truncated child document looks like at a frame boundary).
    const input = `${marker}<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Output">secret${ABORT}OUT_END__:t:0\r\n`;
    const out = run(d, input);
    expect(out).not.toContain("secret");
    expect(out).toContain("clixml suppressed");
    expect(out).toContain(`${ABORT}OUT_END__:t:0`);
  });

  it("overflow past the 4 MiB cap drops the whole document", () => {
    // The actual overflow path: the document never closes (child died mid-document).
    const big = "x".repeat((4 * 1024 * 1024) + 10);
    const d = new ClixmlDecoder();
    const out = run(d, `${marker}<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Output">${big}`);
    expect(out).not.toContain("xxxx");
    expect(out).toContain("clixml suppressed");
  });

  describe("captured child-pwsh fixtures (pwsh 7.7.0)", () => {
    it("decodes child_xml_default_stderr.bin from a real default-override child", () => {
      const d = new ClixmlDecoder();
      const out = run(d, fixture("child_xml_default_stderr.bin"));
      expect(out).toContain("HOST_OK");
      expect(out).toContain("WARN_OK");
      expect(out).not.toContain("CLIXML");
      expect(out).not.toContain("AzureAD");
      expect(out).not.toContain("TESTHOST");
      expect(out).not.toContain("InformationRecord");
    });

    it("decodes child_xml_explicit_stderr.bin (child spawned with -OutputFormat XML)", () => {
      const d = new ClixmlDecoder();
      const out = run(d, fixture("child_xml_explicit_stderr.bin"));
      expect(out).toContain("HOST_OK");
      expect(out).toContain("WARN_OK");
      expect(out).not.toContain("CLIXML");
      expect(out).not.toContain("InformationRecord");
    });

    it("decodes child_xml_explicit_stdout.bin (plain Output records)", () => {
      const d = new ClixmlDecoder();
      const out = run(d, fixture("child_xml_explicit_stdout.bin"));
      expect(out).toContain("HOST_OK");
      expect(out).toContain("PLAIN_OK");
      expect(out).not.toContain("CLIXML");
      expect(out).not.toContain("OutputRendering");
    });

    it("passes child_xml_text fixtures through as plain text (CSI stripped for the LLM)", () => {
      // Raw pwsh Text-mode output contains ANSI CSI sequences; the decoder strips
      // them (they are noise for a non-terminal consumer), so output is NOT
      // byte-identical to the fixture — content lines must survive, controls must not.
      const out = run(new ClixmlDecoder(), fixture("child_xml_text_stdout.bin"));
      expect(out).toContain("HOST_OK");
      expect(out).toContain("WARN_OK");
      expect(out).toContain("PLAIN_OK");
      expect(out).not.toContain("\u001b[");
      expect(run(new ClixmlDecoder(), fixture("child_xml_text_stderr.bin"))).toBe("");
    });

    it("decodes progress_xml_stderr.bin: Processing dropped, Completed rendered", () => {
      const d = new ClixmlDecoder({ progress: true });
      const out = run(d, fixture("progress_xml_stderr.bin"));
      expect(out).toContain("progress: act completed");
      expect(out).not.toContain("Processing");
      const off = new ClixmlDecoder();
      expect(run(off, fixture("progress_xml_stderr.bin"))).toBe("");
    });

    it("decodes errors_xml_stderr.bin: both errors render, repeated Exception resolves via RefId", () => {
      const d = new ClixmlDecoder();
      const out = run(d, fixture("errors_xml_stderr.bin"));
      expect(out).not.toContain("CLIXML");
      // Both errors carry the same localized "path not found" message; both exception
      // messages must render (second via <Ref>/<TNRef> resolution).
      const occurrences = (out.match(/Get-Item/g) ?? []).length;
      expect(occurrences).toBeGreaterThanOrEqual(2);
      expect(out).not.toContain("RefId");
      expect(out).not.toContain("InvocationInfo");
      expect(out).not.toContain("Exception");
    });

    it("decodes errors_xml_stderr.bin identically when fed in 64-byte chunks", () => {
      const whole = new ClixmlDecoder();
      const expected = run(whole, fixture("errors_xml_stderr.bin"));
      const chunked = new ClixmlDecoder();
      const input = fixture("errors_xml_stderr.bin");
      let out = "";
      for (let i = 0; i < input.length; i += 64) out += chunked.feed(input.slice(i, i + 64));
      out += chunked.flush();
      expect(out).toBe(expected);
    });
  });
});
