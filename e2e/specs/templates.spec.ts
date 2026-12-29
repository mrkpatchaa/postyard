// e2e/specs/templates.spec.ts
// Covers: template CRUD + iframe preview rendering + the reply composer's
// template preview.
//
// Preview mechanics: TemplateEditorPage uses a Code/Split/Preview view
// toggle that defaults to split-pane. Left pane = HTML Source
// (CodeMirror). Right pane = an <iframe srcDoc={...}> rendered through the
// same client-side analyzer/renderer as the variable chips (see
// src/lib/template-syntax.ts). There are no variable-value input fields in
// the UI — instead each detected variable is substituted with a sample
// placeholder shaped like `<name>`, HTML-escaped like a real send, so a
// `{{name}}` tag in the source renders as the literal text "<name>" in the
// preview rather than the raw token. Variable names are shown as read-only
// chips, grouped by Required/Optional/Sections, above the editor.
//
// The update API uses PUT /api/email-templates/:slug (not PATCH).

import { test, expect } from "../fixtures/test";
import { truncateAndReseed } from "../support/reset-db";
import { BASE_URL, MEMBER, loginViaApi } from "../support/login";
import { TEST_IDS } from "../support/selectors";
import { createTemplate } from "../support/seed";

test.describe.serial("templates CRUD", () => {
  test.beforeAll(() => {
    truncateAndReseed();
  });

  // ── 1. Create template with vars — preview iframe shows the HTML ──────────

  test("create template with vars and preview iframe shows body", async ({
    page,
    uniqueName,
  }) => {
    const suffix = uniqueName("tpl");
    // Slug must match /^[a-z0-9-]+$/  — strip leading alphabetic part from uniqueName
    const slug = suffix.replace(/[^a-z0-9-]/g, "").slice(0, 40);
    const tplName = `Template ${suffix}`;
    const subject = "Hello {{name}}, enjoy {{product}}!";
    const body = "<p>Hello {{name}}, enjoy your {{product}}!</p>";

    await page.goto("/templates");
    await expect(
      page.getByRole("heading", { name: "Email Templates" }),
    ).toBeVisible();

    // Navigate to the new-template editor
    await page.getByRole("button", { name: /new template/i }).click();
    await expect(page).toHaveURL(/\/templates\/new/);

    // Fill metadata. Editor placeholders changed in the design refresh:
    //   Name placeholder: "Welcome email" (was "Untitled Template")
    //   Slug + subject placeholders unchanged.
    await page.getByPlaceholder("Welcome email").fill(tplName);
    await page.getByPlaceholder("welcome-email").fill(slug);
    await page.getByPlaceholder("Welcome, {{name}}!").fill(subject);

    // Type body HTML into CodeMirror
    const cm = page.locator(".cm-content");
    await cm.click();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("Delete");
    await page.keyboard.type(body);

    // Variable chips render in the body card's variables row. Each chip
    // is a <code> with the {{var}} text — match by content, not class.
    await expect(
      page.locator("code").filter({ hasText: "{{name}}" }),
    ).toBeVisible();
    await expect(
      page.locator("code").filter({ hasText: "{{product}}" }),
    ).toBeVisible();

    // Preview iframe renders the template with sample values substituted —
    // "{{name}}" becomes the literal text "<name>" (HTML-escaped, so it
    // shows as text rather than being parsed as a tag), not the raw token.
    const previewFrame = page.frameLocator('iframe[title="Email preview"]');
    await expect(previewFrame.locator("body")).toContainText("<name>");
    await expect(previewFrame.locator("body")).toContainText("<product>");

    // Save and expect redirect back to /templates. The header action
    // button reads "Create template" in new mode, "Save changes" in edit.
    await page.getByRole("button", { name: "Create template" }).click();
    await expect(page).toHaveURL(/\/templates$/);

    // Template row appears in the list
    const row = page.locator(
      `[data-testid="${TEST_IDS.templateRow}"][data-template-name="${tplName}"]`,
    );
    await expect(row).toBeVisible();
  });

  // ── 2. Edit HTML — persists after reload ──────────────────────────────────

  test("edit HTML persists after reload", async ({ page, api, uniqueName }) => {
    const suffix = uniqueName("edit");
    const slug = `edit-${suffix.replace(/[^a-z0-9]/g, "").slice(0, 20)}`;
    const tplName = `Edit Tpl ${suffix}`;

    // Create template via API for speed
    const createRes = await api.post(`${BASE_URL}/api/email-templates`, {
      data: {
        slug,
        name: tplName,
        subject: "Original subject",
        bodyHtml: "<p>Original body</p>",
      },
    });
    expect(createRes.ok()).toBeTruthy();

    // Open the editor
    await page.goto(`/templates/${slug}/edit`);
    await expect(page.getByPlaceholder("Welcome email")).toHaveValue(tplName);

    // Replace the HTML body
    const newBody = "<p>Updated body content</p>";
    const cm = page.locator(".cm-content");
    await cm.click();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("Delete");
    await page.keyboard.type(newBody);

    // Save (button reads "Save changes" in edit mode)
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page).toHaveURL(/\/templates$/);

    // Re-open the editor and verify content persisted
    await page.goto(`/templates/${slug}/edit`);
    const cm2 = page.locator(".cm-content");
    await expect(cm2).toContainText("Updated body content");
  });

  test("takes no typing while a save runs, and takes it again if it fails", async ({
    page,
    api,
    uniqueName,
  }) => {
    const slug = uniqueName("busy")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-");
    await createTemplate(api, {
      slug,
      name: "Busy",
      subject: "Hello",
      bodyHtml: "<p>Hello</p>",
    });
    let fail = () => {};
    const failed = new Promise<void>((resolve) => (fail = resolve));
    await page.route(`**/api/email-templates/${slug}`, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      await failed;
      await route.fulfill({ status: 500, json: { error: "Not saved" } });
    });

    await page.goto(`/templates/${slug}/edit`);
    const name = page.getByPlaceholder("Welcome email");
    await expect(name).toHaveValue("Busy");
    await name.click();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("button", { name: "Saving…" })).toBeVisible();
    await name.focus();
    await page.keyboard.type("lost");
    await expect(name).toHaveValue("Busy");

    fail();
    await expect(
      page.getByRole("button", { name: "Save changes" }),
    ).toBeVisible();
    await name.focus();
    await name.press("End");
    await page.keyboard.type(" again");
    await expect(name).toHaveValue("Busy again");
  });

  // ── 3. Delete template — removed from list ───────────────────────────────

  test("delete template removed from list", async ({
    page,
    api,
    uniqueName,
  }) => {
    const suffix = uniqueName("del");
    const slug = `del-${suffix.replace(/[^a-z0-9]/g, "").slice(0, 20)}`;
    const tplName = `Delete Tpl ${suffix}`;

    // Create via API
    const createRes = await api.post(`${BASE_URL}/api/email-templates`, {
      data: {
        slug,
        name: tplName,
        subject: "To be deleted",
        bodyHtml: "<p>Bye</p>",
      },
    });
    expect(createRes.ok()).toBeTruthy();

    await page.goto("/templates");

    // Confirm row is visible
    const templateRow = page.locator(
      `[data-testid="${TEST_IDS.templateRow}"][data-template-name="${tplName}"]`,
    );
    await expect(templateRow).toBeVisible();

    // Accept the confirm dialog and click Delete
    page.once("dialog", (dialog) => dialog.accept());
    // Find the delete button within the row for this template
    // The row renders the name in a <p> and has Edit/Delete buttons alongside
    await templateRow.getByRole("button", { name: "Delete" }).click();

    // Row should disappear
    await expect(templateRow).not.toBeVisible();

    // Confirm via API: template should be gone (404)
    const checkRes = await api.get(`${BASE_URL}/api/email-templates/${slug}`);
    expect(checkRes.status()).toBe(404);
  });

  // ── 4. Reply composer preview — a template's HTML must not run ───────────

  test("reply composer preview keeps a template's HTML away from the composer", async ({
    page,
    api,
    uniqueName,
  }) => {
    const suffix = uniqueName("preview");
    const slug = `preview-${suffix.replace(/[^a-z0-9]/g, "").slice(0, 20)}`;
    await createTemplate(api, {
      slug,
      name: `Preview Tpl ${suffix}`,
      subject: "Preview subject",
      bodyHtml:
        '<p>Preview marker</p><img src="data:image/png;base64,AA" onerror="window.__templateRan = true">' +
        `<style>[data-testid="${TEST_IDS.replySendButton}"] { display: none !important }</style>` +
        '<form action="https://example.com" style="position:fixed;inset:0;z-index:99999"><button>Send reply</button></form>',
    });

    await page.goto("/");
    await page.getByText("Alice Anderson").click();
    await page
      .locator(`[data-testid="inbox-tab"]`, { hasText: "marketing" })
      .click();
    const emailContainer = page.getByTestId(TEST_IDS.threadMessage).last();
    await emailContainer.hover();
    await emailContainer.getByRole("button", { name: "Reply" }).click();

    const composer = page.getByTestId(TEST_IDS.replyComposer);
    await composer
      .getByRole("button", { name: "Template", exact: true })
      .click();
    await composer
      .locator("select", { hasText: "Select a template…" })
      .selectOption(slug);

    const frame = composer.getByTestId(TEST_IDS.replyTemplatePreview);
    const send = composer.getByTestId(TEST_IDS.replySendButton);
    await expect(frame).toBeVisible();
    await expect(send).toBeVisible();
    await expect(frame).toHaveAttribute("sandbox", "");
    const preview = frame.contentFrame();
    await expect(preview.getByText("Preview marker")).toBeVisible();

    // The image is broken on purpose: once it has settled, an onerror
    // handler left in the page would have run.
    const image = preview.locator("img");
    await expect
      .poll(() =>
        image.evaluate((el: HTMLImageElement) => ({
          complete: el.complete,
          naturalWidth: el.naturalWidth,
        })),
      )
      .toEqual({ complete: true, naturalWidth: 0 });
    expect(
      await page.evaluate(
        () => (window as { __templateRan?: boolean }).__templateRan,
      ),
      "window.__templateRan",
    ).toBeUndefined();
    await expect(image).not.toHaveAttribute("onerror");

    // The template's form covers nothing outside the frame: a real click
    // reaches the composer's own button.
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/api/send/reply/")),
      send.click(),
    ]);
    expect(response.ok()).toBe(true);
    expect(response.request().postData()).toContain(`"templateSlug":"${slug}"`);
    await expect(composer).toBeHidden();
  });

  test("sending a template keeps the reply typed by hand", async ({
    page,
    api,
    uniqueName,
  }) => {
    const slug = `keep-${uniqueName("k").replace(/[^a-z0-9]/g, "")}`.slice(
      0,
      30,
    );
    await createTemplate(api, {
      slug,
      name: `Keep Tpl ${slug}`,
      subject: "Keep subject",
      bodyHtml: "<p>From the template</p>",
    });
    const composer = page.getByTestId(TEST_IDS.replyComposer);
    const openReply = async (older = false) => {
      await page.goto("/");
      await page.getByText("Bob Brown").click();
      await page
        .locator(`[data-testid="inbox-tab"]`, { hasText: "marketing" })
        .click();
      if (older)
        await page.getByRole("button", { name: /previous messages/ }).click();
      const message = page
        .getByTestId(TEST_IDS.threadMessage)
        .filter({ hasText: "Re: Your trial is ending" })
        .first();
      await message.hover();
      await message.getByRole("button", { name: "Reply" }).click();
    };

    await openReply();
    const saved = page.waitForResponse(
      (r) => r.url().includes("/api/drafts") && r.request().method() === "PUT",
    );
    await composer.locator(".ProseMirror").click();
    await page.keyboard.type("Half a reply by hand");
    await saved;
    await composer
      .getByRole("button", { name: "Template", exact: true })
      .click();
    await composer
      .locator("select", { hasText: "Select a template…" })
      .selectOption(slug);
    const [sent] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/api/send/reply/")),
      composer.getByTestId(TEST_IDS.replySendButton).click(),
    ]);
    expect(sent.ok()).toBe(true);
    expect(sent.request().postData()).not.toContain('"draft"');

    // openReply loads the page again. The template is now the newest message.
    await openReply(true);
    await expect(composer.locator(".ProseMirror")).toHaveText(
      "Half a reply by hand",
    );
  });

  // ── 5. A member creates a template for their inbox ───────────────────────

  test("member creates a template for their inbox", async ({
    api,
    browser,
    uniqueName,
  }) => {
    const slug = uniqueName("mbr").slice(0, 40);
    const tplName = `Member ${slug}`;

    const usersRes = await api.get("/api/admin/users");
    const users = (await usersRes.json()) as { id: string; email: string }[];
    const member = users.find((u) => u.email === MEMBER.email);
    const assignRes = await api.put(
      "/api/admin/inboxes/support@e2e.test/assignments",
      { data: { userIds: [member!.id] } },
    );
    expect(assignRes.ok()).toBeTruthy();

    const ctx = await browser.newContext({
      baseURL: BASE_URL,
      storageState: { cookies: [], origins: [] },
    });
    try {
      await loginViaApi(ctx.request, MEMBER.email, MEMBER.password);
      const page = await ctx.newPage();
      await page.goto("/templates");
      await page.getByRole("button", { name: "New template" }).click();
      await expect(page.getByLabel("Inbox")).toHaveValue("support@e2e.test");

      await page.getByPlaceholder("Welcome email").fill(tplName);
      await page.getByPlaceholder("welcome-email").fill(slug);
      await page.getByPlaceholder("Welcome, {{name}}!").fill("Hello");
      await page.locator(".cm-content").click();
      await page.keyboard.type("<p>Hello</p>");
      await page.getByRole("button", { name: "Create template" }).click();

      await expect(page).toHaveURL(/\/templates$/);
      await expect(
        page.locator(
          `[data-testid="${TEST_IDS.templateRow}"][data-template-slug="${slug}"]`,
        ),
      ).toBeVisible();
      const saved = await ctx.request.get(`/api/email-templates/${slug}`);
      expect(await saved.json()).toMatchObject({
        name: tplName,
        fromAddress: "support@e2e.test",
      });
    } finally {
      await ctx.close();
    }
  });
});
