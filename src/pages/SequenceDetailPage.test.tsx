import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchSequence: vi.fn(),
  fetchSequenceEnrollments: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  ...api,
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { role: "member" } } }),
}));

import { ApiError } from "@/lib/api";
import SequenceDetailPage from "./SequenceDetailPage";

function renderPage() {
  render(
    <MemoryRouter initialEntries={["/sequences/s1"]}>
      <Routes>
        <Route path="/sequences/:id" element={<SequenceDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("Sequence: a failed load", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.fetchSequenceEnrollments.mockResolvedValue([]);
  });

  it("can be tried again", async () => {
    api.fetchSequence.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    api.fetchSequence.mockResolvedValueOnce({
      id: "s1",
      name: "Welcome series",
      steps: [],
    });
    renderPage();
    await screen.findByText("This sequence could not be loaded.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("heading", { name: "Welcome series" }),
    ).toBeTruthy();
  });

  it("offers no second try for a sequence that does not exist", async () => {
    api.fetchSequence.mockRejectedValue(
      new ApiError("Sequence not found", 404, null),
    );
    renderPage();
    await screen.findByText("Sequence not found");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});
