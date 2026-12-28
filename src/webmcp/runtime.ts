import type { WebMcpToolDescriptor } from "./types";

export type ModelContextLike = {
  registerTool(descriptor: object, opts?: { signal?: AbortSignal }): unknown;
};

// One entry per tool the browser holds now, so removing one twice is harmless.
const registrations = new Set<AbortController>();
const countListeners = new Set<() => void>();
let warned = false;

/** How many tools are registered in this page now. */
export function registeredToolCount(): number {
  return registrations.size;
}

export function subscribeToolCount(listener: () => void): () => void {
  countListeners.add(listener);
  return () => countListeners.delete(listener);
}

function notifyCount() {
  countListeners.forEach((listener) => listener());
}

let testOverride: ModelContextLike | null | undefined;

/**
 * Test seam: force the resolved model context (null = "unavailable") and forget
 * earlier registrations.
 */
export function __setModelContextForTests(mc: ModelContextLike | null) {
  testOverride = mc;
  registrations.clear();
  warned = false;
}

function nativeModelContext(): ModelContextLike | null {
  const d = globalThis as any;
  return (d.document?.modelContext ??
    d.navigator?.modelContext ??
    null) as ModelContextLike | null;
}

let cached: ModelContextLike | null | undefined;

export async function getModelContext(): Promise<ModelContextLike | null> {
  if (testOverride !== undefined) return testOverride;
  if (cached !== undefined) return cached;

  const native = nativeModelContext();
  if (native) {
    cached = native;
    return cached;
  }
  // No native API — load the polyfill so an agent/extension can still connect.
  try {
    await import("@mcp-b/global");
    cached = nativeModelContext();
  } catch {
    cached = null;
  }
  return cached ?? null;
}

/**
 * Register one tool. Returns an unregister fn. If no model context is
 * available, `cancelled` is already aborted, or the browser refuses the tool,
 * the returned fn does nothing, so callers never need to branch on support.
 *
 * `mc.registerTool` may return a promise. It is not awaited, so one that never
 * settles cannot keep the unregister fn from the caller; the tool counts once
 * it resolves.
 */
export async function registerTool(
  descriptor: WebMcpToolDescriptor,
  cancelled?: AbortSignal,
): Promise<() => void> {
  const mc = await getModelContext();
  if (!mc || cancelled?.aborted) return () => {};
  const controller = new AbortController();
  const { signal } = controller;

  const refused = (error: unknown) => {
    // An abort of ours rejects a pending registration: that is no refusal.
    if (signal.aborted || warned) return;
    warned = true;
    console.warn("WebMCP: the browser refused to register a tool.", error);
  };

  let result: unknown;
  try {
    result = mc.registerTool(descriptor as object, { signal });
  } catch (error) {
    refused(error);
    return () => {};
  }
  Promise.resolve(result).then(() => {
    if (signal.aborted) return;
    registrations.add(controller);
    notifyCount();
  }, refused);

  return () => {
    controller.abort();
    if (registrations.delete(controller)) notifyCount();
  };
}
