// e2e/specs/mail-layouts.spec.ts
// Covers: the per-user mail layout preference (Settings → Appearance), the
// Gmail-style and Outlook-style layouts rendering the seeded inbox, and the
// per-user star / archive state behind their folders.
//
// Seed gives us Alice (p_alice) and Bob (p_bob) in the inbox.
import { test, expect } from "../fixtures/test";
import { seedManyPeople, truncateAndReseed } from "../support/reset-db";

test.describe.serial("mail layouts", () => {
  test.beforeAll(() => truncateAndReseed());

  test("picking a layout in Settings saves it to the account", async ({
    page,
  }) => {
    await page.goto("/settings#appearance");
    await page.getByRole("radio", { name: /Gmail-style/i }).click();

    await expect
      .poll(async () => {
        const res = await page.request.get("/api/user/preferences");
        return (await res.json()).uiTheme;
      })
      .toBe("gmail");
    await expect(page.locator("html")).toHaveAttribute("data-ui", "gmail");

    // Back to the default so later specs see the layout they expect.
    await page.getByRole("radio", { name: /^Default/i }).click();
    await expect
      .poll(async () => {
        const res = await page.request.get("/api/user/preferences");
        return (await res.json()).uiTheme;
      })
      .toBe("default");
  });

  test("Gmail layout: star a row, find it under Starred, archive it", async ({
    page,
  }) => {
    await page.goto("/?ui=gmail");
    const alice = page.getByTestId("gmail-row").filter({
      hasText: "Alice Anderson",
    });
    await expect(alice).toBeVisible();

    await alice.getByTestId("gmail-row-star").click();
    await page.goto("/?folder=starred");
    await expect(
      page.getByTestId("gmail-row").filter({ hasText: "Alice Anderson" }),
    ).toBeVisible();
    await expect(
      page.getByTestId("gmail-row").filter({ hasText: "Bob Brown" }),
    ).toHaveCount(0);

    await page.goto("/");
    const row = page.getByTestId("gmail-row").filter({
      hasText: "Alice Anderson",
    });
    await row.hover();
    await row.getByTestId("gmail-row-archive").click();
    await expect(row).toHaveCount(0);

    await page.goto("/?folder=archive");
    await expect(
      page.getByTestId("gmail-row").filter({ hasText: "Alice Anderson" }),
    ).toBeVisible();
  });

  test("Outlook layout renders the ribbon, folders and message list", async ({
    page,
  }) => {
    await page.goto("/?ui=outlook");
    await expect(page.getByRole("toolbar", { name: "Ribbon" })).toBeVisible();
    await expect(page.getByTestId("ol-new-mail")).toBeVisible();
    await expect(
      page.getByTestId("ol-row").filter({ hasText: "Bob Brown" }),
    ).toBeVisible();
  });

  for (const [layout, menu] of [
    ["gmail", /^Account: /],
    ["outlook", "Account manager"],
  ] as const) {
    test(`a failed sign-out keeps the ${layout} layout open and says so`, async ({
      page,
    }) => {
      await page.route("**/api/auth/sign-out", (route) =>
        route.fulfill({ status: 500, json: {} }),
      );
      await page.goto(`/?ui=${layout}`);
      await page.getByRole("button", { name: menu }).click();
      await page.getByRole("menuitem", { name: "Sign out" }).click();
      await expect(
        page.getByText("Signing out failed. Try again."),
      ).toBeVisible();
      await expect(page).toHaveURL(/\/\?ui=/);
    });
  }

  test("Outlook layout leaves out the person archived in the Gmail layout", async ({
    page,
  }) => {
    await page.goto("/?ui=outlook");
    await expect(
      page.getByTestId("ol-row").filter({ hasText: "Alice Anderson" }),
    ).toHaveCount(0);

    // Leave Alice as the seed had her: later specs share this database.
    const res = await page.request.patch("/api/mail-state", {
      data: {
        items: [{ type: "person", id: "p_alice" }],
        starred: false,
        archived: false,
      },
    });
    expect(res.ok()).toBe(true);
  });

  test("Outlook layout: after an archive the list still loads every row, then stops asking", async ({
    page,
  }) => {
    truncateAndReseed();
    seedManyPeople(117);
    try {
      const asked: string[] = [];
      page.on("request", (r) => {
        if (r.url().includes("/api/people/grouped?")) asked.push(r.url());
      });
      await page.goto("/?ui=outlook");
      const rows = page.getByTestId("ol-row");
      await expect(rows).toHaveCount(50);

      await rows.filter({ hasText: "Row 003" }).hover();
      await rows
        .filter({ hasText: "Row 003" })
        .getByRole("button", { name: "Archive", exact: true })
        .click();
      await expect(rows.filter({ hasText: "Row 003" })).toHaveCount(0);

      // 117 and the seed's 3, less the archived one. Row 051 had moved up into
      // the first page.
      await expect(async () => {
        await rows.last().scrollIntoViewIfNeeded();
        await page.mouse.wheel(0, 2000);
        expect(await rows.count()).toBeGreaterThanOrEqual(118);
      }).toPass({ timeout: 15_000 });
      await expect(rows.filter({ hasText: "Row 051" })).toHaveCount(1);
      await expect(rows).toHaveCount(119);

      const before = asked.length;
      await page.waitForTimeout(1_500);
      expect(asked.length).toBe(before);
    } finally {
      truncateAndReseed();
    }
  });

  test("Outlook layout: a row stays out while its archive is being saved, and a page that fails is not asked for without pause", async ({
    page,
  }) => {
    truncateAndReseed();
    // With the seed's 3: one more than a page.
    seedManyPeople(48);
    let save = () => {};
    const saved = new Promise<void>((resolve) => (save = resolve));
    let failing = true;
    let failed = 0;
    await page.route("**/api/mail-state", async (route) => {
      await saved;
      await route.continue();
    });
    await page.route(/\/api\/people\/grouped\?.*page=2/, async (route) => {
      if (!failing) return route.continue();
      failed++;
      await route.fulfill({ status: 500, json: { error: "down" } });
    });
    try {
      await page.goto("/?ui=outlook");
      const rows = page.getByTestId("ol-row");
      await expect(rows).toHaveCount(50);
      const row = rows.filter({ hasText: "Row 003" });
      await row.hover();
      await row.getByRole("button", { name: "Archive", exact: true }).click();
      await expect(row).toHaveCount(0);

      await rows.last().scrollIntoViewIfNeeded();
      await page.mouse.wheel(0, 2000);
      await expect.poll(() => failed).toBeGreaterThan(0);
      await page.waitForTimeout(1_500);
      expect(failed).toBeLessThanOrEqual(2);

      failing = false;
      const full = page.waitForResponse(
        (r) => /grouped\?.*page=2/.test(r.url()) && r.ok(),
        { timeout: 15_000 },
      );
      await full;
      await page.waitForTimeout(1_000);
      await expect(row).toHaveCount(0);
      await expect(rows).toHaveCount(50);

      save();
      await page.waitForTimeout(1_000);
      await expect(row).toHaveCount(0);
      await expect(rows).toHaveCount(50);
    } finally {
      save();
      truncateAndReseed();
    }
  });

  test("Outlook layout: Archive shows a conversation whose archive has no answer yet", async ({
    page,
  }) => {
    truncateAndReseed();
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let stored = false;
    await page.route("**/api/mail-state", async (route) => {
      const response = await route.fetch();
      stored = true;
      await answered;
      await route.fulfill({ response });
    });
    try {
      await page.goto("/?ui=outlook");
      const row = page.getByTestId("ol-row").filter({ hasText: "Alice" });
      await row.hover();
      await row.getByRole("button", { name: "Archive", exact: true }).click();
      await expect(row).toHaveCount(0);
      await expect.poll(() => stored).toBe(true);
      await page.locator(".ol-folder", { hasText: "Archive" }).first().click();
      await expect(row).toHaveCount(1);
      answer();
      await page.waitForTimeout(500);
      await expect(row).toHaveCount(1);
    } finally {
      answer();
      truncateAndReseed();
    }
  });
});

