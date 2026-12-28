import { test, expect } from "../fixtures/test";
import { truncateAndReseed } from "../support/reset-db";

test.describe.serial("native agent panel", () => {
  test.beforeAll(() => {
    truncateAndReseed();
  });

  test("panel toggles and shows the not-configured hint", async ({ page }) => {
    await page.route("**/api/agent/status", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          configured: false,
          provider: null,
          model: null,
        }),
      });
    });
    await page.goto("/");

    const toggle = page.getByRole("button", { name: /^Toggle mail agent/ });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("agent-not-configured")).toBeVisible();
    await expect(page.getByTestId("agent-composer")).toBeDisabled();

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("agent-not-configured")).not.toBeVisible();
  });

  test("keeps the composer in the viewport with a long transcript", async ({
    page,
  }) => {
    await page.route("**/api/agent/status", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          configured: true,
          provider: "openai",
          model: "layout-test",
        }),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: /^Toggle mail agent/ }).click();
    await page.getByTestId("agent-new-session").click();

    const transcript = page.getByTestId("agent-transcript");
    await expect(transcript).toBeVisible();
    await transcript.evaluate((element) => {
      const filler = document.createElement("div");
      filler.dataset.testid = "agent-layout-filler";
      filler.style.height = "3000px";
      filler.textContent = "Long agent answer";
      element.appendChild(filler);
    });

    await expect
      .poll(() =>
        transcript.evaluate(
          (element) => element.scrollHeight > element.clientHeight,
        ),
      )
      .toBe(true);

    const viewportHeight = await page.evaluate(() => window.innerHeight);
    const composerBox = await page.getByTestId("agent-composer").boundingBox();
    expect(composerBox).not.toBeNull();
    expect(composerBox!.y).toBeGreaterThanOrEqual(0);
    expect(composerBox!.y + composerBox!.height).toBeLessThanOrEqual(
      viewportHeight,
    );
    expect(
      await page.evaluate(() => document.scrollingElement?.scrollTop ?? -1),
    ).toBe(0);
  });

  test("keeps the page scrolling on long dashboard content", async ({
    page,
  }) => {
    await page.goto("/templates");

    // The shell scrolls the page inside its work panel, not the document.
    const scroller = page.locator("main .pt-scroll");
    await scroller.evaluate((element) => {
      const filler = document.createElement("div");
      filler.dataset.testid = "dashboard-scroll-filler";
      // A flex item: min-height keeps it from shrinking to its text.
      filler.style.minHeight = "3000px";
      filler.textContent = "Long dashboard content";
      element.appendChild(filler);
    });

    await expect
      .poll(() =>
        scroller.evaluate(
          (element) => element.scrollHeight > element.clientHeight,
        ),
      )
      .toBe(true);

    await scroller.evaluate((element) => element.scrollTo(0, 200));
    await expect
      .poll(() => scroller.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
  });

  test("creates, renames, and archives a session", async ({
    page,
    uniqueName,
  }) => {
    const title = uniqueName("agent-session");

    await page.goto("/");
    // Earlier tests in this serial file can leave untitled sessions behind,
    // and every untitled row has a "Rename session" button. Start clean.
    await page.evaluate(async () => {
      const res = await fetch("/api/agent/sessions");
      const { sessions } = (await res.json()) as {
        sessions: { id: string; archivedAt: number | null }[];
      };
      await Promise.all(
        sessions
          .filter((session) => session.archivedAt === null)
          .map((session) =>
            fetch(`/api/agent/sessions/${encodeURIComponent(session.id)}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ archived: true }),
            }),
          ),
      );
    });
    await page.getByRole("button", { name: /^Toggle mail agent/ }).click();
    await page.getByTestId("agent-new-session").click();
    await expect(
      page.getByText("New conversation", { exact: true }),
    ).toBeVisible();

    page.once("dialog", async (dialog) => {
      expect(dialog.type()).toBe("prompt");
      await dialog.accept(title);
    });
    await page.getByRole("button", { name: "Rename session" }).click();
    await expect(page.getByText(title, { exact: true })).toBeVisible();

    await page.getByRole("button", { name: `Archive ${title}` }).click();
    await expect(page.getByText(title, { exact: true })).not.toBeVisible();

    await page.getByRole("checkbox", { name: "Show archived" }).check();
    await expect(page.getByText(title, { exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: `Restore ${title}` }),
    ).toBeVisible();
  });

  test.describe("over the page, on a tablet", () => {
    test.use({ viewport: { width: 768, height: 1024 } });

    test("a new message or another page keeps the text and the session", async ({
      page,
      api,
    }) => {
      const { sessions } = await (await api.get("/api/agent/sessions")).json();
      for (const { id } of sessions)
        await api.delete(`/api/agent/sessions/${encodeURIComponent(id)}`);
      await page.route("**/api/agent/status", (route) =>
        route.fulfill({
          json: { configured: true, provider: "openai", model: "layout-test" },
        }),
      );
      // Each session has one answer, which names it and offers a draft.
      await page.route("**/get-messages*", (route) => {
        const name = new URL(route.request().url()).pathname.split("/").at(-2)!;
        return route.fulfill({
          json: [
            {
              id: `answer-${name}`,
              role: "assistant",
              parts: [
                { type: "text", text: `Answer in ${name}` },
                {
                  type: "tool-draft_message",
                  toolCallId: `draft-${name}`,
                  state: "output-available",
                  input: {},
                  output: { saved: true, contextKey: "compose:e2e-agent" },
                },
              ],
            },
          ],
        });
      });

      await page.goto("/?ui=default");
      const toggle = page.getByRole("button", { name: /^Toggle mail agent/ });
      const panel = page.locator("[data-agent-panel]");
      const box = page.getByTestId("agent-composer");
      const rows = panel.getByText("New conversation", { exact: true });
      await toggle.click();
      for (const count of [1, 2]) {
        await page.getByTestId("agent-new-session").click();
        await expect(rows).toHaveCount(count);
      }
      // Work in the older one: the newest is what a fresh panel opens.
      const answer = panel.getByText(/^Answer in /);
      await expect(answer).toBeVisible();
      const newest = await answer.innerText();
      await rows.last().click();
      await expect(answer).not.toHaveText(newest);
      const older = await answer.innerText();
      await box.fill("A question that is not sent");

      const stillThere = async () => {
        await expect(box).toBeVisible();
        await expect(box).toHaveValue("A question that is not sent");
        await expect(answer).toHaveText(older);
      };

      await panel.getByRole("button", { name: "Open draft" }).click();
      const compose = page.getByRole("dialog", { name: "New message" });
      await expect(compose).toBeVisible();
      await expect(box).not.toBeVisible();
      await compose.getByRole("button", { name: "Close", exact: true }).click();
      await expect(compose).not.toBeVisible();
      await toggle.click();
      await stillThere();

      await page.keyboard.press("Control+k");
      await page.keyboard.type("Templates");
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/templates/);
      await expect(box).not.toBeVisible();
      await toggle.click();
      await stillThere();
    });

    test("the page behind it is out of reach, and gets the focus back", async ({
      page,
    }) => {
      const changes: string[] = [];
      await page.route(/\/api\/(mail-state|messages\/)/, async (route) => {
        const body = route.request().postData() ?? "";
        if (!/"(archived|starred|trashed)"/.test(body)) return route.fallback();
        changes.push(body);
        await route.fulfill({ json: { data: [], undo: [], success: true } });
      });
      await page.goto("/?ui=default");
      const row = page
        .getByTestId("person-row")
        .filter({ hasText: "Bob Brown" });
      await expect(row).toBeVisible();
      await row.focus();
      await page.keyboard.press("Control+j");
      const panel = page.locator("[data-agent-panel]");
      await expect(panel).toBeFocused();

      for (const key of ["s", "e", "#", "c", "?"])
        await page.keyboard.press(key);
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press("Tab");
        expect(
          await page.evaluate(
            () =>
              document.activeElement === document.body ||
              !!document.activeElement?.closest("[data-agent-panel]"),
          ),
        ).toBe(true);
      }
      await expect(page.getByRole("dialog")).toHaveCount(1);
      expect(changes).toEqual([]);

      await page.keyboard.press("Escape");
      await expect(panel).not.toBeVisible();
      await expect(row).toBeFocused();
      // The same key works again: it was off, not missing.
      await page.keyboard.press("s");
      await expect.poll(() => changes.length).toBe(1);
    });

    test("New message from the command palette goes back to the open one", async ({
      page,
    }) => {
      await page.goto("/?ui=default");
      await expect(page.getByTestId("person-row").first()).toBeVisible();
      const newMessage = async () => {
        await page.keyboard.press("Control+k");
        await page.keyboard.type("New message");
        await page.keyboard.press("Enter");
      };
      await newMessage();
      const to = page.locator("#compose-to");
      await expect(to).toBeFocused();

      await page.keyboard.press("Control+j");
      const panel = page.locator("[data-agent-panel]");
      await expect(panel).toBeFocused();
      await newMessage();
      await expect(panel).not.toBeVisible();
      await expect(to).toBeFocused();
      await page.keyboard.type("someone@example.com");
      await expect(to).toHaveValue("someone@example.com");
    });

    test("does not cover a window that is open when the screen gets narrower", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto("/?ui=default");
      await expect(page.getByTestId("person-row").first()).toBeVisible();
      await page.keyboard.press("Control+j");
      const panel = page.locator("[data-agent-panel]");
      await expect(panel).toBeVisible();
      await page.getByTestId("person-row").first().focus();
      await page.keyboard.press("?");
      const keys = page.getByRole("dialog", { name: /shortcuts/i });
      await expect(keys).toBeVisible();

      await page.setViewportSize({ width: 768, height: 1024 });
      await expect(panel).not.toBeVisible();
      await keys.getByRole("button", { name: "Close" }).click();
      await expect(keys).not.toBeVisible();
      await page.getByRole("button", { name: /^Toggle mail agent/ }).click();
      await expect(panel).toBeVisible();
    });

    test("leaves a message that is being written in front when the screen gets narrower", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto("/?ui=default");
      await expect(page.getByTestId("person-row").first()).toBeVisible();
      await page.keyboard.press("Control+j");
      const panel = page.locator("[data-agent-panel]");
      await expect(panel).toBeVisible();
      await page.getByTestId("person-row").first().focus();
      await page.keyboard.press("c");
      const to = page.locator("#compose-to");
      await expect(to).toBeFocused();
      await page.keyboard.type("someone");

      await page.setViewportSize({ width: 768, height: 1024 });
      await expect(panel).not.toBeVisible();
      await expect(to).toBeFocused();
      await page.keyboard.type("@example.com");
      await expect(to).toHaveValue("someone@example.com");

      // Asked for, the panel does come over the message.
      await page.keyboard.press("Control+j");
      await expect(panel).toBeFocused();
    });
  });
});
