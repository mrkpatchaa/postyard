// e2e/specs/keyboard.spec.ts
// Covers: working the mail lists with the keyboard only, in the three layouts
// and in /mail: which message a key acts on, windows over the list, the
// setting that turns single-letter shortcuts off, and the way in by Tab.
//
// Seed gives us Alice (p_alice), Bob (p_bob) and a third person (p_mailbox)
// in the inbox.
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "../fixtures/test";
import { truncateAndReseed } from "../support/reset-db";

const PREFERENCES = "**/api/user/preferences";
const MAIL = "/mail/support%40e2e.test/inbox?ui=default";

/** Every list, with its row for Bob (in /mail: the fixture message). */
const LISTS = [
  { name: "default", url: "/?ui=default", row: "person-row", id: "p_bob" },
  { name: "gmail", url: "/?ui=gmail", row: "gmail-row", id: "p_bob" },
  { name: "outlook", url: "/?ui=outlook", row: "ol-row", id: "p_bob" },
  { name: "/mail", url: MAIL, row: "mail-message-row", id: "e_mailbox_1" },
] as const;
type List = (typeof LISTS)[number];

const OTHER = { row: "Alice Anderson", mail: "Mailbox bulk second" };

function rowOf(page: Page, list: List, which: "one" | "other" = "one") {
  const mail = list.name === "/mail";
  const text =
    which === "other"
      ? mail
        ? OTHER.mail
        : OTHER.row
      : mail
        ? "Mailbox fixture message"
        : "Bob Brown";
  const row = page.getByTestId(list.row).filter({ hasText: text });
  return mail ? row.getByRole("button", { name: text }) : row;
}

/**
 * Collects what the page asks to archive, star or trash, and answers it
 * itself, so that the mail stays as seeded.
 */
async function catchChanges(page: Page): Promise<string[]> {
  const changes: string[] = [];
  await page.route(/\/api\/(mail-state|messages\/)/, async (route) => {
    const body = route.request().postData() ?? "";
    if (!/"(archived|starred|trashed)"/.test(body)) return route.fallback();
    changes.push(body);
    await route.fulfill({ json: { data: [], undo: [], success: true } });
  });
  return changes;
}

async function setPreferences(
  api: APIRequestContext,
  layoutSettings: Record<string, Record<string, unknown>>,
) {
  const res = await api.patch("/api/user/preferences", {
    data: { layoutSettings },
  });
  expect(res.ok()).toBe(true);
}

/** Opens a list; the account's settings are here when it returns. */
async function openList(page: Page, list: List) {
  const settings = page.waitForResponse(PREFERENCES);
  await page.goto(list.url);
  await settings;
  await expect(rowOf(page, list)).toBeVisible();
}

