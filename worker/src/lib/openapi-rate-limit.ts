import type { OpenAPIHono } from "@hono/zod-openapi";

const RATE_LIMITED = "RateLimited";

/**
 * Documents the `RATE_LIMITED` answer (docs/users-and-api-keys.md, "Request
 * limits") on every registered operation whose path `limited` accepts. An
 * operation with a 429 of its own names both cases there. Call it after the
 * routers are mounted.
 */
export function documentRateLimit(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  { openAPIRegistry }: OpenAPIHono<any>,
  limited: (path: string) => boolean,
): void {
  openAPIRegistry.registerComponent("responses", RATE_LIMITED, {
    description:
      "Too many calls in a minute, with this API key's user or from this address (see Request limits). Nothing was done: retry after the `Retry-After` seconds.",
    headers: {
      "Retry-After": {
        description: "Seconds to wait, at most 60.",
        schema: { type: "string", example: "42" },
      },
    },
    content: {
      "application/json": {
        schema: {
          type: "object",
          properties: {
            error: { type: "string" },
            code: { type: "string", enum: ["RATE_LIMITED"] },
          },
          required: ["error", "code"],
        },
      },
    },
  });
  for (const definition of openAPIRegistry.definitions) {
    if (definition.type !== "route" || !limited(definition.route.path)) {
      continue;
    }
    definition.route.responses = {
      429: { $ref: `#/components/responses/${RATE_LIMITED}` },
      ...definition.route.responses,
    };
  }
}
