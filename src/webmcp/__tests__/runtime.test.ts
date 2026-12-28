import { describe, it, expect, afterEach, vi } from "vitest";
import { ok, okJson, fail } from "../result";
import {
  registerTool,
  registeredToolCount,
  __setModelContextForTests,
} from "../runtime";

afterEach(() => __setModelContextForTests(null));

describe("result helpers", () => {
  it("ok wraps text", () => {
    expect(ok("hi")).toEqual({ content: [{ type: "text", text: "hi" }] });
  });
  it("okJson stringifies", () => {
    expect(okJson({ a: 1 })).toEqual({
      content: [{ type: "text", text: JSON.stringify({ a: 1 }, null, 2) }],
    });
  });
  it("fail marks isError", () => {
    expect(fail("bad")).toEqual({
      content: [{ type: "text", text: "bad" }],
      isError: true,
    });
  });
});

describe("registerTool", () => {
  it("registers against the model context and returns an unregister fn", async () => {
    const registered: any[] = [];
    __setModelContextForTests({
      registerTool: (d: any) => registered.push(d),
    });
    const unregister = await registerTool({
      name: "t",
      description: "d",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ok("x"),
    });
    expect(registered).toHaveLength(1);
    expect(registered[0].name).toBe("t");
    expect(typeof unregister).toBe("function");
  });

  it("no-ops (returns a fn) when no model context is available", async () => {
    __setModelContextForTests(null);
    const unregister = await registerTool({
      name: "t",
      description: "d",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ok("x"),
    });
    expect(typeof unregister).toBe("function");
  });

  it("counts only the tools the browser accepted", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tool = {
      name: "t",
      description: "d",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ok("x"),
    } as const;

    __setModelContextForTests({
      registerTool: () => {
        throw new DOMException("not origin-keyed", "SecurityError");
      },
    });
    (await registerTool(tool))();
    await registerTool(tool);
    expect(registeredToolCount()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockClear();
    __setModelContextForTests({
      registerTool: () =>
        Promise.reject(new DOMException("not origin-keyed", "SecurityError")),
    });
    await registerTool(tool);
    await registerTool(tool);
    expect(registeredToolCount()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();

    __setModelContextForTests({ registerTool: () => undefined });
    const unregister = await registerTool(tool);
    expect(registeredToolCount()).toBe(1);
    unregister();
    expect(registeredToolCount()).toBe(0);
  });
});
