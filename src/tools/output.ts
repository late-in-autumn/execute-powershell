import { ClixmlDecoder } from "./clixml.js";

/**
 * In-memory cap for collected process output. Streams are still drained to
 * EOF, but text beyond the cap is dropped (with a note appended), so a command
 * that prints gigabytes cannot OOM the OpenCode process before the 50 KiB
 * display truncation applies. The front of the output is kept, which is where
 * the AST blocked marker line appears (it is written before any user code).
 */
export const OUTPUT_CAP_BYTES = 8 * 1024 * 1024;

export interface CollectOutputOptions {
  maxBytes?: number;
}

/**
 * Collect combined stdout and stderr output from a process.
 *
 * Reads both streams concurrently and appends chunks in observed arrival order,
 * preserving the interleaving of output as it occurred. Uses separate TextDecoder
 * instances per stream to prevent UTF-8 corruption when chunks interleave.
 *
 * Each stream is decoded through a `ClixmlDecoder` so host-rendered records
 * that still arrive as CLIXML (child pwsh processes spawned by user commands)
 * are converted to plain text per stream — before merging — so chunk
 * interleaving between stdout and stderr can never corrupt a document.
 *
 * @param proc - Object with stdout and stderr ReadableStreams
 * @param options.maxBytes - Cap on stored output (default OUTPUT_CAP_BYTES); the
 *   streams are still drained, but the tail beyond the cap is dropped
 * @returns Promise resolving to combined output string
 */
export async function collectCombinedOutput(

  proc: { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array> },
  options: CollectOutputOptions = {}
): Promise<string> {
  const maxBytes = options.maxBytes ?? OUTPUT_CAP_BYTES;
  const chunks: Array<{ text: string; order: number }> = [];
  let order = 0;
  let stored = 0;
  let dropped = 0;

  const readStream = async (
    stream: ReadableStream<Uint8Array>,
    decoder: TextDecoder
  ) => {
    const xml = new ClixmlDecoder();
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = xml.feed(decoder.decode(value, { stream: true }));
        if (text.length === 0) continue;
        if (stored < maxBytes) {
          const keep = Math.min(text.length, maxBytes - stored);
          chunks.push({ text: text.slice(0, keep), order: order++ });
          stored += keep;
          if (keep < text.length) {
            dropped += text.length - keep;
          }
        } else {
          dropped += text.length;
        }
      }
      const residual = decoder.decode();
      const tail = (residual ? xml.feed(residual) : "") + xml.flush();
      if (tail.length > 0) {
        if (stored < maxBytes) {
          const keep = Math.min(tail.length, maxBytes - stored);
          chunks.push({ text: tail.slice(0, keep), order: order++ });
          stored += keep;
          if (keep < tail.length) dropped += tail.length - keep;
        } else {
          dropped += tail.length;
        }
      }
    } finally {
      reader.releaseLock();
    }
  };

  // Use separate decoders for each stream to prevent UTF-8 corruption
  const stdoutDecoder = new TextDecoder("utf-8");
  const stderrDecoder = new TextDecoder("utf-8");

  // Read both streams concurrently
  await Promise.all([
    readStream(proc.stdout, stdoutDecoder),
    readStream(proc.stderr, stderrDecoder),
  ]);

  // Sort by arrival order
  chunks.sort((a, b) => a.order - b.order);

  // Join chunks and flush any remaining bytes from both decoders
  let result =
    chunks.map((c) => c.text).join("") +
    stdoutDecoder.decode() +
    stderrDecoder.decode();

  if (dropped > 0) {
    result += `\n... [output exceeded the ${maxBytes}-byte in-memory cap; ${dropped} bytes dropped] ...\n`;
  }

  return result;
}