test.describe("keyboard", () => {
  test.beforeAll(() => truncateAndReseed());
  test.afterEach(({ api }) => setPreferences(api, { common: {}, gmail: {} }));

  test("a key acts on the row that has the focus, else on the open conversation", async ({
    page,
    api,
  }) => {
    await setPreferences(api, { gmail: { readingPane: "right" } });
    const changes = await catchChanges(page);
    for (const list of LISTS) {
      await openList(page, list);
      const star = list.name === "outlook" ? "Insert" : "s";
      changes.length = 0;

      await rowOf(page, list, "other").click();
      await rowOf(page, list).focus();
      await page.keyboard.press(star);
      await expect.poll(() => changes.length, list.name).toBe(1);
      expect(changes[0], list.name).toContain(list.id);
      expect(changes[0], list.name).not.toMatch(/p_alice|e_mailbox_2/);

      await page.locator("#pt-main").focus();
      await page.keyboard.press(star);
      await expect.poll(() => changes.length, list.name).toBe(2);
      expect(changes[1], list.name).toMatch(/p_alice|e_mailbox_2/);
    }

    // Nothing open and the focus elsewhere: the row used last is no target.
    await openList(page, LISTS[0]);
    await page.keyboard.press("j");
    await expect(page.getByTestId("person-row").first()).toBeFocused();
    await page.locator("#pt-main").focus();
    await page.keyboard.press("s");
    await page.keyboard.press("x");
    await rowOf(page, LISTS[0]).focus();
    await page.keyboard.press("s");
    await expect.poll(() => changes.length).toBe(3);
    expect(changes[2]).toContain("p_bob");
    await expect(page.getByText("1 selected")).toHaveCount(0);
  });

  test("no mail key acts behind a window, and a window's buttons keep theirs", async ({
    page,
  }) => {
    const changes = await catchChanges(page);
    const list = LISTS[3];
    await openList(page, list);
    await rowOf(page, list).click();
    await expect(page.getByTestId("mail-reading-pane")).toBeVisible();
    const windows = page.getByRole("dialog");

    // The list of shortcuts: one window, not the shell's and the page's.
    await page.keyboard.press("?");
    await expect(windows).toHaveCount(1);
    await windows.getByRole("button", { name: "Close", exact: true }).focus();
    await page.keyboard.press("s");
    await page.keyboard.press("#");
    await page.keyboard.press("Escape");
    await expect(windows).toHaveCount(0);

    // The new message stays open beside the list.
    await page
      .getByRole("button", { name: "New message", exact: true })
      .first()
      .click();
    await expect(windows).toHaveCount(1);
    await windows.getByRole("button", { name: "Close", exact: true }).focus();
    await page.keyboard.press("s");
    await rowOf(page, list).focus();
    await page.keyboard.press("s");
    await windows.getByRole("button", { name: "Close", exact: true }).click();
    await expect(windows).toHaveCount(0);

    // The command palette: Enter runs the result that has the focus, and the
    // arrows move the focus from there.
    await page.keyboard.press("ControlOrMeta+k");
    await expect(windows).toHaveCount(1);
    const newTemplate = windows.getByRole("button", { name: "New template" });
    await newTemplate.focus();
    await page.keyboard.press("ArrowDown");
    await expect(newTemplate).not.toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(newTemplate).toBeFocused();
    await page.keyboard.press("s");
    expect(changes).toEqual([]);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/templates\/new$/);
  });

  test("single letters stay off until the account's setting is known", async ({
    page,
    api,
  }) => {
    const changes = await catchChanges(page);
    // The first read fails. The second one is slow.
    let answer: () => void = () => {};
    const slow = new Promise<void>((resolve) => (answer = resolve));
    await page.route(PREFERENCES, (route) => route.fulfill({ status: 500 }));
    for (const list of LISTS) {
      await openList(page, list);
      await rowOf(page, list).focus();
      await page.keyboard.press("e");
      await page.keyboard.press("?");
      await expect(page.getByRole("dialog"), list.name).toHaveCount(0);
    }
    expect(changes).toEqual([]);

    await page.goto("/settings?ui=default#keyboard");
    const section = page.locator("#keyboard");
    const setting = section.getByRole("switch", {
      name: "Use single-letter shortcuts",
    });
    await expect(section.getByRole("alert")).toBeVisible();
    await expect(setting).toBeDisabled();

    await page.unroute(PREFERENCES);
    await page.route(PREFERENCES, async (route) => {
      if (route.request().method() === "GET") await slow;
      await route.fallback();
    });
    await section.getByRole("button", { name: "Try again" }).click();
    await expect(setting).toBeDisabled();
    answer();
    await expect(setting).toBeEnabled();
    await expect(setting).toBeChecked();

    // A choice that is not saved says so, and can be sent again.
    await page.unroute(PREFERENCES);
    await page.route(PREFERENCES, (route) => route.fulfill({ status: 500 }));
    await setting.click();
    await expect(section.getByRole("alert")).toContainText("not saved");
    await expect(setting).not.toBeChecked();
    await page.unroute(PREFERENCES);
    await section.getByRole("button", { name: "Try again" }).click();
    await expect(section.getByRole("alert")).toHaveCount(0);
    const res = await api.get("/api/user/preferences");
    expect((await res.json()).layoutSettings.common).toMatchObject({
      singleLetterShortcuts: false,
    });
  });

  test("the setting turns single-letter shortcuts on and off", async ({
    page,
    api,
  }) => {
    test.slow(); // It loads ten pages.
    const changes = await catchChanges(page);
    for (const on of [true, false]) {
      await setPreferences(api, { common: { singleLetterShortcuts: on } });
      for (const list of LISTS) {
        // Outlook's own key for Trash is Delete, which is not a letter.
        for (const key of list.name === "outlook" ? ["e"] : ["e", "#"]) {
          const what = `${key} in ${list.name}, ${on ? "on" : "off"}`;
          await openList(page, list);
          changes.length = 0;
          const row = rowOf(page, list);
          await row.focus();
          await page.keyboard.press(key);
          if (on) {
            await expect.poll(() => changes.length, what).toBe(1);
            expect(changes[0], what).toContain(list.id);
            expect(changes[0], what).toContain(
              key === "e" ? '"archived":true' : '"trashed":true',
            );
          } else {
            // Enter comes after the letter, and still opens the row.
            await row.press("Enter");
            await expect(
              page.getByRole("heading", {
                name: /Bob Brown|Billing question|trial is ending|Mailbox fixture/,
              }),
              what,
            ).toBeVisible();
            expect(changes, what).toEqual([]);
            // Nor does the page offer keys that do nothing.
            await expect(page.locator("[aria-keyshortcuts]")).toHaveCount(0);
          }
        }
      }
    }
  });

  test("with the letters off, the default list selects and opens by keyboard", async ({
    page,
    api,
  }) => {
    await setPreferences(api, { common: { singleLetterShortcuts: false } });
    await openList(page, LISTS[0]);
    const select = page.getByRole("checkbox", { name: "Select Bob Brown" });
    await select.focus();
    await page.keyboard.press("Space");
    await expect(select).toBeChecked();
    await expect(page.getByTestId("live-region")).toHaveText("1 selected");
    await page.keyboard.press("Space");
    await expect(page.getByTestId("live-region")).toHaveText(
      "Selection cleared",
    );

    await page.getByRole("button", { name: "Table", exact: true }).click();
    await select.focus();
    await page.keyboard.press("Space");
    await expect(select).toBeChecked();
    await page.getByRole("button", { name: "Bob Brown", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Bob Brown" }),
    ).toBeVisible();
  });

  test("Gmail layout: Enter presses the button that has the focus", async ({
    page,
  }) => {
    await page.goto("/?ui=gmail");
    await expect(page.getByTestId("gmail-row").first()).toBeVisible();
    await page.getByTestId("gmail-compose").focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("dialog", { name: /New message/ }),
    ).toBeVisible();
    await expect(page).not.toHaveURL(/open=/);
  });

  test("Gmail layout: Tab, the arrows and Enter reach a mail, in the order drawn", async ({
    page,
    api,
  }) => {
    // Bob's mail is older than Alice's, and pinned.
    await setPreferences(api, { gmail: { inboxType: "unread" } });
    const pin = (pinned: boolean) =>
      api.patch("/api/mail-state", {
        data: { items: [{ type: "person", id: "p_bob" }], pinned },
      });
    await pin(true);
    try {
      await openList(page, LISTS[1]);
      const rows = page.getByTestId("gmail-row");
      const lastTab = page.getByRole("tab", { name: /Updates/ });

      await lastTab.focus();
      await page.keyboard.press("Tab");
      await expect(rows.nth(0)).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(rows.nth(1)).toBeFocused();

      // Back to the row used last, past the controls of the row above it. A
      // control of another row does not change which one that is.
      await rows.nth(0).getByTestId("gmail-row-star").focus();
      await lastTab.focus();
      await page.keyboard.press("Tab");
      await expect(rows.nth(1)).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(rows.nth(0)).toBeFocused();

      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/open=/);
      await expect(
        page.getByTestId("gmail-conversation-subject"),
      ).toBeFocused();
    } finally {
      await pin(false);
    }

    // On a phone each row has a button that opens it.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/?ui=gmail");
    const open = page.getByRole("button", { name: /^(Unread, )?Bob Brown, / });
    await open.focus();
    await page.keyboard.press("ArrowUp");
    await expect(open).not.toBeFocused();
    await expect(
      page
        .getByTestId("gmail-mrow")
        .getByRole("button")
        .and(page.locator(":focus")),
    ).toHaveCount(1);
    await open.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/open=/);
  });

  test("Outlook layout: a row's button and checkbox keep Space, and one selected row is announced", async ({
    page,
  }) => {
    const changes = await catchChanges(page);
    const list = LISTS[2];
    await openList(page, list);
    const said = page.getByTestId("live-region");
    // The first conversation is open by itself: that is not a selection.
    await expect(page).toHaveURL(/open=/);
    // By label: what is in an option has no role of its own.
    const box = page.getByLabel("Select Bob Brown");

    await rowOf(page, list).focus();
    await box.focus();
    await page.keyboard.press("Space");
    await expect(said).toHaveText("2 selected");
    await page.keyboard.press("Space");
    await expect(said).toHaveText("1 selected");

    // Its buttons show while it has the focus, and stay while one of them has.
    await rowOf(page, list).focus();
    const remove = rowOf(page, list).getByLabel("Delete", { exact: true });
    await remove.focus();
    await expect(remove).toBeFocused();
    await page.keyboard.press("Space");
    await expect.poll(() => changes.length).toBe(1);
    expect(changes[0]).toContain('"trashed":true');
    expect(changes[0]).toContain("p_bob");
  });
});
