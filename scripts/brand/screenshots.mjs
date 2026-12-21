#!/usr/bin/env node
// Retakes the README and docs screenshots (docs/screenshots/*.jpg) from a local dev server
// seeded with the demo data. Run it against an empty local database:
//
//   rm -rf .wrangler/state/v3/d1
//   npx wrangler d1 migrations apply postyard-db --local
//   npx wrangler d1 execute postyard-db --local --file=seeds/demo.sql
//   yarn dev:e2e                              # in another terminal, port 8788
//   node scripts/brand/screenshots.mjs [only…]  # e.g. `table-view` to retake one
//   node scripts/brand/screenshots.mjs --video  # the README demo video, as build/demo.mp4 (needs ffmpeg)
//
// It creates the administrator "Postyard Demo" with a random password, switches the
// account to dark mode, adds a newsletter and some automations, then saves each view.
// `mail-agent` runs the native agent on the dev server's Workers AI binding: real model
// calls, a few cents, on the Cloudflare account wrangler is signed in to. The video
// opens the conversation it leaves, so take the screenshots before the video.
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const BASE = process.env.POSTYARD_URL ?? "http://localhost:8788";
const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "..", "..", "docs", "screenshots");
const VIEWPORT = { width: 1512, height: 765 };
// The local administrator's sign-in, kept in the gitignored .wrangler/ so a second run signs in.
const CREDS = join(here, "..", "..", ".wrangler", "screenshot-admin.json");

async function api(ctx, method, path, body) {
  const res = await ctx.request.fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: BASE },
    data: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok()) {
    throw new Error(`${method} ${path}: ${res.status()} ${await res.text()}`);
  }
  return res.status() === 204 ? null : res.json().catch(() => null);
}

/** The administrator, dark mode, a newsletter and a few automations. */
async function prepare(ctx) {
  let creds = null;
  try {
    creds = JSON.parse(readFileSync(CREDS, "utf8"));
  } catch {
    // No saved sign-in yet: set up the administrator below.
  }
  const status = await api(ctx, "GET", "/api/setup/status");
  if (status.setupRequired) {
    creds = {
      email: "demo@example.com",
      password: randomBytes(18).toString("base64url"),
    };
    await api(ctx, "POST", "/api/setup", { name: "Postyard Demo", ...creds });
    writeFileSync(CREDS, JSON.stringify(creds), { mode: 0o600 });
  } else if (!creds) {
    throw new Error(
      `setup is done but ${CREDS} is missing: start from an empty local database`,
    );
  }
  await api(ctx, "POST", "/api/auth/sign-in/email", creds);
  await api(ctx, "PATCH", "/api/user/preferences", { colorMode: "dark" });
  const session = await api(ctx, "GET", "/api/auth/get-session");
  const userId = session.user.id;

  const rules = await api(ctx, "GET", "/api/admin/rules");
  if (rules.length === 0) {
    const make = [
      {
        name: "Bug reports are assigned to me",
        inbox: "support@givefeedback.dev",
        conditions: [{ field: "subject", operator: "contains", value: "bug" }],
        actions: [{ type: "assign", userId }],
      },
      {
        name: "Invoices and receipts",
        conditions: [{ field: "body", operator: "contains", value: "invoice" }],
        actions: [{ type: "archive" }],
      },
      {
        name: "Weekend auto-reply",
        inbox: "support@givefeedback.dev",
        conditions: [],
        actions: [
          {
            type: "auto_reply",
            subject: "We got your message",
            bodyText:
              "Thanks for writing in. We reply within a few hours on weekdays.",
          },
        ],
      },
      {
        name: "Likely spam",
        conditions: [{ field: "spam_score", operator: "gte", value: 6 }],
        actions: [{ type: "mark_spam" }],
      },
    ];
    for (const [position, rule] of make.entries()) {
      await api(ctx, "POST", "/api/admin/rules", { ...rule, position });
    }
  }

  const lists = await api(ctx, "GET", "/api/lists");
  let list = (Array.isArray(lists) ? lists : (lists.lists ?? [])).find(
    (l) => l.name === "Product updates",
  );
  list ??= await api(ctx, "POST", "/api/lists", {
    name: "Product updates",
    description: "The monthly GiveFeedback newsletter",
    fromAddress: "marketing@givefeedback.dev",
  });
  const campaigns = await api(ctx, "GET", "/api/campaigns");
  let campaign = (
    Array.isArray(campaigns) ? campaigns : (campaigns.campaigns ?? [])
  )[0];
  campaign ??= await api(ctx, "POST", "/api/campaigns", {
    name: "December product update",
    subject: "What's new in GiveFeedback: voice notes and a daily digest",
    listId: list.id,
    format: "block",
    bodyJson: {
      version: 1,
      blocks: [
        {
          id: "h1",
          type: "heading",
          data: {
            level: 1,
            html: "Voice notes, a daily digest, and faster replays",
          },
        },
        {
          id: "p1",
          type: "paragraph",
          data: {
            html: "Hi {{subscriber_name}}, here is what shipped in GiveFeedback this month.",
          },
        },
        {
          id: "l1",
          type: "list",
          data: {
            ordered: false,
            items: [
              "<b>Voice notes</b>: clients can talk through a bug while they record.",
              "<b>Daily digest</b>: one summary email per project instead of a notification per session.",
              "<b>Replays load twice as fast</b> on long sessions.",
            ],
          },
        },
        {
          id: "q1",
          type: "quote",
          data: {
            html: "The digest alone saved our team an hour a day.",
            caption: "Vera Okafor, Oakhouse Design",
          },
        },
        {
          id: "b1",
          type: "button",
          data: {
            label: "Read the changelog",
            href: "https://givefeedback.dev/changelog",
          },
        },
        { id: "s1", type: "separator", data: {} },
        {
          id: "p2",
          type: "paragraph",
          data: {
            html: 'You get this because you use GiveFeedback. <a href="{{unsubscribe_url}}">Unsubscribe</a>',
          },
        },
      ],
    },
  });
  return { userId, campaignId: campaign.id };
}

