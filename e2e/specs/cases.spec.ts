// e2e/specs/cases.spec.ts
// Covers: support cases from end to end (docs/cases.md). An admin turns cases
// on for an inbox; two mails from one customer become two cases; one is
// assigned, answered and resolved while the other stays open; the customer's
// answer opens the first again.
//
// Mail comes in through the dev server's local Email Worker endpoint
// (`/cdn-cgi/handler/email`), as real mail would.
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "../fixtures/test";
import { truncateAndReseed } from "../support/reset-db";
import { TEST_IDS } from "../support/selectors";

const INBOX = "support@e2e.test";
const CUSTOMER = "carol@customers.test";

async function deliver(
  api: APIRequestContext,
  mail: { id: string; subject: string; inReplyTo?: string },
) {
  const raw = [
    `From: Carol <${CUSTOMER}>`,
    `To: ${INBOX}`,
    `Subject: ${mail.subject}`,
    `Message-ID: <${mail.id}>`,
    ...(mail.inReplyTo ? [`In-Reply-To: <${mail.inReplyTo}>`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    `About: ${mail.subject}`,
    "",
  ].join("\r\n");
  const delivered = await api.post(
    `/cdn-cgi/handler/email?from=${encodeURIComponent(CUSTOMER)}&to=${encodeURIComponent(INBOX)}`,
    { headers: { "Content-Type": "message/rfc822" }, data: raw },
  );
  expect(delivered.ok()).toBe(true);
}

const caseRow = (page: Page, subject: string) =>
  page.getByTestId(TEST_IDS.caseRow).filter({ hasText: subject });

test.describe.serial("support cases", () => {
  test.beforeAll(() => truncateAndReseed());

  test("two requests of one customer are worked on apart", async ({
    page,
    api,
  }) => {
    // The admin turns cases on, after the confirmation that says what it
    // does to the inbox.
    await page.goto("/inboxes");
    const toggle = page
      .getByTestId(TEST_IDS.inboxCasesToggle)
      .and(page.getByLabel(`Support cases ${INBOX}`));
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toContain("Use support cases in this inbox?");
      void dialog.accept();
    });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");

    await deliver(api, { id: "invoice@customers.test", subject: "Invoice" });
    await deliver(api, { id: "login@customers.test", subject: "Login" });

    // Two cases, both open.
    await page.goto("/cases");
    await expect(caseRow(page, "Invoice")).toBeVisible();
    await expect(caseRow(page, "Login")).toBeVisible();

    // The invoice case: take it, answer and resolve in one go.
    const invoiceCase = await caseRow(page, "Invoice").getAttribute(
      "data-case-id",
    );
    expect(invoiceCase).toBeTruthy();
    await caseRow(page, "Invoice").click();
    const detail = page.getByTestId(TEST_IDS.caseDetail);
    await expect(detail.getByTestId(TEST_IDS.caseStatus)).toHaveText("Open");
    await detail.getByTestId(TEST_IDS.caseOwnerMenu).click();
    await page
      .getByTestId(TEST_IDS.caseOwnerOption)
      .filter({ hasText: "E2E Admin" })
      .click();
    await expect(detail.getByTestId(TEST_IDS.caseOwner)).toHaveText(
      "E2E Admin",
    );

    await detail.getByTestId(TEST_IDS.caseReply).click();
    const composer = page.getByTestId(TEST_IDS.replyComposer);
    await composer.locator(".ProseMirror").click();
    await page.keyboard.type("Here is the corrected invoice.");
    await page.getByTestId(TEST_IDS.replySendMenu).click();
    const sent = page.waitForResponse(
      (response) =>
        response.url().includes("/api/send/reply/") &&
        response.request().method() === "POST",
    );
    await page.getByTestId(TEST_IDS.replySendResolve).click();
    expect((await sent).ok()).toBe(true);
    await expect(detail.getByTestId(TEST_IDS.caseStatus)).toHaveText("Done");

    // The other request is still owed an answer.
    await page.getByTestId(TEST_IDS.casesView("open")).click();
    await expect(caseRow(page, "Login")).toBeVisible();
    await expect(caseRow(page, "Invoice")).toHaveCount(0);
    await page.getByTestId(TEST_IDS.casesView("done")).click();
    await expect(caseRow(page, "Invoice")).toBeVisible();

    // The customer answers about the invoice: that case is open again.
    await deliver(api, {
      id: "invoice-2@customers.test",
      subject: "Re: Invoice",
      inReplyTo: "invoice@customers.test",
    });
    // The same case, not a new one that the answer opened.
    await page.getByTestId(TEST_IDS.casesView("open")).click();
    await expect(
      page.locator(
        `[data-testid="${TEST_IDS.caseRow}"][data-case-id="${invoiceCase}"]`,
      ),
    ).toBeVisible();
    await expect(page.getByTestId(TEST_IDS.caseRow)).toHaveCount(2);
  });
});
