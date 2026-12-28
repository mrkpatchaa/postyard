import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import UnsubscribePage from "@/pages/UnsubscribePage";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const INVALID = "This unsubscribe link is invalid or expired";
const UNCHECKED = "We could not check this link. Try again in a minute.";
const DONE = { email: "ada@example.com", scope: "global" };

function open(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("fetch", fetchMock);
  render(
    <MemoryRouter initialEntries={["/unsubscribe?token=tok"]}>
      <UnsubscribePage />
    </MemoryRouter>,
  );
}

describe("UnsubscribePage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("does not call a link invalid on a server fault, and tries again", async () => {
    open(
      vi
        .fn()
        .mockResolvedValueOnce(json({ error: "Internal error" }, 500))
        .mockResolvedValueOnce(json(DONE)),
    );
    expect(await screen.findByText(UNCHECKED)).toBeTruthy();
    expect(screen.queryByText(INVALID)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("You've been unsubscribed")).toBeTruthy();
  });

  it("says so when the server refuses the link", async () => {
    open(vi.fn().mockResolvedValueOnce(json({ error: "Invalid token" }, 401)));
    expect(await screen.findByText(INVALID)).toBeTruthy();
  });

  it("says when a re-subscribe failed", async () => {
    open(
      vi
        .fn()
        .mockResolvedValueOnce(json(DONE))
        .mockResolvedValueOnce(json({ error: "Internal error" }, 500)),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Re-subscribe" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That did not work. Try again.",
    );
  });
});
