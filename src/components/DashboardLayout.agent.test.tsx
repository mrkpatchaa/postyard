import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Link, MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import DashboardLayout from "@/components/DashboardLayout";

// Each layout's shell renders the shared toggle in its global actions; the
// stand-in shell here renders just that and the page.
vi.mock("@/components/shell/PortalShell", async () => {
  const { AgentToggleButton } = await import("@/agent/AgentPanelToggle");
  return {
    default: ({ children }: { children: React.ReactNode }) => (
      <div>
        <AgentToggleButton>Agent</AgentToggleButton>
        {children}
      </div>
    ),
  };
});
vi.mock("@/lib/preferences", () => ({ useUiTheme: () => "default" }));
vi.mock("@/components/SendingPausedBanner", () => ({ default: () => null }));
vi.mock("@/components/ComposeFab", () => ({ default: () => null }));
vi.mock("@/pages/ComposeModal", () => ({ default: () => null }));
vi.mock("@/webmcp/registerTools", () => ({
  WebMcpTools: () => null,
}));
vi.mock("@/lib/branding", () => ({
  useBranding: () => ({ webmcpEnabled: false }),
}));
vi.mock("@/components/AgentPanel", () => ({
  default: ({ onClose }: { onClose: () => void; onOpenCompose: unknown }) => (
    <aside data-testid="agent-panel">
      <textarea aria-label="Message the mail agent" />
      <button onClick={onClose}>Close</button>
    </aside>
  ),
}));

function Page() {
  return (
    <>
      <Link to="/lists">Lists</Link>
      <Outlet />
    </>
  );
}

function renderLayout() {
  return render(
    <MemoryRouter initialEntries={["/mail"]}>
      <Routes>
        <Route element={<DashboardLayout />}>
          <Route path="/mail" element={<Page />} />
          <Route path="/lists" element={<Page />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("DashboardLayout agent panel", () => {
  it("toggles from the shell's agent button and persists open state", () => {
    renderLayout();

    expect(screen.queryByTestId("agent-panel")).toBeNull();
    const toggle = screen.getByRole("button", { name: /Toggle mail agent/ });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getByTestId("agent-panel")).toBeTruthy();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(window.localStorage.getItem("saasmail.agentPanelOpen")).toBe("true");

    fireEvent.click(screen.getByText("Close"));
    expect(screen.queryByTestId("agent-panel")).toBeNull();
  });

  it("toggles with Mod+J, prevents default, and ignores IME composition", () => {
    renderLayout();

    const event = new KeyboardEvent("keydown", {
      key: "j",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(window, event);
    expect(event.defaultPrevented).toBe(true);
    expect(screen.getByTestId("agent-panel")).toBeTruthy();

    const composing = new KeyboardEvent("keydown", {
      key: "j",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composing, "isComposing", { value: true });
    fireEvent(window, composing);
    expect(screen.getByTestId("agent-panel")).toBeTruthy();
  });

  it("on a narrow screen it neither opens by itself nor stays on the next page", () => {
    window.localStorage.setItem("saasmail.agentPanelOpen", "true");
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 1023.98px)",
      addEventListener() {},
      removeEventListener() {},
    }));
    try {
      renderLayout();
      expect(screen.queryByTestId("agent-panel")).toBeNull();

      fireEvent.click(
        screen.getByRole("button", { name: /Toggle mail agent/ }),
      );
      expect(screen.getByTestId("agent-panel")).toBeTruthy();
      const box = screen.getByLabelText("Message the mail agent");
      fireEvent.change(box, { target: { value: "not sent yet" } });
      fireEvent.click(screen.getByText("Lists"));
      // Out of reach, with its chat and the text in it still there.
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(screen.getByLabelText("Message the mail agent")).toBe(box);
      expect((box as HTMLTextAreaElement).value).toBe("not sent yet");
      // The choice made on a wide screen is kept for that screen.
      expect(window.localStorage.getItem("saasmail.agentPanelOpen")).toBe(
        "true",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
