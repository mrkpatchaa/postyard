import {
  BrowserRouter,
  Route,
  Navigate,
  Outlet,
  createRoutesFromElements,
  matchRoutes,
  useLocation,
  useNavigate,
  useRoutes,
} from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrandingProvider, useBranding } from "@/lib/branding";
import { PreferencesProvider } from "@/lib/preferences";
import { useSession } from "@/lib/auth-client";
import { inboxTitle, usePageTitle } from "@/lib/page-title";
import { fetchPasskeyStatus } from "@/lib/api";
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import LoginPage from "@/pages/LoginPage";
import ConsentPage from "@/pages/ConsentPage";
import OnboardingPage from "@/pages/OnboardingPage";
import MailPage from "@/pages/MailPage";
import CasesPage from "@/pages/CasesPage";
import Toaster from "@/components/Toaster";
import DefaultHomeRoute from "@/components/DefaultHomeRoute";
import { ThemedInbox } from "@/themes";
import TemplatesPage from "@/pages/TemplatesPage";
import SavedRepliesPage from "@/pages/SavedRepliesPage";
import TemplateEditorPage from "@/pages/TemplateEditorPage";
import SetupPasskeyPage from "@/pages/SetupPasskeyPage";
import InviteAcceptPage from "@/pages/InviteAcceptPage";
import AdminUsersPage from "@/pages/AdminUsersPage";
import SuppressionsPage from "@/pages/SuppressionsPage";
import ApiKeysPage from "@/pages/ApiKeysPage";
import DashboardLayout from "@/components/DashboardLayout";
import PublicLayout from "@/components/PublicLayout";
import TermsPage from "@/pages/TermsPage";
import PrivacyPage from "@/pages/PrivacyPage";
import SequencesPage from "@/pages/SequencesPage";
import SequenceDetailPage from "@/pages/SequenceDetailPage";
import SequenceEditorPage from "@/pages/SequenceEditorPage";
import InboxesPage from "./pages/InboxesPage";
import SettingsPage from "@/pages/SettingsPage";
import MessageLinkPage from "@/pages/MessageLinkPage";
import NotFoundPage from "@/pages/NotFoundPage";
import UnsubscribePage from "@/pages/UnsubscribePage";
import BlocklistPage from "@/pages/BlocklistPage";
import OutboxPage from "@/pages/OutboxPage";
import ListsPage from "@/pages/ListsPage";
import ListDetailPage from "@/pages/ListDetailPage";
import CampaignsPage from "@/pages/CampaignsPage";
import CampaignDetailPage from "@/pages/CampaignDetailPage";
import ContactPrivacyPage from "@/pages/ContactPrivacyPage";
import AutomationsPage from "@/pages/AutomationsPage";
import AdminAuditPage from "@/pages/AdminAuditPage";

const queryClient = new QueryClient();

/**
 * `lastUser` is the last person seen signed in since the page was loaded. The
 * address and what was read for them are theirs: another tab can change who
 * is signed in, with or without a sign-out in between.
 */
function AuthGuard({ lastUser }: { lastUser: RefObject<string | null> }) {
  const { data: session, isPending } = useSession();
  const { passkeyRequired, loaded: brandingLoaded } = useBranding();
  const [passkey, setPasskey] = useState<{ of: string; has: boolean }>();
  const { pathname, search, hash, state } = useLocation();
  const userId = session?.user.id;
  const hasPasskey = passkey?.of === userId ? passkey?.has : undefined;
  const isOthersPage =
    !!userId &&
    !!lastUser.current &&
    lastUser.current !== userId &&
    // Set below: this address was opened for them.
    (state as { openedFor?: string } | null)?.openedFor !== userId;

  useEffect(() => {
    if (userId && !isOthersPage) lastUser.current = userId;
  }, [userId, isOthersPage, lastUser]);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    const answer = (has: boolean) => {
      if (!cancelled) setPasskey({ of: userId, has });
    };
    fetchPasskeyStatus()
      .then((res) => answer(res.hasPasskey))
      .catch(() => answer(false));
    return () => {
      cancelled = true;
    };
  }, [userId]);

  if (isOthersPage) {
    return <Navigate to="/" replace state={{ openedFor: userId }} />;
  }

  if (
    isPending ||
    (session && hasPasskey === undefined) ||
    (session && !brandingLoaded)
  ) {
    return (
      <div
        className="pt-auth items-center justify-center"
        aria-busy="true"
        aria-label="Loading"
      >
        <span className="h-5 w-5 animate-spin rounded-full border-2 border-chrome-line border-t-chrome-accent" />
      </div>
    );
  }

  if (!session) {
    // Someone who was signed in here and signed out starts afresh: the next
    // person to sign in must not land on their page.
    const from = lastUser.current ? undefined : pathname + search + hash;
    return <Navigate to="/login" replace state={{ from }} />;
  }

  // Passkey enforcement is gated by the server (demo/dev deploys disable it).
  // `passkeyRequired` reflects the backend's runtime decision so frontend and
  // backend always agree.
  if (!hasPasskey && passkeyRequired) {
    return <Navigate to="/setup-passkey" replace />;
  }

  // What is written in a page is not the next person's either.
  return <Outlet key={session.user.id} />;
}

