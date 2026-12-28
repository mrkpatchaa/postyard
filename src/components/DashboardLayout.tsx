import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import PortalShell from "@/components/shell/PortalShell";
import SendingPausedBanner from "@/components/SendingPausedBanner";
import ComposeFab from "@/components/ComposeFab";
import ComposeModal, {
  focusCompose,
  type ComposePrefill,
} from "@/pages/ComposeModal";
import { useBranding } from "@/lib/branding";
import { WebMcpBridgeProvider } from "@/webmcp/bridge";
import { WebMcpTools } from "@/webmcp/registerTools";
import AgentPanel from "@/components/AgentPanel";
import { AgentContextProvider } from "@/agent/AgentContext";
import { coverPage, pageIsBlocked, trayIsOpen } from "@/agent/cover-page";
import { guardRowActions } from "@/lib/row-actions-guard";
import { AgentPanelContext } from "@/agent/AgentPanelToggle";
import { useUiTheme } from "@/lib/preferences";
import { useMediaQuery } from "@/lib/use-media-query";

const AGENT_PANEL_STORAGE_KEY = "saasmail.agentPanelOpen";

function initialAgentPanelOpen(): boolean {
  try {
    return window.localStorage.getItem(AGENT_PANEL_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

const GmailShell = lazy(() => import("@/themes/gmail/GmailShell"));
const OutlookShell = lazy(() => import("@/themes/outlook/OutlookShell"));

export default function DashboardLayout() {
  const navigate = useNavigate();
  const { webmcpEnabled } = useBranding();
  const [composeOpen, setComposeOpen] = useState(false);
  // Below 1024px the panel lies over the page: it never opens by itself there,
  // and closes when the reader goes to another page. It is then only hidden
  // ("kept"), so that unsent text, the open session and a running answer stay.
  const agentOverlay = useMediaQuery("(max-width: 1023.98px)");
  const [agent, setAgent] = useState<"closed" | "open" | "kept">(() =>
    !agentOverlay && initialAgentPanelOpen() ? "open" : "closed",
  );
  const agentOpen = agent === "open";
  const { pathname, key: locationKey } = useLocation();
  const [composeContextKey, setComposeContextKey] = useState("compose");
  // Optional seed values for the compose drawer — populated when the user
  // opts into the "full compose" flow from inside a chat thread.
  const [composePrefill, setComposePrefill] = useState<ComposePrefill | null>(
    null,
  );
  const ui = useUiTheme();

  const agentOverlayRef = useRef(agentOverlay);
  agentOverlayRef.current = agentOverlay;
  const agentOpenRef = useRef(agentOpen);
  agentOpenRef.current = agentOpen;
  const closeAgent = useCallback(
    () =>
      setAgent((now) =>
        now !== "open" ? now : agentOverlayRef.current ? "kept" : "closed",
      ),
    [],
  );
  const openSlot = useRef<string | null>(null);
  openSlot.current = composeOpen ? composeContextKey : null;
  const openCompose = useCallback(
    (prefill?: ComposePrefill, contextKey?: string) => {
      // Every way to a new message ends here, also the command palette's.
      const covered = agentOverlayRef.current && agentOpenRef.current;
      // At once: behind the panel nothing takes the focus.
      if (covered) flushSync(closeAgent);
      // "New message" while one is being written goes back to that one.
      const open = openSlot.current;
      if (open && !prefill && (contextKey ?? open) === open)
        return focusCompose();
      setComposePrefill(prefill ?? null);
      setComposeContextKey(contextKey ?? "compose");
      setComposeOpen(true);
    },
    [closeAgent],
  );
  const toggleAgent = useCallback(
    () => (agentOpenRef.current ? closeAgent() : setAgent("open")),
    [closeAgent],
  );
  useEffect(() => {
    if (agentOverlayRef.current) closeAgent();
  }, [locationKey, closeAgent]);

  useEffect(guardRowActions, []);

  const agentRoot = useRef<HTMLDivElement>(null);
  const agentCovers = agentOverlay && agentOpen;
  const wasOverlay = useRef(agentOverlay);
  useEffect(() => {
    const narrowed = agentOverlay && !wasOverlay.current;
    wasOverlay.current = agentOverlay;
    if (!agentCovers || !agentRoot.current) return;
    // The screen got narrower under an open window. A dialog and the panel
    // would each block the other, with no way out, and a message that is being
    // written would lose the focus.
    if (pageIsBlocked() || (narrowed && trayIsOpen())) return closeAgent();
    const uncover = coverPage(agentRoot.current, closeAgent);
    return () => uncover(!agentOpenRef.current);
  }, [agentOverlay, agentCovers, closeAgent]);

  useEffect(() => {
    if (agentOverlay) return;
    try {
      window.localStorage.setItem(AGENT_PANEL_STORAGE_KEY, String(agentOpen));
    } catch {
      // Storage can be unavailable in private browsing or embedded contexts.
    }
  }, [agentOpen, agentOverlay]);

  useEffect(() => {
    function handleAgentShortcut(event: KeyboardEvent) {
      if (event.isComposing) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
        return;
      }
      if (event.key.toLowerCase() !== "j") return;
      event.preventDefault();
      // A dialog that blocks the page would also block a panel over the page.
      if (agentOverlayRef.current && !agentOpenRef.current && pageIsBlocked())
        return;
      toggleAgent();
    }
    window.addEventListener("keydown", handleAgentShortcut);
    return () => window.removeEventListener("keydown", handleAgentShortcut);
  }, [toggleAgent]);

  const agentToggle = useMemo(
    () => ({ open: agentOpen, toggle: toggleAgent }),
    [agentOpen, toggleAgent],
  );

  const closeCompose = useCallback(() => {
    setComposeOpen(false);
    setComposePrefill(null);
    setComposeContextKey("compose");
  }, []);

  return (
    <WebMcpBridgeProvider navigate={navigate} openCompose={openCompose}>
      <AgentContextProvider>
        <AgentPanelContext.Provider value={agentToggle}>
          {webmcpEnabled && <WebMcpTools />}
          {/* The agent panel and the sending-paused banner sit outside the
            layout switch, so every layout keeps them. */}
          <div className="flex h-dvh flex-col overflow-hidden">
            <SendingPausedBanner />
            <div className="flex min-h-0 flex-1">
              <div className="dash-shell min-w-0 flex-1">
                {ui === "default" ? (
                  <PortalShell onCompose={() => openCompose()}>
                    <Outlet context={{ onCompose: openCompose }} />
                  </PortalShell>
                ) : (
                  <Suspense fallback={null}>
                    {(() => {
                      const Shell = ui === "gmail" ? GmailShell : OutlookShell;
                      return (
                        <Shell onCompose={openCompose}>
                          <Outlet context={{ onCompose: openCompose }} />
                        </Shell>
                      );
                    })()}
                  </Suspense>
                )}
              </div>
              {agent !== "closed" && (
                <div
                  ref={agentRoot}
                  className="contents"
                  style={agentOpen ? undefined : { visibility: "hidden" }}
                >
                  {agentCovers && (
                    <div
                      data-testid="agent-scrim"
                      className="fixed inset-0 z-[45] bg-[var(--chrome-scrim)]"
                      onClick={closeAgent}
                    />
                  )}
                  <AgentPanel
                    place={
                      !agentOpen ? "hidden" : agentOverlay ? "over" : "beside"
                    }
                    onClose={closeAgent}
                    onOpenCompose={openCompose}
                  />
                </div>
              )}
            </div>
          </div>

          {ui === "default" && /^\/(inbox|mail)?(\/|$)/.test(pathname) && (
            <ComposeFab onClick={() => openCompose()} />
          )}

          <ComposeModal
            open={composeOpen}
            onClose={closeCompose}
            prefill={composePrefill}
            contextKey={composeContextKey}
            onReopen={openCompose}
          />
        </AgentPanelContext.Provider>
      </AgentContextProvider>
    </WebMcpBridgeProvider>
  );
}
