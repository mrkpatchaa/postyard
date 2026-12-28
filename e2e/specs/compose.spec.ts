// e2e/specs/compose.spec.ts
// Covers: compose (Compose modal) + reply (ReplyComposer) in DEMO_MODE.
// Asserts demo_ resendId returned from /api/send and /api/send/reply/:emailId,
// that an empty-body compose send is blocked (Send button disabled), and that a
// message whose send a reload cut off comes back with a warning.
import { test, expect } from "../fixtures/test";
import { truncateAndReseed } from "../support/reset-db";
import { TEST_IDS } from "../support/selectors";
import { BASE_URL } from "../support/login";

test.describe.serial("compose & send", () => {
  // Re-seed before every test: test 1 ("compose modal sends email") adds a
  // new sent email to Alice's marketing@ inbox, which would shift test 2's
  // `getByTestId('thread-message').last()` onto that sent email (no Reply
  // button). A fresh seed per test keeps each case independent.
  test.beforeEach(() => truncateAndReseed());

  // ── 1. Compose modal: sends email in DEMO_MODE, records demo_ resendId ──────

  test("compose modal sends email in DEMO_MODE, resendId starts with demo_", async ({
    page,
    api,
  }) => {
    await page.goto("/");

    // Wait for the inbox page to finish loading
    await expect(page.getByText("Alice Anderson")).toBeVisible();

    // Click Compose button in sidebar
    await page.getByRole("button", { name: "Compose", exact: true }).click();

    // Wait for the compose dialog to open. The slim tray header now
    // reads "New message" (or "New message · <recipient>" once To is
    // filled) — match case-insensitively to cover both states.
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("heading", { name: /new message/i }),
    ).toBeVisible();

    // Fill in To field
    await dialog.getByLabel("To").fill("alice@customers.test");

    // Fill in Subject
    await dialog.getByLabel("Subject").fill("E2E compose subject");

    // Fill in body via ProseMirror (TipTap contenteditable)
    const proseMirror = dialog.locator(".ProseMirror");
    await proseMirror.click();
    await page.keyboard.type("Hello from E2E compose test");

    // Capture the send response before clicking
    const sendResponsePromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/send") &&
        !res.url().includes("/reply/") &&
        res.request().method() === "POST",
    );

    // Send button should be enabled now (body is filled)
    const sendButton = dialog.getByTestId(TEST_IDS.composeSendButton);
    await expect(sendButton).toBeEnabled();
    await sendButton.click();

    const sendResponse = await sendResponsePromise;
    expect(sendResponse.ok()).toBeTruthy();

    const body = (await sendResponse.json()) as {
      id: string;
      resendId: string | null;
      status: string;
    };
    expect(body.resendId).toMatch(/^demo_/);
    expect(body.status).toBe("sent");

    // Dialog should close after successful send
    await expect(dialog).not.toBeVisible();

    // Confirm via backend: the sent email appears in alice's email list
    const emailsRes = await api.get(`${BASE_URL}/api/emails/by-person/p_alice`);
    expect(emailsRes.ok()).toBeTruthy();
    const payload = (await emailsRes.json()) as {
      emails: Array<{ type: string; id: string; subject: string | null }>;
    };
    const sentEmail = payload.emails.find(
      (e) => e.type === "sent" && e.subject === "E2E compose subject",
    );
    expect(sentEmail).toBeTruthy();
  });

  // ── 2. Reply composer: sends reply in DEMO_MODE, resendId starts with demo_ ──

  test("reply composer sends reply in DEMO_MODE, resendId starts with demo_", async ({
    page,
  }) => {
    await page.goto("/");

    // Select alice from PersonList
    await expect(page.getByText("Alice Anderson")).toBeVisible();
    await page.getByText("Alice Anderson").click();

    // Switch to the marketing@ tab (thread mode) so thread-message bubbles
    // are rendered (the redesign tabs each inbox per person).
    await page
      .locator(`[data-testid="inbox-tab"]`, { hasText: "marketing" })
      .click();

    // Wait for her emails to load in the right panel
    // The latest marketing@ email is e_m_a2 "Re: Welcome to our product"
    // MessageBubble renders with a Reply button hidden behind group-hover
    // Hover the email container to reveal the button
    const emailContainer = page.getByTestId(TEST_IDS.threadMessage).last();

    await emailContainer.hover();
    const replyButton = emailContainer.getByRole("button", { name: "Reply" });
    await expect(replyButton).toBeVisible();
    await replyButton.click();

    // ReplyComposer should appear — verify via "Freeform" tab
    const freeformTab = page.getByRole("button", { name: "Freeform" });
    await expect(freeformTab).toBeVisible();

    // Type reply body in the ProseMirror inside the reply composer
    const proseMirror = page
      .getByTestId(TEST_IDS.replyComposer)
      .locator(".ProseMirror");
    await proseMirror.click();
    await page.keyboard.type("This is a reply from E2E test");

    // Capture the reply response
    const replyResponsePromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/send/reply/") &&
        res.request().method() === "POST",
    );

    // Click Send in ReplyComposer
    const replySendButton = page.getByTestId(TEST_IDS.replySendButton);
    await expect(replySendButton).toBeVisible();
    await replySendButton.click();

    const replyResponse = await replyResponsePromise;
    expect(replyResponse.ok()).toBeTruthy();

    const body = (await replyResponse.json()) as {
      id: string;
      resendId: string | null;
      status: string;
    };
    expect(body.resendId).toMatch(/^demo_/);
    expect(body.status).toBe("sent");

    // ReplyComposer should close (Freeform tab disappears)
    await expect(freeformTab).not.toBeVisible();
  });

  // ── 3. Empty body → Send says what is missing ──────────────────────────────────

  test("compose modal Send says what is missing when body is empty", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByText("Alice Anderson")).toBeVisible();

    // Open Compose
    await page.getByRole("button", { name: "Compose", exact: true }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    // The window starts in To
    await expect(dialog.getByLabel("To")).toBeFocused();

    // Fill in To and Subject but leave body empty
    await dialog.getByLabel("To").fill("alice@customers.test");
    await dialog.getByLabel("Subject").fill("Empty body test");

    // Send says why, and puts the caret in the body
    const sendButton = dialog.getByTestId(TEST_IDS.composeSendButton);
    const reason = dialog.getByText("Write a message before sending.");
    await sendButton.click();
    await expect(reason).toBeVisible();
    await expect(dialog.locator(".ProseMirror")).toBeFocused();
    await page.keyboard.type("x");
    await expect(reason).not.toBeVisible();

    // Clear the text (select all, delete)
    // ControlOrMeta: on macOS, Control+A moves to line start in ProseMirror.
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");

    // A blank body is not sent with the shortcut either
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(reason).toBeVisible();

    // Close the dialog: focus goes back to the button that opened it
    await dialog.getByRole("button", { name: "Close and keep draft" }).click();
    await expect(dialog).not.toBeVisible();
    await expect(
      page.getByRole("button", { name: "Compose", exact: true }),
    ).toBeFocused();
  });

  // ── 4. A new message that was not sent is in Drafts ─────────────────────────

  test("an unsent new message shows in Drafts and opens with its text", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByText("Alice Anderson")).toBeVisible();
    await page.getByRole("button", { name: "Compose", exact: true }).click();

    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("To").fill("alice@customers.test");
    await dialog.getByLabel("Subject").fill("Unsent subject");
    await dialog.locator(".ProseMirror").click();
    await page.keyboard.type("Not finished yet");
    await dialog.getByRole("button", { name: "Close and keep draft" }).click();
    await expect(dialog).not.toBeVisible();
    await expect(page.getByText("Draft saved.")).toBeVisible();

    await page.goto("/?drafts=1");
    await expect(page.getByText("Unsent messages")).toBeVisible();
    // The seed has other unsent drafts.
    const draft = page
      .getByTestId("unsent-draft")
      .filter({ hasText: "Unsent subject" });
    await expect(draft).toHaveCount(1);
    await expect(draft).toContainText("alice@customers.test");

    await draft.click();
    await expect(dialog.getByLabel("Subject")).toHaveValue("Unsent subject");
    await expect(dialog.locator(".ProseMirror")).toContainText(
      "Not finished yet",
    );
  });

  // ── 5. Reload between Send and the answer ────────────────────────────────────

  // The browser rejects the pending request while the page goes away. That must
  // not count as a failed send: the server may have the message.
  test("a message sent when the page reloads comes back with a warning to check Sent", async ({
    page,
  }) => {
    let requested = 0;
    // The server's answer never comes.
    await page.route("**/api/send", () => {
      requested++;
    });
    await page.goto("/");
    await expect(page.getByText("Alice Anderson")).toBeVisible();
    await page.getByRole("button", { name: "Compose", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("To").fill("alice@customers.test");
    await dialog.getByLabel("Subject").fill("Cut off");
    await dialog.locator(".ProseMirror").click();
    await page.keyboard.type("Sent just before the reload");
    await dialog.getByTestId(TEST_IDS.composeSendButton).click();
    // Send waits out the undo delay (5 seconds) first.
    await expect.poll(() => requested, { timeout: 15_000 }).toBe(1);

    await page.reload();
    await page.getByRole("button", { name: "Compose", exact: true }).click();
    await expect(dialog.locator(".ProseMirror")).toHaveText(
      "Sent just before the reload",
    );
    await expect(
      dialog.getByText(/This message may have been sent/),
    ).toBeVisible();
  });
});
