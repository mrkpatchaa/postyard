// e2e/specs/saved-replies.spec.ts
// Covers: writing a saved reply on its page, dropping it into a half-written
// reply with "/", and what is really sent; then the chat box, where Undo is
// the browser's own.
import { test, expect } from "../fixtures/test";
import { truncateAndReseed } from "../support/reset-db";
import { TEST_IDS } from "../support/selectors";

test.describe.serial("saved replies", () => {
  test.beforeAll(() => truncateAndReseed());

  test("create one, insert it with / in a half-written reply, and send", async ({
    page,
  }) => {
    await page.goto("/templates");
    await page.getByRole("link", { name: "Saved replies" }).click();
    await page.getByRole("button", { name: "New saved reply" }).click();
    const form = page.getByRole("dialog", { name: "New saved reply" });
    await form.getByLabel("Name").fill("Refund steps");
    await form.getByLabel("Who can use it").selectOption("support@e2e.test");
    await form.getByLabel("Text").fill("Hi ");
    await form.getByRole("button", { name: "First name" }).click();
    await page.keyboard.type(",\n\nYour refund takes 5 days.");
    await expect(form.getByText("Hi Ana,")).toBeVisible();
    await expect(form.getByText("Hi there,")).toBeVisible();
    await form.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("saved-reply-row")).toContainText(
      "support@e2e.test",
    );

    await page.goto("/mail/support%40e2e.test/inbox");
    await page
      .getByTestId(TEST_IDS.mailMessageRow)
      .filter({ hasText: "Mailbox fixture message" })
      .first()
      .click();
    await page.getByRole("button", { name: "Reply", exact: true }).click();
    const composer = page.getByTestId(TEST_IDS.replyComposer);
    await composer.locator(".ProseMirror").click();
    await page.keyboard.type("Thanks for the photos.");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/ref");
    const menu = page.getByRole("listbox", { name: "Saved replies" });
    await expect(menu.getByRole("option")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(menu).toBeHidden();
    await page.keyboard.type(" Bye!");

    const responsePromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/send/reply/") &&
        res.request().method() === "POST",
    );
    await page.getByTestId(TEST_IDS.replySendButton).click();
    const response = await responsePromise;
    expect(response.ok()).toBeTruthy();
    const { id } = (await response.json()) as { id: string };
    const sent = (await (
      await page.request.get(`/api/emails/${id}`)
    ).json()) as {
      bodyHtml: string;
    };
    expect(sent.bodyHtml).toContain(
      "<p>Thanks for the photos.</p><p>Hi Mailbox,</p><p></p><p>Your refund takes 5 days. Bye!</p>",
    );
  });

  test("the chat box inserts it too, and one Undo puts the /… back", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByText("Alice Anderson").click();
    await page
      .locator(`[data-testid="inbox-tab"]`, { hasText: "support" })
      .click();
    const box = page.getByPlaceholder(/Type a reply/i);
    await box.click();
    await page.keyboard.type("Hello. /refund");
    const menu = page.getByRole("listbox", { name: "Saved replies" });
    await expect(menu).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(box).toHaveValue(
      "Hello. Hi Alice,\n\nYour refund takes 5 days.",
    );
    await page.keyboard.press("ControlOrMeta+z");
    await expect(box).toHaveValue("Hello. /refund");
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  });
});