/**
 * Listens for `saasmail.notificationclick` messages posted by the service
 * worker (public/sw.js) when a user clicks a Web Push notification while a
 * tab is already open. The SW focuses the tab and posts the target URL; we
 * complete the deep link by performing a client-side navigation here.
 */
function AdminGuard() {
  const { data: session, isPending } = useSession();

  if (isPending) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-text-tertiary">
        Loading…
      </div>
    );
  }

  if (session?.user?.role !== "admin") {
    return <Navigate to="/" replace />;
  }

  return <Outlet />;
}

function NotificationClickListener() {
  const navigate = useNavigate();
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
      return;
    function onMessage(e: MessageEvent) {
      const data = e.data;
      if (
        data &&
        data.type === "saasmail.notificationclick" &&
        typeof data.url === "string"
      ) {
        navigate(data.url);
      }
    }
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", onMessage);
    };
  }, [navigate]);
  return null;
}

/** `<Routes>`, and the title of the page that matched, from its `handle`. */
function TitledRoutes({ children }: { children: ReactNode }) {
  const routes = createRoutesFromElements(children);
  const location = useLocation();
  const page = matchRoutes(routes, location)?.at(-1)?.route;
  usePageTitle(page?.handle, location.search);
  return useRoutes(routes);
}

function App() {
  const lastUser = useRef<string | null>(null);
  return (
    <BrandingProvider>
      <PreferencesProvider>
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <NotificationClickListener />
            <Toaster />
            <TitledRoutes>
              {/* Public routes — shared dark backdrop + footer shell */}
              <Route element={<PublicLayout />}>
                <Route path="/login" handle="Sign in" element={<LoginPage />} />
                {/* OAuth consent. Not behind AuthGuard: the provider redirects
                  to /login first when there is no session, then back here. */}
                <Route
                  path="/consent"
                  handle="Authorize access"
                  element={<ConsentPage />}
                />
                <Route
                  path="/onboarding"
                  handle="Setup"
                  element={<OnboardingPage />}
                />
                <Route
                  path="/invite/:token"
                  handle="Invitation"
                  element={<InviteAcceptPage />}
                />
                <Route
                  path="/setup-passkey"
                  handle="Register a passkey"
                  element={<SetupPasskeyPage />}
                />
              </Route>

              {/* Public legal pages — light readable layout, no auth */}
              <Route path="/terms" handle="Terms" element={<TermsPage />} />
              <Route
                path="/privacy"
                handle="Privacy"
                element={<PrivacyPage />}
              />

              {/* Public unsubscribe landing — token-authenticated, no session.
                Lives outside AuthGuard so recipients (who are never logged in)
                can land here from email links. See worker/src/routers/
                unsubscribe-router.ts for the API. */}
              <Route
                path="/unsubscribe"
                handle="Unsubscribe"
                element={<UnsubscribePage />}
              />

              {/* Authenticated routes with shared layout */}
              <Route element={<AuthGuard lastUser={lastUser} />}>
                <Route element={<DashboardLayout />}>
                  <Route
                    path="/admin/users"
                    handle="Users"
                    element={<AdminUsersPage />}
                  />
                  <Route
                    path="/admin/suppressions"
                    handle="Suppressions"
                    element={<SuppressionsPage />}
                  />
                  <Route
                    path="/templates"
                    handle="Templates"
                    element={<TemplatesPage />}
                  />
                  <Route
                    path="/templates/saved-replies"
                    handle="Saved replies"
                    element={<SavedRepliesPage />}
                  />
                  <Route
                    path="/templates/new"
                    handle="Templates"
                    element={<TemplateEditorPage />}
                  />
                  <Route
                    path="/templates/:slug/edit"
                    handle="Templates"
                    element={<TemplateEditorPage />}
                  />
                  <Route
                    path="/sequences"
                    handle="Sequences"
                    element={<SequencesPage />}
                  />
                  <Route
                    path="/sequences/new"
                    handle="Sequences"
                    element={<SequenceEditorPage />}
                  />
                  <Route
                    path="/sequences/:id/edit"
                    handle="Sequences"
                    element={<SequenceEditorPage />}
                  />
                  <Route
                    path="/sequences/:id"
                    handle="Sequences"
                    element={<SequenceDetailPage />}
                  />
                  <Route
                    path="/admin/contacts"
                    handle="Contact data"
                    element={<ContactPrivacyPage />}
                  />
                  <Route path="/lists" handle="Lists" element={<ListsPage />} />
                  <Route
                    path="/lists/:id"
                    handle="Lists"
                    element={<ListDetailPage />}
                  />
                  <Route
                    path="/campaigns"
                    handle="Campaigns"
                    element={<CampaignsPage />}
                  />
                  <Route
                    path="/campaigns/:id"
                    handle="Campaigns"
                    element={<CampaignDetailPage />}
                  />
                  <Route
                    path="/api-keys"
                    handle="API keys"
                    element={<ApiKeysPage />}
                  />
                  <Route
                    path="/inboxes"
                    handle="Inboxes"
                    element={<InboxesPage />}
                  />
                  <Route element={<AdminGuard />}>
                    <Route
                      path="/automations"
                      handle="Automations"
                      element={<AutomationsPage />}
                    />
                    <Route
                      path="/admin/audit"
                      handle="Audit log"
                      element={<AdminAuditPage />}
                    />
                  </Route>
                  <Route
                    path="/settings"
                    handle="Settings"
                    element={<SettingsPage />}
                  />
                  <Route
                    path="/blocklist"
                    handle="Blocklist"
                    element={<BlocklistPage />}
                  />
                  <Route
                    path="/outbox"
                    handle="Outbox"
                    element={<OutboxPage />}
                  />
                  <Route
                    path="/"
                    handle={inboxTitle}
                    element={<DefaultHomeRoute />}
                  />
                  <Route path="/cases" handle="Cases" element={<CasesPage />} />
                  <Route
                    path="/cases/:id"
                    handle="Cases"
                    element={<CasesPage />}
                  />
                  <Route path="/mail" handle="Mail" element={<MailPage />} />
                  <Route
                    path="/mail/:inbox/f/:mailboxId"
                    handle="Mail"
                    element={<MailPage />}
                  />
                  <Route
                    path="/mail/:inbox/:folder"
                    handle="Mail"
                    element={<MailPage />}
                  />
                  {/* Deep link from Web Push notifications — see
                    worker/src/do/notifications.ts where data.url is set. */}
                  <Route
                    path="/inbox/:inbox/:personId"
                    handle={inboxTitle}
                    element={<ThemedInbox />}
                  />
                  {/* Shareable link to a specific message — resolves the
                    email's person/inbox and forwards to the route above
                    with a `#m=<id>` hash for scroll/flash. */}
                  <Route
                    path="/m/:emailId"
                    handle="Message"
                    element={<MessageLinkPage />}
                  />
                  <Route
                    path="*"
                    handle="Page not found"
                    element={<NotFoundPage />}
                  />
                </Route>
              </Route>
            </TitledRoutes>
          </BrowserRouter>
        </QueryClientProvider>
      </PreferencesProvider>
    </BrandingProvider>
  );
}

export default App;
