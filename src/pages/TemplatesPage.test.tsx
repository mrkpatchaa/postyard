import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchTemplates: vi.fn(),
  deleteTemplate: vi.fn(),
  fetchStats: vi.fn(),
}));
const session = vi.hoisted(() => ({ user: { role: "admin" } }));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  ...api,
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: session }),
}));

import Toaster from "@/components/Toaster";
import { ApiError } from "@/lib/api";
import TemplatesPage from "./TemplatesPage";

describe("Templates: a member whose inboxes do not load", () => {
  afterEach(() => {
    session.user.role = "admin";
  });

  it("sees why there is no New template, and can try again", async () => {
    session.user.role = "member";
    api.fetchTemplates.mockResolvedValue([]);
    api.fetchStats.mockRejectedValueOnce(new Error("offline"));
    render(<TemplatesPage />, { wrapper: MemoryRouter });
    await screen.findByText(/Your inboxes could not be loaded/);
    expect(screen.queryByRole("button", { name: "New template" })).toBeNull();

    api.fetchStats.mockResolvedValueOnce({ recipients: ["a@postyard.test"] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("button", { name: "New template" }),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Templates: delete", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    api.fetchTemplates.mockResolvedValue([
      {
        id: "t1",
        slug: "welcome",
        name: "Welcome",
        subject: "Hello",
        bodyHtml: "<p>Hi</p>",
        fromAddress: null,
      },
    ]);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    {
      failure: new ApiError("A sequence uses this template", 409, null),
      says: "A sequence uses this template",
    },
    {
      failure: new TypeError("Failed to fetch"),
      says: "The template could not be deleted.",
    },
  ])("says why it failed: $says", async ({ failure, says }) => {
    api.deleteTemplate.mockRejectedValue(failure);
    render(
      <MemoryRouter>
        <TemplatesPage />
        <Toaster />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getByText(says)).toBeTruthy());
    expect(screen.getByText("Welcome")).toBeTruthy();
  });
});
