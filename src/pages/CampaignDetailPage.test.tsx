import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchCampaign: vi.fn(),
  fetchCampaignTimeseries: vi.fn(),
  fetchCampaignLinks: vi.fn(),
  fetchList: vi.fn(),
  updateCampaign: vi.fn(),
  sendCampaign: vi.fn(),
  cancelCampaign: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  ...api,
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { email: "me@postyard.test" } } }),
}));

import { ApiError } from "@/lib/api";
import CampaignDetailPage from "./CampaignDetailPage";

const CAMPAIGN = {
  id: "c1",
  name: "Digest",
  subject: "Old subject",
  templateSlug: null,
  format: "html",
  bodyJson: null,
  bodyHtml: "<p>Hello</p>",
  fromAddress: "news@postyard.test",
  listId: "l1",
  status: "draft",
  scheduledAt: null,
  sentAt: null,
  createdAt: 1,
  updatedAt: 1,
  stats: {
    targeted: 0,
    delivered: 0,
    suppressed: 0,
    retryableFailed: 0,
    permanentFailed: 0,
    unsubscribes: 0,
    uniqueOpeners: 0,
    uniqueClicks: 0,
    bounces: 0,
    complaints: 0,
  },
  canDelete: true,
};

const CHANGED = /changed somewhere else since you opened it/;

/** What the server holds: a save changes it, and so can another member. */
let stored = { ...CAMPAIGN };

async function renderAndType(subject: string) {
  render(
    <MemoryRouter initialEntries={["/campaigns/c1"]}>
      <Routes>
        <Route path="/campaigns/:id" element={<CampaignDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
  const field = await screen.findByLabelText<HTMLInputElement>("Subject line");
  fireEvent.change(field, { target: { value: subject } });
  return field;
}

describe("CampaignDetailPage", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    stored = { ...CAMPAIGN };
    api.fetchCampaign.mockImplementation(async () => stored);
    api.fetchCampaignTimeseries.mockResolvedValue({ data: [] });
    api.fetchCampaignLinks.mockResolvedValue({ data: [] });
    api.fetchList.mockResolvedValue({
      id: "l1",
      name: "Readers",
      memberCounts: { subscribed: 9700, unsubscribed: 12 },
    });
    api.updateCampaign.mockImplementation(
      async (_id, body) => (stored = { ...stored, ...body }),
    );
    api.sendCampaign.mockResolvedValue({ status: "preparing" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("saves the text on the screen before it sends", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await renderAndType("New subject");
    fireEvent.click(screen.getByTestId("campaign-send"));

    await waitFor(() => expect(api.sendCampaign).toHaveBeenCalledWith("c1"));
    expect(api.updateCampaign).toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ subject: "New subject" }),
    );
    expect(api.updateCampaign.mock.invocationCallOrder[0]).toBeLessThan(
      api.sendCampaign.mock.invocationCallOrder[0],
    );
    expect(confirm).toHaveBeenCalledWith(
      'Send "New subject" to 9,700 people in "Readers"? This cannot be undone once it starts.',
    );
  });

  it("does not send when the save fails, and keeps the text", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    api.updateCampaign.mockRejectedValue(
      new ApiError('Cannot edit a campaign in status "sending"', 409, null),
    );
    const field = await renderAndType("New subject");
    fireEvent.click(screen.getByTestId("campaign-send"));

    expect(await screen.findByText(/Cannot edit a campaign/)).toBeTruthy();
    expect(api.sendCampaign).not.toHaveBeenCalled();
    expect(field.value).toBe("New subject");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
  });

  it("does not send when the text changes while it is being saved", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    let finishSave = () => {};
    api.updateCampaign.mockImplementation(
      (_id, body) =>
        new Promise((resolve) => {
          finishSave = () => resolve({ ...CAMPAIGN, ...body });
        }),
    );
    const field = await renderAndType("First");
    fireEvent.click(screen.getByTestId("campaign-send"));
    await waitFor(() => expect(api.updateCampaign).toHaveBeenCalled());
    fireEvent.change(field, { target: { value: "Second" } });
    finishSave();

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    expect(api.sendCampaign).not.toHaveBeenCalled();
    expect(field.value).toBe("Second");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
  });

  it("does not send a text that was changed elsewhere since the page loaded", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await renderAndType(CAMPAIGN.subject);
    // Another tab, or another member, saves a new text.
    stored = { ...stored, subject: "Changed elsewhere" };
    fireEvent.click(screen.getByTestId("campaign-send"));

    expect(await screen.findByText(CHANGED)).toBeTruthy();
    expect(api.updateCampaign).not.toHaveBeenCalled();
    expect(api.sendCampaign).not.toHaveBeenCalled();
  });

  it("does not send a text that was changed elsewhere during the question", async () => {
    vi.spyOn(window, "confirm").mockImplementation(() => {
      stored = { ...stored, subject: "Changed elsewhere" };
      return true;
    });
    const field = await renderAndType("New subject");
    fireEvent.click(screen.getByTestId("campaign-send"));

    expect(await screen.findByText(CHANGED)).toBeTruthy();
    expect(api.sendCampaign).not.toHaveBeenCalled();
    await waitFor(() => expect(field.closest("[inert]")).toBeNull());
  });

  it("asks before cancelling a draft with unsaved text", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const field = await renderAndType("New subject");
    const cancel = screen.getByRole("button", { name: /^Cancel/ });
    fireEvent.click(cancel);

    expect(confirm).toHaveBeenCalledOnce();
    expect(api.cancelCampaign).not.toHaveBeenCalled();
    expect(field.value).toBe("New subject");

    confirm.mockReturnValue(true);
    fireEvent.click(cancel);
    await waitFor(() => expect(api.cancelCampaign).toHaveBeenCalledWith("c1"));
  });

  it.each([true, false])(
    "offers Delete on a cancelled campaign when the server allows it: %s",
    async (canDelete) => {
      stored = {
        ...CAMPAIGN,
        status: "cancelled",
        stats: { ...CAMPAIGN.stats, targeted: canDelete ? 3 : 0 },
        canDelete,
      };
      render(
        <MemoryRouter initialEntries={["/campaigns/c1"]}>
          <Routes>
            <Route path="/campaigns/:id" element={<CampaignDetailPage />} />
          </Routes>
        </MemoryRouter>,
      );
      await screen.findByText("Digest");
      expect(screen.queryByText("Delete") !== null).toBe(canDelete);
    },
  );

  it("starts no HTML while the campaign turns into blocks", async () => {
    stored = { ...CAMPAIGN, bodyHtml: "" };
    let answer = () => {};
    api.updateCampaign.mockImplementation(
      (_id, body) =>
        new Promise((resolve) => {
          answer = () => resolve({ ...stored, ...body });
        }),
    );
    await renderAndType("Old subject");
    fireEvent.click(screen.getByRole("button", { name: "Use blocks" }));
    const html = screen.getByRole<HTMLButtonElement>("button", {
      name: "Write HTML",
    });
    expect(html.disabled).toBe(true);
    await waitFor(() => expect(api.updateCampaign).toHaveBeenCalled());
    answer();
    await waitFor(() => expect(html.isConnected).toBe(false));
  });

  it("sends a test to the filled-in address", async () => {
    const fetchMock = vi.fn(async () => Response.json({ sent: true }));
    vi.stubGlobal("fetch", fetchMock);
    await renderAndType("Old subject");
    fireEvent.click(screen.getByRole("button", { name: "Test send" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send test" }));

    expect(
      await screen.findByText("Test sent to me@postyard.test."),
    ).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/campaigns/c1/test-send",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ to: "me@postyard.test" }),
      }),
    );
  });
});
