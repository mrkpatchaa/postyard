import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import OnboardingPage from "@/pages/OnboardingPage";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

async function submitSetup(refusal: Record<string, string>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? json(refusal, 403)
        : json({ setupRequired: true, codeRequired: true }),
    ),
  );
  render(
    <MemoryRouter>
      <OnboardingPage />
    </MemoryRouter>,
  );
  const fill = async (label: string, value: string) =>
    fireEvent.change(await screen.findByLabelText(label), {
      target: { value },
    });
  await fill("Setup code", "WRONG");
  await fill("Name", "Ada");
  await fill("Email", "ada@example.com");
  await fill("Password", "long-enough");
  fireEvent.click(screen.getByRole("button", { name: "Create administrator" }));
}

describe("OnboardingPage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("stays on the form when the setup code is wrong", async () => {
    await submitSetup({
      error: "The setup code is missing or wrong.",
      code: "SETUP_CODE_INVALID",
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The setup code is missing or wrong.",
    );
    expect(screen.queryByText("Setup complete")).toBeNull();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe(
      "Ada",
    );
  });

  it("says setup is finished when it is", async () => {
    await submitSetup({
      error: "Setup has already been completed",
      code: "SETUP_CLOSED",
    });
    expect(await screen.findByText("Setup complete")).toBeTruthy();
  });

  it("does not take another refusal for a finished setup", async () => {
    await submitSetup({ error: "Forbidden" });
    expect((await screen.findByRole("alert")).textContent).toBe("Forbidden");
    expect(screen.queryByText("Setup complete")).toBeNull();
  });

  it.each([
    ["a rate limit", async () => json({ code: "RATE_LIMITED" }, 429)],
    ["a server fault", async () => new Response("<h1>Bad gateway</h1>")],
    ["no connection", () => Promise.reject(new TypeError("offline"))],
  ])("offers another try after %s", async (_name, failure) => {
    const fetch = vi.fn<() => Promise<Response>>(failure);
    vi.stubGlobal("fetch", fetch);
    render(
      <MemoryRouter>
        <OnboardingPage />
      </MemoryRouter>,
    );
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByText("Setup complete")).toBeNull();

    fetch.mockResolvedValue(json({ setupRequired: true, codeRequired: false }));
    fireEvent.click(again);
    expect(
      await screen.findByRole("button", { name: "Create administrator" }),
    ).toBeTruthy();
  });
});
