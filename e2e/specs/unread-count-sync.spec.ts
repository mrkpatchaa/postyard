// e2e/specs/unread-count-sync.spec.ts
// Covers: sidebar PersonList unread badge updates immediately when an email
// is marked read in PersonDetail, without requiring a page reload.
//
// Seed (seeds/e2e.sql) gives Alice 4 received emails, all is_read=0:
//   - 2 thread-mode (marketing@e2e.test)
//   - 2 chat-mode   (support@e2e.test)
// The list endpoint computes unreadCount from `SUM(is_read = 0)`, so Alice's
// badge starts at 4. Clicking a chat bubble marks that email read and should
// drop the badge to 3 via the onEmailRead callback wired through InboxPage.
import { test, expect } from "../fixtures/test";
import { execLocalSql, truncateAndReseed } from "../support/reset-db";
import { TEST_IDS } from "../support/selectors";

test.describe.serial("sidebar unread count stays in sync", () => {
  test.beforeAll(() => truncateAndReseed());

  test("marking an email read decrements the sidebar unread badge", async ({
    page,
  }) => {
    await page.goto("/");

    const aliceRow = page.locator(
      `[data-testid="${TEST_IDS.personRow}"][data-person-id="p_alice"]`,
    );
    await expect(aliceRow).toBeVisible();

    // The badge sits beside the row's button, in the same wrapper.
    const aliceBadge = aliceRow
      .locator("..")
      .getByTestId(TEST_IDS.personUnreadBadge);
    await expect(aliceBadge).toHaveText("4");

    // Select Alice — opens PersonDetail with tabbed inbox sections.
    await aliceRow.click();

    // Switch to the support@ tab (chat mode) so chat bubbles are rendered.
    await page
      .locator(`[data-testid="inbox-tab"]`, { hasText: "support" })
      .click();

    // Click the first chat bubble (support@e2e.test, chat-mode) to mark it read.
    const firstBubble = page.getByTestId(TEST_IDS.chatBubble).first();
    await expect(firstBubble).toBeVisible();
    await firstBubble.click();

    // Badge should drop to 3 immediately — no reload required.
    await expect(aliceBadge).toHaveText("3");

    // Also verify the backend persisted the change: a full reload should
    // keep the badge at 3 (not spring back to 4).
    await page.reload();
    const aliceRowReloaded = page.locator(
      `[data-testid="${TEST_IDS.personRow}"][data-person-id="p_alice"]`,
    );
    await expect(
      aliceRowReloaded.locator("..").getByTestId(TEST_IDS.personUnreadBadge),
    ).toHaveText("3");
  });

  test("opening a long conversation marks only the messages it shows", async ({
    page,
  }) => {
    // 101 messages, one more than the first page; only the oldest is unread.
    execLocalSql(`INSERT INTO people
      (id, email, name, last_email_at, unread_count, total_count, created_at, updated_at)
      VALUES ('p_long', 'long@customers.test', 'Long Thread', 1750000101, 1, 101, 1, 1)`);
    execLocalSql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 101)
      INSERT INTO emails
        (id, person_id, recipient, subject, body_html, body_text, message_id, is_read, received_at, created_at)
      SELECT 'e_long_' || i, 'p_long', 'support@e2e.test', 'Long thread', NULL,
        'Message number ' || i, 'mid_long_' || i, i > 1, 1750000000 + i, 1750000000 + i
      FROM n`);
    const unreadCount = async () => {
      const res = await page.request.get(
        "/api/people/grouped?from=long@customers.test",
      );
      return (await res.json()).data[0].unreadCount;
    };
    expect(await unreadCount()).toBe(1);

    await page.goto("/?ui=outlook");
    const row = page.getByTestId("ol-row").filter({ hasText: "Long Thread" });
    await expect(row).toHaveClass(/ol-row-unread/);
    const markedRead = () =>
      page.waitForResponse((r) => r.url().endsWith("/api/people/mark-read"));

    const opened = markedRead();
    await row.click();
    await opened;
    expect(await unreadCount()).toBe(1);
    await expect(row).toHaveClass(/ol-row-unread/);

    const oldest = page.getByText("Message number 1", { exact: true });
    await expect(oldest).toHaveCount(0);
    await page.getByRole("button", { name: "Show older messages" }).click();
    await expect(oldest).toBeVisible();
    await expect(row).not.toHaveClass(/ol-row-unread/);
    expect(await unreadCount()).toBe(0);
    // That was the last page.
    await expect(
      page.getByRole("button", { name: "Show older messages" }),
    ).toHaveCount(0);
  });

  // Addresses get this long, and D1 refuses a LIKE pattern of more than 50 bytes.
  test("a row with a long address loses its unread mark when it is opened", async ({
    page,
  }) => {
    const address = "marie-christine.kpatcha-lawson@accounting.customers.test";
    execLocalSql(`INSERT INTO people
      (id, email, name, last_email_at, unread_count, total_count, created_at, updated_at)
      VALUES ('p_address', '${address}', 'Long Address', 1750000200, 1, 1, 1, 1)`);
    execLocalSql(`INSERT INTO emails
      (id, person_id, recipient, subject, body_html, body_text, message_id, is_read, received_at, created_at)
      VALUES ('e_address', 'p_address', 'support@e2e.test', 'Your order', NULL,
        'Your order has shipped', 'mid_address', 0, 1750000200, 1750000200)`);

    await page.goto("/?ui=outlook");
    const row = page.getByTestId("ol-row").filter({ hasText: "Long Address" });
    await expect(row).toHaveClass(/ol-row-unread/);
    const marked = page.waitForResponse((r) =>
      r.url().endsWith("/api/people/mark-read"),
    );
    await row.click();
    await marked;
    await expect(row).not.toHaveClass(/ol-row-unread/);
  });
});
