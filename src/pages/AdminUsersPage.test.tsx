import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchUsers: vi.fn(),
  fetchInvites: vi.fn(),
  createInvite: vi.fn(),
  revokeInvite: vi.fn(),
}));
// One object: the page loads again when the session changes.
const session = vi.hoisted(() => ({ user: { id: "u1", role: "admin" } }));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  ...api,
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: session }),
}));

import { ApiError } from "@/lib/api";
import AdminUsersPage from "./AdminUsersPage";

describe("Users: a failed reload", () => {
  it("keeps the rows, with Try again above them until a load works", async () => {
    vi.resetAllMocks();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const invite = {
      id: "i1",
      role: "member",
      email: "teammate@example.test",
      expiresAt: Date.now() / 1000 + 86400,
      usedAt: null,
      usedBy: null,
    };
    api.fetchUsers.mockResolvedValue([]);
    api.fetchInvites.mockResolvedValueOnce([invite]);
    api.revokeInvite.mockResolvedValue({});
    render(<AdminUsersPage />, { wrapper: MemoryRouter });
    await screen.findByText("teammate@example.test");

    api.fetchInvites.mockRejectedValueOnce(new Error("offline"));
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "More actions" }),
      { button: 0, ctrlKey: false },
    );
    fireEvent.click(await screen.findByText("Revoke invitation"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "The users and invitations could not be loaded again.",
    );
    expect(screen.getByText("teammate@example.test")).toBeTruthy();

    api.fetchInvites.mockResolvedValueOnce([]);
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No invitations yet")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Users: invite", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.fetchUsers.mockResolvedValue([]);
    api.fetchInvites.mockResolvedValue([]);
  });

  async function invite(email: string) {
    render(<AdminUsersPage />, {
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={["/admin/users?invite=1"]}>
          {children}
        </MemoryRouter>
      ),
    });
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/^Email/), {
      target: { value: email },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create invite" }),
    );
    return dialog;
  }

  it("does not send a mistyped address: the browser points at it", async () => {
    await invite("teammate@");
    expect(api.createInvite).not.toHaveBeenCalled();
  });

  it("shows the server's refusal in the dialog", async () => {
    api.createInvite.mockRejectedValue(
      new ApiError("This address already has an account", 409, null),
    );
    const dialog = await invite("teammate@example.test");
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "This address already has an account",
    );
  });
});
