// A new API key replaces the old one, so the page offers one only when it
// knows that there is none.
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchApiKeyInfo: vi.fn(),
  generateApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  ...api,
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { role: "member" } } }),
}));

import { ApiError } from "@/lib/api";
import ApiKeysPage from "@/pages/ApiKeysPage";

const KEY = { prefix: "sk_abc", createdAt: 1_800_000_000 };

beforeEach(() => {
  vi.resetAllMocks();
});

describe("API key", () => {
  it("offers no new key when the load fails, and loads again on request", async () => {
    api.fetchApiKeyInfo.mockRejectedValueOnce(new ApiError("x", 500, null));
    api.fetchApiKeyInfo.mockResolvedValueOnce({ key: KEY });
    render(<ApiKeysPage />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Your API key could not be loaded.");
    expect(screen.queryByRole("button", { name: /generate/i })).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("sk_abc")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sends one request while it generates, and shows why it failed", async () => {
    let fail!: (e: Error) => void;
    api.fetchApiKeyInfo.mockResolvedValue({ key: null });
    api.generateApiKey.mockReturnValue(
      new Promise((_, reject) => (fail = reject)),
    );
    render(<ApiKeysPage />);

    const button = await screen.findByRole("button", {
      name: "Generate API Key",
    });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(api.generateApiKey).toHaveBeenCalledTimes(1);

    fail(new ApiError("Too many requests", 429, null));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Too many requests",
    );
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });
});
