type ToolErrorConstructor = new (props: { message: string }) => Error;

let cached: ToolErrorConstructor | null | undefined;

async function loadToolError(): Promise<ToolErrorConstructor | null> {
  if (cached !== undefined) return cached;

  try {
    const mod = await import("@opencode/plugin/promise/tool");
    cached = mod.Error as unknown as ToolErrorConstructor;
  } catch {
    // A vendored dist/ without node_modules cannot resolve the package.
    cached = null;
  }

  return cached;
}

/**
 * Creates a V2 `Tool.Error`, which the host reports to the model with its
 * reason so the model can continue.
 *
 * The import is dynamic so this module — and everything that imports it — has
 * no static runtime dependency on `@opencode/plugin`. When the package cannot
 * be resolved, a plain `Error` tagged as `Tool.Error` is returned instead.
 */
export async function createToolError(message: string): Promise<Error> {
  const Constructor = await loadToolError();
  if (Constructor) return new Constructor({ message });

  const error = new Error(message);
  (error as { _tag?: string })._tag = "Tool.Error";
  return error;
}
