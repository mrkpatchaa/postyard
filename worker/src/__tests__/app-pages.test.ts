import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import app, { applyHtmlHeaders } from "../index";
import { applyMigrations, createTestUser } from "./helpers";

// `dist/client` is empty in the test pool, so the assets are played here: the
// app's page for every path they do not have, as `not_found_handling:
// "single-page-application"` does.
const ASSETS = {
  fetch: async (request: Request) =>
    new URL(request.url).pathname === "/favicon.svg"
      ? new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } })
      : new Response("<!doctype html>", {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
};

const get = (path: string, init?: RequestInit, assets = ASSETS) =>
  app.fetch(
    new Request(`http://localhost${path}`, init),
    { ...env, ASSETS: assets } as unknown as CloudflareBindings,
    {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext,
  );

describe("the app's page for paths without a file", () => {
  beforeAll(() => applyMigrations());

  it("answers 404 for a file that does not exist", async () => {
    for (const path of [
      "/nope.png",
      "/wp-login.php",
      "/assets/old-chunk.js",
      "/assets/old@2x.png",
      "/assets/missing",
      "/assets/app.js.map-v2",
      "/fonts/old%402x",
      "/logo@2x.png",
    ]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).toBe("Not found");
    }
  });

  it("answers 404 for it however the page's type is written", async () => {
    const page = async () =>
      new Response("<!doctype html>", {
        headers: { "Content-Type": "Text/HTML; charset=utf-8" },
      });
    expect((await get("/nope.png", undefined, { fetch: page })).status).toBe(
      404,
    );
  });

  it("still answers files and pages", async () => {
    expect((await get("/favicon.svg")).status).toBe(200);
    for (const path of [
      "/",
      "/login",
      "/mail/support@example.com/inbox",
      "/mail/support%40example.com",
    ]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("Content-Type"), path).toContain("text/html");
    }
  });

  it("asks search engines not to list a page", async () => {
    for (const path of ["/", "/login"]) {
      const { headers } = await get(path);
      expect(headers.get("X-Robots-Tag"), path).toBe("noindex, nofollow");
      // Safari keeps the first answer a tab gets for the origin.
      expect(headers.get("Origin-Agent-Cluster"), path).toBe("?1");
    }
    expect((await get("/favicon.svg")).headers.has("X-Robots-Tag")).toBe(false);
  });
});

describe("the security headers of a page", () => {
  beforeAll(() => applyMigrations());

  const POLICY =
    "script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

  it("are on an HTML answer", async () => {
    for (const path of ["/", "/login"]) {
      const { headers } = await get(path);
      expect(headers.get("Content-Security-Policy"), path).toBe(POLICY);
      expect(headers.get("X-Frame-Options"), path).toBe("SAMEORIGIN");
    }
  });

  it("are on an HTML answer however its type is written", () => {
    const { headers } = applyHtmlHeaders(
      new Response("<p>a page</p>", {
        headers: { "Content-Type": "Text/HTML; charset=utf-8" },
      }),
    );
    expect(headers.get("Content-Security-Policy")).toBe(POLICY);
  });

  it("are not on JSON or a file of the app", async () => {
    for (const path of ["/doc", "/favicon.svg"]) {
      const { headers } = await get(path);
      expect(headers.has("Content-Security-Policy"), path).toBe(false);
      expect(headers.has("X-Frame-Options"), path).toBe(false);
    }
  });

  it("leave an answer's own policy as it is", () => {
    const { headers } = applyHtmlHeaders(
      new Response("<p>a stored file</p>", {
        headers: {
          "Content-Type": "text/html",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Frame-Options": "DENY",
        },
      }),
    );
    expect(headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(headers.get("X-Frame-Options")).toBe("DENY");
  });
});

describe("API addresses without a route", () => {
  beforeAll(() => applyMigrations());

  it("answer a JSON 404, never the app's page", async () => {
    const { apiKey } = await createTestUser({ id: "api-404" });
    const signedIn = { headers: { Authorization: `Bearer ${apiKey}` } };
    const answers = [
      await get("/api", signedIn),
      await get("/api/unknown", signedIn),
      await get("/api/unknown/file.png", signedIn),
      await get("/api/people", { ...signedIn, method: "DELETE" }),
      // Its other methods are public.
      await get("/api/unsubscribe"),
    ];
    for (const res of answers) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Not found" });
    }
  });

  it("still ask for a sign-in first", async () => {
    for (const path of ["/api", "/api/unknown"]) {
      expect((await get(path)).status, path).toBe(401);
    }
  });
});

describe("the API reference", () => {
  beforeAll(() => applyMigrations());

  it("is JSON, with no page that runs another host's script", async () => {
    const old = await get("/swagger-ui");
    expect(old.status).toBe(302);
    expect(old.headers.get("Location")).toBe("/doc");
    expect((await get("/api/auth/reference")).status).toBe(404);
    for (const path of ["/doc", "/api/auth/open-api/generate-schema"]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(await res.json(), path).toHaveProperty("openapi");
    }
  });
});
