import { XMLParser, XMLValidator } from "fast-xml-parser";

/**
 * Incremental decoder for PowerShell's CLIXML serialization format.
 *
 * Why this exists: when pwsh renders through a pipe instead of the console
 * host, host-rendered records (Write-Host / Write-Warning / Write-Verbose /
 * progress / non-terminating Write-Error) are serialized by the remoting layer
 * as CLIXML documents — `#< CLIXML` + a single `<Objs>` root with records.
 * The plugin spawns its own pwsh with `-OutputFormat Text` so its own output
 * is plain text; this decoder is the safety net for CLIXML emitted by other
 * processes on the same pipes:
 *   - child `pwsh`/`powershell.exe` processes spawned by user commands
 *     (they inherit the pipe without `-OutputFormat Text`), and
 *   - tooling that selects `-OutputFormat XML`.
 *
 * Wire format the decoder sees:
 *   <raw text>[optional #< CLIXML\n line][optional raw text]<Objs>...</Objs><raw text>
 * Everything is passed per stream (never after stdout/stderr merge).
 *
 * Decoding is conservative, best-effort and never throws into the tool path:
 * - Records are allowlisted by record kind (Output/Information/Warning/Error/
 *   Verbose; Progress only when the internal `progress` flag is set).
 * - Everything else (TN/MS/Props/I32/U32/DT/PSHOST/progress, metadata) is
 *   dropped. The decoder intentionally does NOT implement PowerShell's
 *   formatting pipeline — that is why `-OutputFormat XML` is not offered as a
 *   user-facing mode: ordinary object output (Get-Item, ...) would lose its
 *   rendering.
 * - Record order matches the wire (XMLParser preserveOrder).
 * - `<Ref>` / `<TNRef>` are resolved so repeated records render identically;
 *   this covers the common "second error record" case.
 * - ANSI CSI/OSC sequences and C0 control chars are stripped from decoded
 *   content (and from raw text when cheap), because decoded text goes into a
 *   model context. Raw passthrough text is sanitized best-effort (control
 *   chars, CSI, OSC) — user scripts legitimately emit some ANSI, but the
 *   plugin already pins PlainText rendering for its own host; children that
 *   re-enable it lose the safety at their own risk.
 * - A document that never closes is dropped at flush(); a document aborted by
 *   a persistent-frame sentinel (see abortPattern) is dropped wholesale and
 *   the frame terminator is re-emitted as ordinary text; documents exceeding
 *   4 MiB are dropped. raw XML is never emitted on these paths.
 */

export const CLIXML_MARKER = "#< CLIXML";
export const CLIXML_END_TAG = "</Objs>";
export const CLIXML_DOC_START = "<Objs";
export const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;

export interface ClixmlDecoderOptions {
  /**
   * Render progress records (T=Completed only, one line each). Default off;
   * the plugin does not expose progress rendering today (it is a safety-net
   * decode path; progress cannot be attributed to a frame in persistent
   * sessions). Kept for embedders.
   */
  progress?: boolean;
  /**
   * Abort tokens that end a CLIXML document early. When the document buffer
   * contains a match, the document is dropped as unterminated and the
   * remainder (including the token) is processed as ordinary text. Persistent
   * sessions pass the sentinel regex so a truncated child document cannot
   * swallow the frame terminator.
   */
  abortPattern?: RegExp;
}

/* -------------------------------------------------------------------------- */
/* Escape / control handling                                                    */
/* -------------------------------------------------------------------------- */

