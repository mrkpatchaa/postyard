import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/App";
import { PREFS_STORAGE_KEY } from "@/lib/preferences";

const auth = vi.hoisted(() => ({
  session: null as unknown,
  passkeyRequired: false,
  hasPasskey: async () => true,
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { signIn: {} },
  signOut: vi.fn(),
  useSession: () => ({ data: auth.session, isPending: false, error: null }),
}));
// The shell loads mail counts, the agent and more; only its outlet matters.
vi.mock("@/components/DashboardLayout", async () => {
  const { Outlet } = await import("react-router-dom");
  return { default: () => <Outlet /> };
});
vi.mock("@/themes", () => ({ ThemedInbox: () => <p>the inbox</p> }));

const json = (body: unknown) => new Response(JSON.stringify(body));

function open(path: string) {
  window.history.replaceState(null, "", path);
  return render(<App />);
}

const address = () =>
  window.location.pathname + window.location.search + window.location.hash;

beforeEach(() => {
  auth.session = null;
  auth.passkeyRequired = false;
  auth.hasPasskey = async () => true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/config")
        return json({
          passkeyRequired: auth.passkeyRequired,
          brandName: "Acme Mail",
        });
      if (url === "/api/setup/status") return json({ setupRequired: false });
      if (url === "/api/user/passkeys")
        return json({ hasPasskey: await auth.hasPasskey() });
      // The pages' own data never arrives: only their address matters here.
      return new Promise<Response>(() => {});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("App, signed in", () => {
  beforeEach(() => {
    auth.session = { user: { id: "u1", role: "member" } };
  });

  it.each(["/nope", "/templates/a/b/c", "/inbox/only-an-inbox"])(
    "says that %s does not exist",
    async (path) => {
      open(path);
      expect(await screen.findByText("This page does not exist.")).toBeTruthy();
      expect(
        screen
          .getByRole("link", { name: "Go to the inbox" })
          .getAttribute("href"),
      ).toBe("/");
      expect(screen.queryByText("the inbox")).toBeNull();
    },
  );
});

describe("App, when another tab signs someone else in", () => {
  const theirs = "/inbox/support%40example.com/p1?q=refund#m=msg-1";

  beforeEach(() => {
    auth.passkeyRequired = true;
    auth.session = { user: { id: "u1", role: "member" } };
  });

  it("opens the inbox, and waits for the new person's own passkey answer", async () => {
    const { rerender } = open(theirs);
    expect(await screen.findByText("the inbox")).toBeTruthy();
    expect(address()).toBe(theirs);

    let answer = (_has: boolean) => {};
    auth.hasPasskey = () => new Promise((resolve) => (answer = resolve));
    auth.session = { user: { id: "u2", role: "member" } };
    rerender(<App />);
    await waitFor(() => expect(address()).toBe("/"));
    expect(screen.queryByText("the inbox")).toBeNull();

    answer(false);
    await waitFor(() => expect(address()).toBe("/setup-passkey"));
  });

  it("does so too when the first person signed out in between", async () => {
    const { rerender } = open(theirs);
    await screen.findByText("the inbox");

    auth.session = null;
    rerender(<App />);
    await waitFor(() => expect(address()).toBe("/login"));

    auth.session = { user: { id: "u2", role: "member" } };
    rerender(<App />);
    expect(await screen.findByText("the inbox")).toBeTruthy();
    expect(address()).toBe("/");
  });
});

describe("the page's title", () => {
  beforeEach(() => {
    document.title = "Postyard";
    localStorage.clear();
  });

  it.each([
    ["/login", "Sign in - Acme Mail"],
    ["/invite/secret-token", "Invitation - Acme Mail"],
    ["/unsubscribe?token=secret-token", "Unsubscribe - Acme Mail"],
    ["/LOGIN", "Sign in - Acme Mail"],
  ])("names %s, without its token", async (path, title) => {
    open(path);
    await waitFor(() => expect(document.title).toBe(title));
  });

  it.each([
    ["/templates", "Templates - Acme Mail"],
    ["/?folder=sent", "Sent - Acme Mail"],
    ["/?inbox=support%40example.com", "Inbox - Acme Mail"],
    ["/mail/support%40example.com/inbox", "Mail - Acme Mail"],
    ["/inbox/support%40example.com/p1", "Inbox - Acme Mail"],
    ["/?open=c1&popout=1", "Message - Acme Mail"],
    ["/templates/saved-replies", "Saved replies - Acme Mail"],
    ["/nope", "Page not found - Acme Mail"],
    ["/templates/a/b/c", "Page not found - Acme Mail"],
    ["/invite", "Page not found - Acme Mail"],
  ])("names %s, without an address", async (path, title) => {
    auth.session = { user: { id: "u1", role: "member" } };
    open(path);
    await waitFor(() => expect(document.title).toBe(title));
  });

  it("is right in the Gmail layout too", async () => {
    localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ uiTheme: "gmail" }),
    );
    auth.session = { user: { id: "u1", role: "member" } };
    open("/templates/a/b/c");
    await waitFor(() =>
      expect(document.title).toBe("Page not found - Acme Mail"),
    );
  });
});
