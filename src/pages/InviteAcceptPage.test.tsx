import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import InviteAcceptPage from "@/pages/InviteAcceptPage";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const INVALID =
  "This invitation link is invalid, expired, or has already been used. Ask your admin for a new link.";
const UNCHECKED = "We could not check this link. Try again in a minute.";

function open(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("fetch", fetchMock);
  render(
    <MemoryRouter initialEntries={["/invite/tok"]}>
      <Routes>
        <Route path="/invite/:token" element={<InviteAcceptPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("InviteAcceptPage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("does not call an invitation invalid on a server fault, and tries again", async () => {
    open(
      vi
        .fn()
        .mockResolvedValueOnce(json({ error: "Internal error" }, 500))
        .mockResolvedValueOnce(json({ valid: true, email: "ada@example.com" })),
    );
    expect(await screen.findByText(UNCHECKED)).toBeTruthy();
    expect(screen.queryByText("Invalid invitation")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("button", { name: "Create account" }),
    ).toBeTruthy();
  });

  it("does not call an invitation invalid on a rate limit", async () => {
    open(vi.fn().mockResolvedValueOnce(json({ error: "Slow down" }, 429)));
    expect(await screen.findByText(UNCHECKED)).toBeTruthy();
  });

  it("says what to do with a refused invitation", async () => {
    open(vi.fn().mockResolvedValueOnce(json({ valid: false })));
    expect(await screen.findByText(INVALID)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Sign in" }).getAttribute("href"),
    ).toBe("/login");
  });
});