const ESC = String.fromCharCode(0x1b);
const CSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[()]?[0-9;?]*[ -/]*[@-~]`, "g");
const OSC_RE = new RegExp(`${ESC}\\][^${ESC}${String.fromCharCode(0x07)}]*(?:${ESC}\\\\|${String.fromCharCode(0x07)})`, "g");
const OSC52_RE = new RegExp(`${ESC}\\]52;[^${ESC}${String.fromCharCode(0x07)}]*$`, "g");
const C0_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g;

export function decodeClixmlEscapes(text: string): string {
  if (!text.includes("_x")) return text;
  const parts = text.split(/_x([0-9A-Fa-f]{4})_/g);
  if (parts.length === 1) return text;
  let out = parts[0];
  for (let i = 1; i < parts.length; i += 2) {
    const code = parseInt(parts[i], 16);
    // Skip NUL and DEL outright — model-visible output must not carry them.
    if (code === 0 || code === 0x7f) continue;
    out += String.fromCharCode(code);
    out += parts[i + 1];
  }
  return out;
}

/** Strip ANSI CSI/OSC and C0 control characters from decoded text. */
export function stripControls(text: string): string {
  return text.replace(OSC_RE, "").replace(OSC52_RE, "").replace(CSI_RE, "").replace(C0_RE, "");
}

export function cleanText(text: string): string {
  return stripControls(decodeClixmlEscapes(text));
}

/** Best-effort sanitize of raw passthrough text (removes OSC/CSI/C0; keeps printable + \r\n\t). */
function sanitizeRaw(text: string): string {
  return text.replace(OSC_RE, "").replace(OSC52_RE, "").replace(CSI_RE, "").replace(C0_RE, "");
}

const CRLF = "\r\n";
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface OrderedNode {
  tag: string;
  attrs: Record<string, string>;
  children: OrderedNode[];
  text?: string;
}

function orderedNode(raw: unknown): OrderedNode[] {
  if (!Array.isArray(raw)) return [];
  const out: OrderedNode[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    for (const tag of Object.keys(entry)) {
      if (tag === ":@") continue;
      const body = entry[tag];
      const attrsRaw = entry[":@"];
      const attrs: Record<string, string> = {};
      if (isRecord(attrsRaw)) {
        for (const k of Object.keys(attrsRaw)) {
          attrs[k.replace(/^@_/, "")] = String(attrsRaw[k] ?? "");
        }
      }
      const node: OrderedNode = { tag, attrs, children: [] };
      if (Array.isArray(body)) {
        // Scan body entries: text nodes are {"#text": "..."} and elements are
        // OrderedNode produced by this same function.
        for (const child of body) {
          if (isRecord(child) && typeof child["#text"] === "string") {
            node.text = (node.text ?? "") + child["#text"];
          } else {
            node.children.push(...orderedNode([child]));
          }
        }
      } else if (typeof body === "string") {
        node.text = body;
      }
      out.push(node);
    }
  }
  return out;
}

function textOf(node: OrderedNode | undefined): string {
  if (!node) return "";
  if (node.text !== undefined) return node.text;
  return node.children.map(textOf).join("");
}
function childrenNamed(node: OrderedNode | undefined, name: string): OrderedNode[] {
  return node?.children.filter((c) => c.tag === name) ?? [];
}
function firstChild(node: OrderedNode | undefined, name: string): OrderedNode | undefined {
  return node?.children.find((c) => c.tag === name);
}
function namedS(parent: OrderedNode | undefined, name: string): string | undefined {
  if (!parent) return undefined;
  for (const el of parent.children) {
    if (el.tag === "S" && (el.attrs["N"] ?? "").toLowerCase() === name.toLowerCase()) {
      return textOf(el);
    }
  }
  return undefined;
}

/** Resolve <Ref N="..." RefId="N"/> against a per-document reference table. */
type RefTable = Map<string, OrderedNode>;
function indexRefs(root: OrderedNode): RefTable {
  const table: RefTable = new Map();
  // CLIXML references always follow the definition in the wire order, and the
  // serializer reuses the same RefId for an object, its type-name descriptor
  // (TN) and any TNRef pointers to it. Register in document order and keep
  // the first — the richest definition (the object itself) — never overwrite.
  const walk = (node: OrderedNode) => {
    const refId = node.attrs["RefId"];
    if (refId && !table.has(refId)) table.set(refId, node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return table;
}
function resolveRef(ref: OrderedNode | undefined, table: RefTable): OrderedNode | undefined {
  if (!ref) return undefined;
  // An Obj with no children and a RefId is a forward/backward reference.
  if (ref.children.length === 0 && ref.attrs["RefId"]) {
    return table.get(ref.attrs["RefId"]);
  }
  return ref;
}

/** Renders the body of an <S S="kind"> payload to zero or more lines. */
function renderS(kind: string, raw: string): string[] {
  const body = cleanText(raw).trimEnd();
  if (!body) return [];
  switch (kind.toLowerCase()) {
    case "output":
    case "information":
      return [body];
    case "verbose":
      return [`verbose: ${body}`];
    case "debug":
      return [`debug: ${body}`];
    case "warning":
      return [body];
    case "error":
      // Pre-rendered error text (e.g. from Write-Error stream records) — as-is.
      return [body];
    default:
      return [];
  }
}

/** Renders one <Obj S="…"> record into lines (empty when uninteresting). */
function renderObj(obj: OrderedNode, refs: RefTable, opts: { progress: boolean }): string[] {
  const kind = (obj.attrs["S"] ?? "").toLowerCase();
  switch (kind) {
    case "information": {
      // Write-Host / Write-Information. Prefer flat ToString; fall back to
      // Props/Obj(MessageData)/Props/S(Message).
      const flat = textValueOfFirstChild(obj, "ToString");
      let message = "";
      const props = firstChild(obj, "Props");
      const msgHolder = props ? firstChild(props, "Obj") : undefined;
      if (msgHolder) {
        const innerProps = firstChild(msgHolder, "Props");
        if (innerProps) {
          for (const s of childrenNamed(innerProps, "S")) {
            if ((s.attrs["N"] ?? "").toLowerCase() === "message") {
              message = textOf(s);
              break;
            }
          }
        }
        if (!message) message = textValueOfFirstChild(msgHolder, "ToString");
      }
      const text = cleanText(message || flat).trimEnd();
      return text ? [text] : [];
    }
    case "error": {
      // ErrorRecord: exception message + position message (when present).
      const lines: string[] = [];
      const ms = firstChild(obj, "MS");
      const excRef = ms ? childrenNamed(ms, "Obj").find((c) => (c.attrs["N"] ?? "").toLowerCase() === "exception") : undefined;
      const exc = resolveRef(excRef, refs);
      if (exc) {
        const excProps = firstChild(exc, "Props");
        const excMsg = namedS(excProps, "Message");
        if (excMsg) {
          const t = cleanText(excMsg).trimEnd();
          if (t) lines.push(t);
        }
      }
      const invRef = ms ? childrenNamed(ms, "Obj").find((c) => (c.attrs["N"] ?? "").toLowerCase() === "invocationinfo") : undefined;
      const inv = resolveRef(invRef, refs);
      if (inv) {
        const pos = namedS(firstChild(inv, "Props"), "PositionMessage");
        if (pos && pos.trim()) {
          const t = cleanText(pos).trim();
          if (t) lines.push(t);
        }
      }
      if (lines.length === 0) {
        const toString = textValueOfFirstChild(obj, "ToString");
        if (toString) {
          const t = cleanText(toString).trimEnd();
          if (t) lines.push(t);
        }
      }
      return lines;
    }
    case "progress": {
      if (!opts.progress) return [];
      const ms = firstChild(obj, "MS");
      const pr = firstChild(ms, "PR");
      if (!pr) return [];
      const recordType = textValueOfFirstChild(pr, "T");
      if (recordType !== "Completed") return [];
      const activity = cleanText(textValueOfFirstChild(pr, "AV")).trim() || "progress";
      return [`progress: ${activity} completed`];
    }
    default: {
      const toString = textValueOfFirstChild(obj, "ToString");
      if (toString) {
        const t = cleanText(toString).trimEnd();
        if (t) return [t];
      }
      return [];
    }
  }
}

function textValueOfFirstChild(parent: OrderedNode | undefined, tag: string): string {
  if (!parent) return "";
  const el = parent.children.find((c) => c.tag === tag);
  return el ? textOf(el) : "";
}

function renderDocument(xml: string, opts: { progress: boolean }): string[] {
  const validation = XMLValidator.validate(xml);
  if (validation !== true) return [`[clixml suppressed: malformed document]`];
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    processEntities: true,
    ignoreDeclaration: true,
    ignorePiTags: true,
  });
  let parsed: unknown;
  try {
    parsed = parser.parse(xml);
  } catch {
    return [`[clixml suppressed: unreadable document]`];
  }
  try {
    const roots = orderedNode(parsed);
    const objs = roots.find((r) => r.tag === "Objs");
    if (!objs) return [`[clixml suppressed: unreadable document]`];
    const refs = indexRefs(objs);
    const lines: string[] = [];
    for (const childNode of objs.children) {
      if (childNode.tag === "S") {
        const kind = childNode.attrs["S"] ?? "";
        lines.push(...renderS(kind, textOf(childNode)));
      } else if (childNode.tag === "Obj") {
        lines.push(...renderObj(childNode, refs, opts));
      }
    }
    return lines;
  } catch {
    return [`[clixml suppressed: unreadable record]`];
  }
}

type Mode = "text" | "preDoc" | "doc" | "skipDoc";

export class ClixmlDecoder {
  private readonly opts: { progress: boolean; abortPattern: RegExp | undefined };
  private mode: Mode = "text";
  private textBuf = "";
  private held = "";
  private docBuf = "";
  private atLineStart = true;

  constructor(options: ClixmlDecoderOptions = {}) {
    this.opts = {
      progress: options.progress === true,
      abortPattern: options.abortPattern,
    };
  }

  feed(chunk: string): string {
    const sanitized = sanitizeRaw(chunk);
    let out = "";
    if (this.mode === "text") {
      this.textBuf += sanitized;
      out = this.scanText();
    } else if (this.mode === "preDoc") {
      this.held += sanitized;
      out = this.scanPreDoc();
    } else if (this.mode === "doc") {
      this.docBuf += sanitized;
      out = this.scanDoc();
    } else {
      // skipDoc: discard an oversize/aborted document's tail wholesale.
      const end = sanitized.indexOf(CLIXML_END_TAG);
      if (end >= 0) {
        this.mode = "text";
        this.docBuf = "";
        this.textBuf = sanitized.slice(end + CLIXML_END_TAG.length);
        out += this.scanText();
      }
    }
    return out;
  }

  flush(): string {
    let out = "";
    if (this.mode === "text" && this.textBuf.length > 0) {
      out += this.textBuf;
      this.textBuf = "";
    } else if (this.mode === "preDoc") {
      out += this.flushPreDoc();
    } else if (this.mode === "doc" || this.mode === "skipDoc") {
      out += this.suppress(
        this.mode === "skipDoc" ? "document exceeded size cap" : "unterminated document"
      );
      this.docBuf = "";
      this.mode = "text";
    }
    return out;
  }

  private emitRaw(text: string): string {
    this.atLineStart = text.endsWith("\n");
    return text;
  }

  private emitLines(lines: string[]): string {
    let out = "";
    for (const line of lines) {
      if (!this.atLineStart) out += CRLF;
      out += line;
      this.atLineStart = false;
      out += CRLF;
      this.atLineStart = true;
    }
    return out;
  }

  private suppress(reason: string): string {
    return this.emitLines([`[clixml suppressed: ${reason}]`]);
  }

  private scanText(): string {
    let out = "";
    for (;;) {
      const idx = this.textBuf.indexOf(CLIXML_MARKER);
      if (idx < 0) {
        const hold = this.markerSuffixLength(this.textBuf);
        const emit = this.textBuf.slice(0, this.textBuf.length - hold);
        if (emit) {
          out += this.emitRaw(emit);
          this.textBuf = this.textBuf.slice(emit.length);
        }
        return out;
      }
      const before = this.textBuf.slice(0, idx);
      const lineInitial = idx === 0 || this.textBuf[idx - 1] === "\n";
      if (!lineInitial) {
        out += before + CLIXML_MARKER;
        this.atLineStart = false;
        this.textBuf = this.textBuf.slice(idx + CLIXML_MARKER.length);
        continue;
      }
      if (before) out += this.emitRaw(before);
      let rest = this.textBuf.slice(idx + CLIXML_MARKER.length);
      if (rest.startsWith(CRLF)) rest = rest.slice(2);
      else if (rest.startsWith("\n")) rest = rest.slice(1);
      // A trailing lone \r is kept in `held`; scanPreDoc pairs it with the next chunk's \n.
      this.textBuf = "";
      this.mode = "preDoc";
      this.held = rest;
      out += this.scanPreDoc();
      return out;
    }
  }

  private markerSuffixLength(text: string): number {
    const max = Math.min(text.length, CLIXML_MARKER.length);
    for (let len = max; len >= 1; len--) {
      if (CLIXML_MARKER.startsWith(text.slice(text.length - len))) return len;
    }
    return 0;
  }

  private scanPreDoc(): string {
    // The marker line's own line ending may be split across chunks; consume it here.
    if (this.held === "\r") return "";
    if (this.held.startsWith(CRLF)) this.held = this.held.slice(2);
    else if (this.held.startsWith("\n")) this.held = this.held.slice(1);
    const idx = this.held.indexOf(CLIXML_DOC_START);
    if (idx < 0) {
      const hold = this.docStartSuffixLength(this.held);
      const emit = this.held.slice(0, this.held.length - hold);
      if (emit) {
        const out = this.emitRaw(emit);
        this.held = this.held.slice(emit.length);
        return out;
      }
      return "";
    }
    const rawPrefix = this.held.slice(0, idx);
    let out = rawPrefix ? this.emitRaw(rawPrefix) : "";
    this.docBuf = this.held.slice(idx);
    this.held = "";
    this.mode = "doc";
    out += this.scanDoc();
    return out;
  }

  private docStartSuffixLength(text: string): number {
    const max = Math.min(text.length, CLIXML_DOC_START.length);
    for (let len = max; len >= 1; len--) {
      if (CLIXML_DOC_START.startsWith(text.slice(text.length - len))) return len;
    }
    return 0;
  }

  private flushPreDoc(): string {
    const out = this.held ? this.emitRaw(this.held) : "";
    this.held = "";
    this.mode = "text";
    return out;
  }

  private scanDoc(): string {
    const end = this.docBuf.indexOf(CLIXML_END_TAG);
    if (end < 0) {
      const abort = this.opts.abortPattern ? this.opts.abortPattern.exec(this.docBuf) : null;
      if (abort) {
        // Drop the document wholesale; re-emit the remainder as ordinary text.
        const rest = this.docBuf.slice(abort.index);
        this.docBuf = "";
        this.mode = "text";
        this.textBuf = rest;
        return this.suppress("unterminated document") + this.scanText();
      }
      if (this.docBuf.length > MAX_DOCUMENT_BYTES) {
        // Drop the entire document, including its tail arriving in later chunks.
        this.mode = "skipDoc";
        this.docBuf = "";
        return this.suppress("document exceeded size cap");
      }
      return "";
    }
    const document = this.docBuf.slice(0, end + CLIXML_END_TAG.length);
    this.textBuf = this.docBuf.slice(end + CLIXML_END_TAG.length);
    this.docBuf = "";
    this.mode = "text";
    const lines = renderDocument(document, this.opts);
    let out = this.emitLines(lines);
    out += this.scanText();
    return out;
  }
}
