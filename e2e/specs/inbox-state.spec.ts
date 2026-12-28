// e2e/specs/inbox-state.spec.ts
// Covers: one archive, everywhere. Archiving a row in the inbox list writes
// the per-message state that /mail reads too (docs/mailbox-state.md § Rows in
// the inbox list): the row leaves Inbox and shows in Archive, the message
// shows in /mail's Archive folder, and Undo puts it back in both Inboxes.
//
// Seed gives us p_mailbox, whose two messages to support@e2e.test include
// "Mailbox fixture message".
import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/test";
import { seedManyPeople, truncateAndReseed } from "../support/reset-db";
import { TEST_IDS } from "../support/selectors";

const SUBJECT = "Mailbox fixture message";

function row(page: Page) {
  return page.locator(
    `[data-testid="${TEST_IDS.personRow}"][data-person-id="p_mailbox"]`,
  );
}

function mailRow(page: Page) {
  return page
    .getByTestId(TEST_IDS.mailMessageRow)
    .filter({ hasText: SUBJECT })
    .first();
}

test.describe.serial("inbox row state", () => {
  test.beforeAll(() => truncateAndReseed());

  test("archive in the inbox list shows in /mail, and Undo restores both", async ({
    page,
    context,
  }) => {
    await page.goto("/");
    await expect(row(page)).toBeVisible();
    await row(page).hover();
    // The hover bar sits next to the row, not inside it.
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await expect(row(page)).not.toBeVisible();
    await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();

    // A second tab checks the other views while this one keeps its Undo.
    const other = await context.newPage();
    await other.goto("/?folder=archive");
    await expect(row(other)).toBeVisible();
    await other.goto("/mail/support%40e2e.test/archive");
    await expect(mailRow(other)).toBeVisible();

    // "z" undoes the most recent change, toast or not.
    await page.bringToFront();
    await page.keyboard.press("z");
    await expect(row(page)).toBeVisible();

    await other.goto("/mail/support%40e2e.test/inbox");
    await expect(mailRow(other)).toBeVisible();
    await other.goto("/mail/support%40e2e.test/archive");
    await expect(
      other.getByTestId(TEST_IDS.mailMessageRow).filter({ hasText: SUBJECT }),
    ).toHaveCount(0);
    await other.close();
  });

  test("unchecking a row ends Select all: the others only go to Trash", async ({
    page,
  }) => {
    truncateAndReseed();
    seedManyPeople(45);
    try {
      await page.goto("/");
      await page.getByRole("button", { name: "Table", exact: true }).click();
      await page
        .getByRole("checkbox", { name: "Select all on page" })
        .check({ force: true });
      // The phone's bar is in the page too.
      const bar = page.getByTestId("selection-bar").filter({ visible: true });
      await expect(bar).toContainText("40");
      await bar.getByTestId("select-all-matching").click();
      await expect(bar).toContainText("selected (all)");

      // Every row they take is checked, on the next page too.
      await page.getByRole("button", { name: "Next page" }).click();
      await expect(
        page.getByRole("checkbox", { name: "Select Row 041" }),
      ).toBeChecked();
      await expect(bar).toContainText("selected (all)");
      await page.getByRole("button", { name: "Previous page" }).click();
      await expect(
        page.getByRole("checkbox", { name: "Select Row 002" }),
      ).toBeChecked();

      await page
        .getByRole("checkbox", { name: "Select Row 002" })
        .uncheck({ force: true });
      await expect(bar).not.toContainText("selected (all)");
      await expect(bar).toContainText("39");

      await bar.getByTestId("selection-trash").click();
      await expect(
        page.getByText("39 conversations moved to Trash"),
      ).toBeVisible();
      await expect
        .poll(async () => {
          const res = await page.request.get(
            "/api/people/grouped?folder=trash&limit=100",
          );
          const { data } = (await res.json()) as { data: { id: string }[] };
          return [data.length, data.some((row) => row.id === "p_row_002")];
        })
        .toEqual([39, false]);
    } finally {
      truncateAndReseed();
    }
  });
});
