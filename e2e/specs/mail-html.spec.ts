// e2e/specs/mail-html.spec.ts
// Covers: a message's HTML keeps its own look and stays inside its own box, in
// the three mail layouts. Alice's newest message in marketing@ (e_m_a2) gets a
// body whose styles name the app's own elements.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/test";
import { execLocalSql, truncateAndReseed } from "../support/reset-db";

const BODY = `<p id="styled">Styled by the sender</p>
<style>
  #styled { color: rgb(1, 2, 3); }
  button, [role="button"], header { display: none !important; }
  h1, .h, .s, table, section > p { display: none !important; }
  :host { position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; }
  .cover { position: fixed; inset: 0; z-index: 2147483647; background: rgb(250, 240, 200); }
</style>
<form action="/"><p>Your answer</p><input name="a" /><select><option>One</option></select><textarea>Notes</textarea><button>Send it</button></form>
<p style="height: 60px"></p>
<div class="cover"></div>`;

const LAYOUTS = ["default", "gmail", "outlook"] as const;

async function openMessage(page: Page, layout: (typeof LAYOUTS)[number]) {
  await page.goto(`/?ui=${layout}`);
  if (layout === "default") {
    await page.getByText("Alice Anderson").click();
    await page
      .getByTestId("inbox-tab")
      .filter({ hasText: "marketing" })
      .click();
  } else {
    await page
      .getByTestId(layout === "gmail" ? "gmail-row" : "ol-row")
      .filter({ hasText: "Alice Anderson" })
      .first()
      .click();
  }
  // The Outlook layout may show the newest message as one line.
  await expect(async () => {
    const line = page.locator(".ol-msg-collapsed-btn").first();
    if (await line.isVisible()) await line.click();
    await expect(page.locator("#styled")).toBeAttached({ timeout: 1000 });
  }).toPass();
}

test.describe("the HTML of a message", () => {
  // A slow image from another host.
  const images = createServer((_, res) => {
    setTimeout(() => {
      res.setHeader("Content-Type", "image/svg+xml");
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
    }, 1500);
  });

  test.beforeAll(async () => {
    await new Promise<void>((done) => images.listen(0, done));
    const { port } = images.address() as AddressInfo;
    const html = `${BODY}<img src="http://localhost:${port}/slow.svg" />`;
    truncateAndReseed();
    execLocalSql(
      `UPDATE emails SET body_html = '${html.replace(/'/g, "''")}', received_at = received_at + 60 WHERE id = 'e_m_a2'`,
    );
  });
  test.afterAll(() => {
    images.close();
    truncateAndReseed();
  });

  for (const layout of LAYOUTS) {
    test(`keeps to its box in the ${layout} layout`, async ({ page }) => {
      await openMessage(page, layout);
      const styled = page.locator("#styled");
      await expect(styled).toHaveCSS("color", "rgb(1, 2, 3)");

      // A real click: Playwright refuses one on a button that is hidden or
      // covered.
      const reply = page.getByRole("button", { name: "Reply", exact: true });
      await expect(reply.last()).toBeVisible();
      await reply.last().click();
      await expect(
        page.locator(".ProseMirror[contenteditable=true]").first(),
      ).toBeVisible();
    });
  }

  test("shows the text of a form without its controls", async ({ page }) => {
    await openMessage(page, "default");
    const body = page.locator("#styled").locator("xpath=..");
    await expect(body).toContainText("Your answer");
    await expect(body).toContainText("Send it");
    await expect(
      body.locator("form, input, select, textarea, button"),
    ).toHaveCount(0);
  });

  for (const layout of ["gmail", "outlook"] as const) {
    test(`prints in its own box from the ${layout} layout`, async ({
      page,
      context,
    }) => {
      // In place of the print dialog: were the images of the page there?
      await context.addInitScript(() => {
        window.print = () => {
          const images = (root: ParentNode): HTMLImageElement[] =>
            Array.from(root.querySelectorAll("*")).flatMap((el) => [
              ...(el instanceof HTMLImageElement ? [el] : []),
              ...(el.shadowRoot ? images(el.shadowRoot) : []),
            ]);
          const all = images(document);
          document.documentElement.dataset.printed = String(
            all.length > 0 && all.every((img) => img.naturalWidth > 0),
          );
        };
      });
      await openMessage(page, layout);
      const opened = page.waitForEvent("popup");
      if (layout === "gmail") {
        await page.getByRole("button", { name: "Print all" }).click();
      } else {
        const message = page.locator(".ol-msg").first();
        await message.getByRole("button", { name: "More actions" }).click();
        await page
          .getByRole("menuitem", { name: "Print", exact: true })
          .click();
      }
      const print = await opened;

      await expect(print.locator("#styled")).toHaveCSS("color", "rgb(1, 2, 3)");
      await expect(print.locator("h1").first()).toBeVisible();
      if (layout === "gmail") {
        // Each message's header, and the text of another message.
        for (const header of await print.locator(".h").all())
          await expect(header).toBeVisible();
        await expect(print.getByText("Welcome aboard!")).toBeVisible();
      } else {
        await expect(print.getByRole("cell", { name: "From" })).toBeVisible();
      }
      // The top of the page shows the page, not the message.
      const onTop = await print
        .locator("h1")
        .first()
        .evaluate((h1) => {
          const { left, top } = h1.getBoundingClientRect();
          return document.elementFromPoint(left + 5, top + 5) === h1;
        });
      expect(onTop).toBe(true);
      await expect(
        print.locator("form, input, select, textarea, button"),
      ).toHaveCount(0);
      await expect(print.locator("html")).toHaveAttribute(
        "data-printed",
        "true",
      );
    });
  }
});