test.describe("mail layouts on a touch tablet", () => {
  test.use({ viewport: { width: 1180, height: 820 }, hasTouch: true });
  test.beforeAll(() => truncateAndReseed());

  test("a tap opens the row, and the next one works on its buttons at once", async ({
    page,
    api,
  }) => {
    const setPane = (gmail: Record<string, unknown>) =>
      api.patch("/api/user/preferences", {
        data: { layoutSettings: { gmail } },
      });
    expect((await setPane({ readingPane: "right" })).ok()).toBe(true);
    const changes: string[] = [];
    await page.route("**/api/mail-state", async (route) => {
      const body = route.request().postData() ?? "";
      if (!/"(archived|trashed)"/.test(body)) return route.fallback();
      changes.push(body);
      await route.fulfill({ json: { data: [], undo: [], success: true } });
    });
    const settings = page.waitForResponse("**/api/user/preferences");
    await page.goto("/?ui=gmail");
    await settings;

    // The date: the row's buttons come up in its place, under the finger, and
    // the tap still opens the row.
    const row = page.getByTestId("gmail-row").filter({ hasText: "Bob Brown" });
    const archive = row.getByTestId("gmail-row-archive");
    await expect(row).toBeVisible();
    const at = (await row.boundingBox())!;
    await page.touchscreen.tap(at.x + at.width - 70, at.y + at.height / 2);
    await expect(page.getByTestId("gmail-conversation-subject")).toBeVisible();
    expect(changes).toEqual([]);

    // The buttons stay up after a tap on a tablet. On a computer that also has
    // a mouse they go again, so keep them up here, in the place of the date.
    await page.addStyleTag({
      content: `.gm-row .gm-row-actions { display: flex !important; }
        .gm-row .gm-row-date { display: none !important; }`,
    });
    await expect(archive).toBeVisible();
    const button = (await archive.boundingBox())!;
    await page.touchscreen.tap(
      button.x + button.width / 2,
      button.y + button.height / 2,
    );
    await expect.poll(() => changes.length).toBe(1);
    expect(changes[0]).toMatch(/p_bob.*"archived":true/);
    expect((await setPane({})).ok()).toBe(true);
  });
});
