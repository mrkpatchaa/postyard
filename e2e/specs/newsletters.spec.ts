// e2e/specs/newsletters.spec.ts
// Covers: list create → add member → campaign create → send, through the UI.
import { test, expect } from "../fixtures/test";
import { execLocalSql, truncateAndReseed } from "../support/reset-db";
import { TEST_IDS } from "../support/selectors";
import { createTemplate } from "../support/seed";
import { BASE_URL } from "../support/login";
import { request } from "@playwright/test";

test.describe.serial("newsletters", () => {
  test.beforeAll(async () => {
    truncateAndReseed();

    const api = await request.newContext({
      baseURL: BASE_URL,
      storageState: "e2e/.auth/admin.json",
    });
    await createTemplate(api, {
      slug: "digest",
      name: "Digest",
      subject: "This week",
      bodyHtml:
        '<p>Hello {{subscriber_name}}</p><p><a href="https://example.com/read">Read</a></p><p><a href="{{unsubscribe_url}}">Unsubscribe</a></p>',
      fromAddress: "marketing@e2e.test",
    });
    await api.dispose();
  });

  test("create a list", async ({ page }) => {
    await page.goto("/lists");

    await page.getByRole("button", { name: /new list/i }).click();
    await page.getByPlaceholder("Weekly digest").fill("E2E List");
    await page
      .getByPlaceholder("news@yourdomain.com")
      .fill("marketing@e2e.test");
    await page.getByRole("button", { name: /create list/i }).click();

    await expect(
      page.getByTestId(TEST_IDS.listRow).filter({ hasText: "E2E List" }),
    ).toBeVisible();
  });

  test("add a member and see it in the table", async ({ page }) => {
    await page.goto("/lists");
    await page
      .getByTestId(TEST_IDS.listRow)
      .filter({ hasText: "E2E List" })
      .click();

    await page.getByRole("button", { name: /^add$/i }).first().click();
    await page
      .getByPlaceholder("subscriber@example.com")
      .fill("reader@e2e.test");
    await page.getByRole("button", { name: /^add$/i }).last().click();

    await expect(
      page
        .getByTestId(TEST_IDS.memberRow)
        .filter({ hasText: "reader@e2e.test" }),
    ).toBeVisible();
  });

  test("create a campaign as a draft", async ({ page }) => {
    await page.goto("/campaigns");

    await page.getByRole("button", { name: /new campaign/i }).click();
    await page.getByLabel("Campaign name").fill("E2E Campaign");
    await page.getByLabel("Campaign subject").fill("This week");
    await page.getByLabel("Campaign list").selectOption({ label: "E2E List" });
    // A template is now only a starting point — its content is copied into the
    // campaign, which owns and edits it from then on.
    await page
      .getByLabel("Campaign starting point")
      .selectOption({ label: "Digest" });
    await page.getByRole("button", { name: /create draft/i }).click();

    // Creating a campaign lands on the campaign itself, not back on the list:
    // creating one is the start of editing it.
    await expect(page).toHaveURL(/\/campaigns\/[^/]+$/);
    await expect(page.getByTestId(TEST_IDS.campaignStatus)).toHaveText("draft");
    // The seeded content is editable here, on the campaign.
    await expect(page.getByRole("heading", { name: "Content" })).toBeVisible();

    await page.goto("/campaigns");
    const row = page
      .getByTestId(TEST_IDS.campaignRow)
      .filter({ hasText: "E2E Campaign" });
    await expect(row).toBeVisible();
    await expect(row).toContainText("draft");
  });

  test("Preview keeps the subject typed on the screen", async ({ page }) => {
    await page.goto("/campaigns");
    await page
      .getByTestId(TEST_IDS.campaignRow)
      .filter({ hasText: "E2E Campaign" })
      .click();

    const subject = page.getByLabel("Subject line");
    await expect(subject).toHaveValue("This week");
    await subject.fill("Next week");
    const preview = page.getByRole("button", { name: "Preview" });
    await preview.click();

    await expect(page.getByTitle("Campaign preview")).toBeVisible();
    // Enabled again once the page has refreshed, which is after the preview
    // shows. Before that, the field cannot have lost its text yet.
    await expect(preview).toBeEnabled();
    await expect(subject).toHaveValue("Next week");
  });

  test("a click in the block editor is not an edit, a new last block is", async ({
    page,
    api,
  }) => {
    const { items } = await (await api.get("/api/lists")).json();
    const created = await api.post("/api/campaigns", {
      data: {
        name: "Block campaign",
        subject: "Blocks",
        listId: items[0].id,
        format: "block",
        bodyJson: {
          version: 1,
          blocks: [
            // Not an id the editor would give, as in a body from the API.
            { id: "title", type: "heading", data: { level: 1, html: "News" } },
          ],
        },
      },
    });
    await page.goto(`/campaigns/${(await created.json()).id}`);

    // The editor adds an empty line after a last heading or separator, on the
    // first click and again together with the insert below.
    const editor = page.locator(".ProseMirror");
    await editor.locator("h1").click();
    await expect(editor.locator("p")).toHaveCount(1);
    await expect(page.getByText("Unsaved changes")).toHaveCount(0);

    await page.getByRole("button", { name: "Separator" }).click();
    await expect(page.getByText("Unsaved changes")).toBeVisible();
  });

  test("sending moves the campaign out of draft", async ({ page }) => {
    await page.goto("/campaigns");
    await page
      .getByTestId(TEST_IDS.campaignRow)
      .filter({ hasText: "E2E Campaign" })
      .click();

    await expect(page.getByTestId(TEST_IDS.campaignStatus)).toHaveText("draft");

    // The send is guarded by a confirm() — it reaches every subscriber, so the
    // UI asks before starting something it cannot take back.
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByTestId(TEST_IDS.campaignSend).click();

    await expect(page.getByTestId(TEST_IDS.campaignStatus)).not.toHaveText(
      "draft",
      { timeout: 10_000 },
    );
  });

  test("a sent campaign can no longer be edited or deleted", async ({
    page,
  }) => {
    await page.goto("/campaigns");
    await page
      .getByTestId(TEST_IDS.campaignRow)
      .filter({ hasText: "E2E Campaign" })
      .click();

    // Content is frozen once a campaign leaves draft, so the destructive
    // action is gone from the UI entirely rather than failing on click.
    await expect(page.getByRole("button", { name: /^delete$/i })).toHaveCount(
      0,
    );
  });

  test("the oldest of 51 lists is reached with Load more", async ({ page }) => {
    // With "E2E List" that makes 51: 49 newer ones and one older.
    execLocalSql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50)
       INSERT OR REPLACE INTO lists (id, name, from_address, created_at, updated_at)
       SELECT 'paging-' || i,
              CASE i WHEN 50 THEN 'Oldest list' ELSE 'Newer list ' || i END,
              'marketing@e2e.test',
              CASE i WHEN 50 THEN 1 ELSE unixepoch() + 60 END,
              unixepoch()
       FROM n`,
    );
    const rows = page.getByTestId(TEST_IDS.listRow);
    const oldest = rows.filter({ hasText: "Oldest list" });
    const loadMore = page.getByRole("button", { name: "Load more" });

    await page.goto("/lists");
    await expect(rows).toHaveCount(50);
    await expect(oldest).toHaveCount(0);

    await loadMore.click();
    await expect(oldest).toBeVisible();
    await expect(rows).toHaveCount(51);
    await expect(loadMore).toHaveCount(0);
  });
});
