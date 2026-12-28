import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveDraft } from "@/lib/api";
import { showToast } from "@/lib/toast";
import ComposeForm from "@/themes/outlook/ComposeForm";
import { OutlookProvider, useGo, useOutlook } from "@/themes/outlook/context";
import { useOutlookMail } from "@/themes/outlook/useOutlookMail";

/**
 * Each way out of the new-mail form is its Close button: it says where the text
 * is, and the page stays when the text could be kept nowhere.
 */
vi.mock("@/lib/api", async (original) => ({
  ...(await original<object>()),
  fetchDraft: vi.fn(async () => null),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(async () => true),
  publishDraft: vi.fn(async () => {}),
  fetchDraftList: vi.fn(async () => ({ drafts: [] })),
  fetchStats: vi.fn(async () => ({
    recipients: ["support@acme.dev"],
    senderIdentities: [],
  })),
  fetchTemplates: vi.fn(async () => []),
  fetchGroupedPeople: vi.fn(async () => ({ data: [], total: 0 })),
  fetchPerson: vi.fn(() => new Promise(() => {})),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } } }),
}));
vi.mock("@/lib/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/preferences", () => ({
  usePreferences: () => ({ setPreferences: async () => {} }),
  useLayoutSettings: () => [{}, () => {}],
}));
vi.mock("@/lib/default-layout-settings", () => ({
  useCommonSettings: () => [{ undoSendSeconds: 30 }, () => {}],
}));
vi.mock("@/themes/outlook/sendUndo", () => ({
  useUndoSendSetting: () => [{ undoSendSeconds: 30 }, () => {}],
}));
vi.mock("@/components/TiptapEditor", () => ({
  default: ({
    content,
    onUpdate,
  }: {
    content: string;
    onUpdate: (html: string, text: string) => void;
  }) => (
    <textarea
      data-testid="editor"
      value={content}
      onChange={(e) => onUpdate(`<p>${e.target.value}</p>`, e.target.value)}
    />
  ),
}));

let mail: ReturnType<typeof useOutlookMail>;
let o: ReturnType<typeof useOutlook>;
let at = "";
let go: (to: string) => void;
function Mail() {
  o = useOutlook();
  mail = useOutlookMail();
  go = useGo();
  const { pathname, search } = useLocation();
  at = pathname + search;
  return o.compose ? (
    <ComposeForm
      key={o.compose.id}
      variant="pane"
      prefill={o.compose.prefill}
      onClose={o.closeCompose}
      onReopen={o.openCompose}
      registerLeave={o.registerLeave}
    />
  ) : null;
}

const pass = () => act(() => vi.advanceTimersByTimeAsync(50));
beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  vi.mocked(showToast).mockReset();
  vi.mocked(saveDraft)
    .mockReset()
    .mockImplementation(async (input) => ({ ...input }) as never);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const row = { type: "person", id: "p1", email: "a@b.co" };
it.each([
  ["a row", () => mail.openItem(row as never), "open=person"],
  ["a folder", () => mail.goFolder({ folder: "sent" }), "folder=sent"],
  ["a search", () => mail.setQuery("invoice"), "q=invoice"],
  ["another page", () => go("/templates"), "/templates"],
])("%s closes the form as Close does", async (_, go, where) => {
  render(
    <MemoryRouter>
      <OutlookProvider onTrayCompose={() => {}}>
        <Mail />
      </OutlookProvider>
    </MemoryRouter>,
  );
  await pass();
  act(() => o.openCompose(null));
  await pass();
  fireEvent.change(screen.getByTestId("editor"), {
    target: { value: "only here" },
  });

  // Nothing can keep it: the page stays, and says so.
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  vi.mocked(saveDraft).mockRejectedValue(new Error("offline"));
  act(go);
  await pass();
  expect((screen.getByTestId("editor") as HTMLTextAreaElement).value).toBe(
    "<p>only here</p>",
  );
  expect(screen.getByRole("alert").textContent).toMatch(/could not be saved/);
  expect(at).not.toContain(where);

  full.mockRestore();
  vi.mocked(saveDraft).mockImplementation(
    async (input) => ({ ...input }) as never,
  );
  act(go);
  await pass();
  expect(screen.queryByTestId("editor")).toBeNull();
  expect(at).toContain(where);
  expect(showToast).toHaveBeenCalledWith(
    expect.objectContaining({ message: "Draft saved." }),
  );
});

it("the browser's Back says where the text is", async () => {
  const page = render(
    <MemoryRouter>
      <OutlookProvider onTrayCompose={() => {}}>
        <Mail />
      </OutlookProvider>
    </MemoryRouter>,
  );
  await pass();
  act(() => o.openCompose(null));
  await pass();
  fireEvent.change(screen.getByTestId("editor"), { target: { value: "x" } });
  page.unmount();
  await pass();
  expect(showToast).toHaveBeenCalledWith(
    expect.objectContaining({ message: "Your unsent text is in Drafts." }),
  );
});
