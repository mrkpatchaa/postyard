import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LoginPage from "@/pages/LoginPage";

const auth = vi.hoisted(() => ({
  session: null as unknown,
  passkey: vi.fn(),
  email: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { signIn: { passkey: auth.passkey, email: auth.email } },
  useSession: () => ({ data: auth.session, isPending: false, error: null }),
}));

function Elsewhere() {
  const { pathname, search } = useLocation();
  return <p data-testid="at">{pathname + search}</p>;
}

function openLogin(search = "", from?: string) {
  render(
    <MemoryRouter
      initialEntries={[{ pathname: "/login", search, state: { from } }]}
    >
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Elsewhere />} />
      </Routes>
    </MemoryRouter>,
  );
}

const form = () =>
  screen.findByRole("button", { name: "Sign in with email instead" });
const at = async () => (await screen.findByTestId("at")).textContent;

beforeEach(() => {
  auth.session = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ setupRequired: false }))),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("LoginPage for someone who is signed in", () => {
  beforeEach(() => {
    auth.session = { user: { id: "u1" } };
  });

  it("opens the inbox", async () => {
    openLogin();
    expect(await at()).toBe("/");
  });

  it("opens the page they came for", async () => {
    openLogin("", "/campaigns?tab=drafts");
    expect(await at()).toBe("/campaigns?tab=drafts");
  });

  it.each(["//example.com/x", "/\\example.com", "/.//example.com"])(
    "never leaves this site (%s)",
    async (from) => {
      openLogin("", from);
      expect(await at()).toBe("/");
    },
  );

  it("keeps the form for a connected app that asks for a new sign-in", async () => {
    openLogin("?client_id=c1&prompt=login&sig=abc");
    expect(await form()).toBeTruthy();
  });

  it("shows the form to everyone else", async () => {
    auth.session = null;
    openLogin("", "/campaigns");
    expect(await form()).toBeTruthy();
  });
});

describe("LoginPage when the setup check gives no clear answer", () => {
  const answer = (body: unknown, status = 200) =>
    vi
      .mocked(fetch)
      .mockResolvedValue(new Response(JSON.stringify(body), { status }));

  it("says so above a form that stays usable, and tries again", async () => {
    answer({ code: "RATE_LIMITED" }, 429);
    openLogin();
    fireEvent.click(await form());
    const email = screen.getByLabelText("Email") as HTMLInputElement;
    fireEvent.change(email, { target: { value: "ada@example.com" } });

    answer({ setupRequired: false });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(email.isConnected && email.value).toBe("ada@example.com");
  });

  it("leaves a missing migration to the setup page", async () => {
    answer({ code: "DATABASE_MIGRATION_REQUIRED" }, 503);
    openLogin();
    expect(await at()).toBe("/onboarding");
  });
});

describe("LoginPage when a sign-in fails", () => {
  it("says that no passkey was used, and leads to the email form", async () => {
    auth.passkey.mockResolvedValue({
      data: null,
      error: { code: "AUTH_CANCELLED", message: "Auth cancelled" },
    });
    openLogin();
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue with passkey" }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "No passkey was used. Try again, or sign in with email.",
    );

    fireEvent.click(await form());
    expect(document.activeElement).toBe(screen.getByLabelText("Email"));
  });

  it("goes back to the password", async () => {
    auth.email.mockResolvedValue({
      data: null,
      error: { message: "Invalid email or password" },
    });
    openLogin();
    fireEvent.click(await form());
    fireEvent.submit(screen.getByLabelText("Email").closest("form")!);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Password")),
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "Invalid email or password",
    );
  });
});