async function settle(page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
}

async function shot(page, name) {
  await page.mouse.move(VIEWPORT.width - 2, VIEWPORT.height - 2);
  await settle(page);
  await page.screenshot({
    path: join(OUT, `${name}.jpg`),
    type: "jpeg",
    quality: 82,
  });
  console.log(`wrote docs/screenshots/${name}.jpg`);
}

/**
 * Stands in for a browser's WebMCP host: the page registers its tools here,
 * and callTool() invokes them the way a connected agent would, so the Agent
 * Plan tab and the activity feed render real tool calls on the demo data.
 */
function installModelContext() {
  const tools = new Map();
  window.__webmcpTools = tools;
  Object.defineProperty(navigator, "modelContext", {
    value: {
      registerTool(descriptor, opts) {
        tools.set(descriptor.name, descriptor);
        opts?.signal?.addEventListener("abort", () => {
          if (tools.get(descriptor.name) === descriptor) {
            tools.delete(descriptor.name);
          }
        });
      },
    },
  });
}

async function callTool(page, name, args) {
  await page.waitForFunction((n) => window.__webmcpTools?.has(n), name);
  const text = await page.evaluate(
    async ([n, a]) => {
      const result = await window.__webmcpTools.get(n).execute(a);
      if (result?.isError) throw new Error(JSON.stringify(result));
      return result?.content?.[0]?.text ?? "null";
    },
    [name, args],
  );
  await page.waitForTimeout(700);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Runs the summarize-unread playbook through the page's WebMCP tools on the
 * Agent Plan tab, stopping after `readCount` contacts have been read.
 */
async function agentPlan(page, { readCount }) {
  await page.goto(`${BASE}/?ui=default&view=agent-plan`);
  await settle(page);
  const rows = await callTool(page, "list_conversations", { unread: true });
  const list = Array.isArray(rows)
    ? rows
    : (Object.values(rows).find(Array.isArray) ?? []);
  const names = [
    ...new Set(
      list
        .map((row) => row.name ?? row.contactName ?? row.displayName)
        .filter(Boolean),
    ),
  ].slice(0, 4);
  if (names.length <= readCount) {
    throw new Error(`too few unread contacts: ${JSON.stringify(rows)}`);
  }
  const steps = [
    "Find unread mail",
    ...names.map((name) => `Read unread from ${name}`),
    "Write summary",
  ];
  const plan = (doneCount) => ({
    title: "Summarize all unread email",
    steps: steps.map((label, i) => ({
      label,
      status: i < doneCount ? "done" : i === doneCount ? "active" : "pending",
    })),
  });
  await callTool(page, "visualize_plan", plan(1));
  for (const [i, name] of names.slice(0, readCount).entries()) {
    await callTool(page, "search_emails", { q: name.split(" ")[0] });
    await callTool(page, "visualize_plan", plan(i + 2));
  }
  await callTool(page, "search_emails", { q: names[readCount].split(" ")[0] });
}

const SHOTS = {
  async "inbox-timeline"(page) {
    await page.goto(`${BASE}/?ui=default`);
    await settle(page);
    await page
      .getByText("Vera Okafor")
      .filter({ visible: true })
      .first()
      .click();
    await shot(page, "inbox-timeline");
  },
  async "gmail-layout"(page) {
    await page.goto(`${BASE}/?ui=gmail`);
    await shot(page, "gmail-layout");
  },
  async "outlook-layout"(page) {
    await page.goto(`${BASE}/?ui=outlook`);
    await settle(page);
    await page
      .getByText("Chloe Schmidt")
      .filter({ visible: true })
      .first()
      .click();
    await shot(page, "outlook-layout");
  },
  async templates(page) {
    await page.goto(`${BASE}/templates?ui=default`);
    await shot(page, "templates");
  },
  async sequences(page) {
    await page.goto(`${BASE}/sequences?ui=default`);
    await shot(page, "sequences");
  },
  async "mailbox-view"(page) {
    await page.goto(`${BASE}/mail/support@givefeedback.dev/inbox?ui=default`);
    await settle(page);
    await page
      .getByText("Can we self-host the widget script?")
      .filter({ visible: true })
      .first()
      .click();
    await shot(page, "mailbox-view");
  },
  async automations(page) {
    await page.goto(`${BASE}/automations?ui=default`);
    await shot(page, "automations");
  },
  async "newsletter-editor"(page, { campaignId }) {
    await page.goto(`${BASE}/campaigns/${campaignId}?ui=default`);
    await shot(page, "newsletter-editor");
  },
  async "audit-log"(page) {
    await page.goto(`${BASE}/admin/audit?ui=default`);
    await shot(page, "audit-log");
  },
  async "agent-plan"(page) {
    await agentPlan(page, { readCount: 2 });
    await shot(page, "agent-plan");
  },
  // The native agent on Workers AI: each run makes real model calls, a few
  // cents on the Cloudflare account the dev server is signed in to.
  async "mail-agent"(page) {
    // Start from an empty session list so the shot shows this one run.
    const { sessions } = await api(
      page.context(),
      "GET",
      "/api/agent/sessions",
    );
    for (const session of sessions) {
      await api(page.context(), "DELETE", `/api/agent/sessions/${session.id}`);
    }
    await page.goto(`${BASE}/?ui=default`);
    await settle(page);
    await page
      .getByRole("button", { name: /Toggle mail agent/ })
      .filter({ visible: true })
      .first()
      .click();
    await page.getByTestId("agent-new-session").click();
    await page.getByText("Ask about the current inbox").waitFor();
    const composer = page.getByLabel("Message the mail agent");
    const send = page.getByRole("button", { name: "Send", exact: true });
    // The composer remounts once the chat connects, dropping early input.
    for (let tries = 0; !(await send.isEnabled()); tries++) {
      if (tries === 20) throw new Error("the agent composer never took input");
      await composer.fill("Summarize all unread email");
      await page.waitForTimeout(1000);
    }
    await send.click();
    await page.getByRole("button", { name: "Stop" }).waitFor();
    await page
      .getByRole("button", { name: "Stop" })
      .waitFor({ state: "detached", timeout: 180_000 });
    await shot(page, "mail-agent");
  },
  async "table-view"(page) {
    await page.goto(`${BASE}/?ui=default`);
    await settle(page);
    await page
      .getByRole("button", { name: "Table" })
      .or(page.getByRole("tab", { name: "Table" }))
      .filter({ visible: true })
      .first()
      .click();
    await shot(page, "table-view");
  },
};

/** A walk through the main views, at a pace a reader can follow. */
async function walkthrough(page, { campaignId }) {
  const pause = (ms) => page.waitForTimeout(ms);
  const visible = (text) =>
    page.getByText(text).filter({ visible: true }).first();
  await page.goto(`${BASE}/?ui=default`);
  await settle(page);
  await pause(1500);
  await visible("Vera Okafor").click();
  await settle(page);
  await pause(3000);
  await page
    .getByRole("button", { name: "Table" })
    .or(page.getByRole("tab", { name: "Table" }))
    .first()
    .click();
  await settle(page);
  await pause(3000);
  await page.goto(`${BASE}/mail/support@givefeedback.dev/inbox?ui=default`);
  await settle(page);
  await pause(800);
  await visible("Can we self-host the widget script?").click();
  await settle(page);
  await pause(3000);
  await page.goto(`${BASE}/automations?ui=default`);
  await settle(page);
  await pause(3000);
  await page.goto(`${BASE}/campaigns/${campaignId}?ui=default`);
  await settle(page);
  await pause(2000);
  await page.mouse.move(VIEWPORT.width / 2, VIEWPORT.height / 2);
  await page.mouse.wheel(0, 200);
  await pause(2500);
  await agentPlan(page, { readCount: 3 });
  await pause(2500);
  // The run the mail-agent shot left in the panel, on a fresh page so the
  // activity toasts are gone.
  await page.goto(`${BASE}/?ui=default`);
  await settle(page);
  await page
    .getByRole("button", { name: /Toggle mail agent/ })
    .filter({ visible: true })
    .first()
    .click();
  await settle(page);
  await pause(3500);
  await page.keyboard.press("Escape");
  await page.goto(`${BASE}/?ui=gmail`);
  await settle(page);
  await pause(3000);
  await page.goto(`${BASE}/?ui=outlook`);
  await settle(page);
  await visible("Chloe Schmidt").click();
  await settle(page);
  await pause(3000);
  await page.goto(`${BASE}/?ui=default`);
}

async function video(browser) {
  const root = join(here, "..", "..");
  const dir = join(root, "build", "demo-video");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const setup = await browser.newContext({
    viewport: VIEWPORT,
    colorScheme: "dark",
  });
  const state = await prepare(setup);
  const storageState = await setup.storageState();
  await setup.close();
  const ctx = await browser.newContext({
    viewport: VIEWPORT,
    colorScheme: "dark",
    storageState,
    recordVideo: { dir, size: VIEWPORT },
  });
  await ctx.addInitScript(installModelContext);
  const page = await ctx.newPage();
  await walkthrough(page, state);
  const webm = await page.video().path();
  await ctx.close();
  const out = join(root, "build", "demo.mp4");
  execFileSync("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    "-i",
    webm,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-crf",
    "20",
    "-movflags",
    "+faststart",
    out,
  ]);
  rmSync(dir, { recursive: true, force: true });
  console.log("wrote build/demo.mp4");
}

async function main() {
  if (process.argv.includes("--video")) {
    const browser = await chromium.launch();
    try {
      await video(browser);
    } finally {
      await browser.close();
    }
    return;
  }
  const only = process.argv.slice(2);
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 2,
      colorScheme: "dark",
    });
    await ctx.addInitScript(installModelContext);
    const state = await prepare(ctx);
    const page = await ctx.newPage();
    for (const [name, take] of Object.entries(SHOTS)) {
      if (only.length && !only.includes(name)) continue;
      try {
        await take(page, state);
      } catch (err) {
        const debug = join(OUT, `${name}.failed.png`);
        await page.screenshot({ path: debug }).catch(() => {});
        throw new Error(
          `${name}: ${err.message.split("\n").slice(0, 14).join(" | ")} (page: ${page.url()}, see ${debug})`,
        );
      }
    }
  } finally {
    await browser.close();
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
