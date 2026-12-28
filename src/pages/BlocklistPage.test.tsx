import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ fetchBlocklist: vi.fn(), addBlock: vi.fn() }));

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  ...api,
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { role: "admin" } } }),
}));

import { ApiError } from "@/lib/api";
import BlocklistPage from "./BlocklistPage";

it("lists a rule that took effect although adding it failed, and says how to finish", async () => {
  const rule = {
    id: "r1",
    type: "email",
    value: "spam@evil.test",
    note: null,
    createdBy: null,
    createdAt: 1,
  };
  api.fetchBlocklist
    .mockResolvedValueOnce({ items: [], nextCursor: null })
    .mockResolvedValue({ items: [rule], nextCursor: null });
  api.addBlock
    .mockRejectedValueOnce(
      new ApiError("It is blocked. Block it again.", 500, "MARK_READ_FAILED"),
    )
    .mockResolvedValue(rule);
  render(<BlocklistPage />, { wrapper: MemoryRouter });
  await screen.findByText(/Nothing is blocked/);

  fireEvent.click(screen.getByRole("button", { name: "Add block" }));
  fireEvent.change(screen.getByPlaceholderText("user@example.com"), {
    target: { value: "spam@evil.test" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Block" }));

  expect(await screen.findByText("spam@evil.test")).toBeTruthy();
  expect(screen.getByText("It is blocked. Block it again.")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Block" }));
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getAllByText("spam@evil.test")).toHaveLength(1);
});
