// A list that could not be loaded never reads as an empty one.
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchBlocklist: vi.fn(),
  fetchTemplates: vi.fn(),
}));

vi.mock("@/lib/api", () => api);
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { role: "admin" } } }),
}));

import BlocklistPage from "./BlocklistPage";
import TemplatesPage from "./TemplatesPage";

describe.each([
  {
    name: "Blocklist",
    Page: BlocklistPage,
    load: api.fetchBlocklist,
    answer: { items: [], nextCursor: null },
    error: "The blocklist could not be loaded.",
    empty: /Nothing is blocked/,
  },
  {
    name: "Templates",
    Page: TemplatesPage,
    load: api.fetchTemplates,
    answer: [],
    error: "The templates could not be loaded.",
    empty: /No templates yet/,
  },
])("$name: a failed load", ({ Page, load, answer, error, empty }) => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("shows the error in place of the empty text, and Try again", async () => {
    load.mockRejectedValueOnce(new Error("offline"));
    load.mockResolvedValueOnce(answer);
    render(<Page />, { wrapper: MemoryRouter });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(error);
    expect(screen.queryByText(empty)).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(empty)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
