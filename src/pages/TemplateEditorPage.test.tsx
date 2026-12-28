import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  createTemplate: vi.fn(),
  fetchStats: vi.fn(),
  fetchTemplate: vi.fn(),
  updateTemplate: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  ...api,
}));
const user = vi.hoisted(() => ({ id: "u1", role: "admin" }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user } }),
}));

import { ApiError } from "@/lib/api";
import TemplateEditorPage from "@/pages/TemplateEditorPage";

function template(slug: string, name: string) {
  return {
    id: slug,
    slug,
    name,
    subject: `Subject of ${name}`,
    bodyHtml: `<p>${name}</p>`,
    format: "html",
    bodyJson: null,
    fromAddress: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

const serverError = () => new ApiError("API error: 500", 500, null);
const saveButton = () => screen.queryByRole("button", { name: "Save changes" });

function renderPage(path = "/templates/a/edit") {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Link to="/templates/b/edit">Open B</Link>
      <Routes>
        <Route path="/templates/:slug/edit" element={<TemplateEditorPage />} />
        <Route path="/templates/new" element={<TemplateEditorPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  user.role = "admin";
  api.fetchStats.mockResolvedValue({ recipients: ["support@e2e.test"] });
});

it("offers no Save for a template that failed to load, and loads it again", async () => {
  api.fetchTemplate
    .mockRejectedValueOnce(serverError())
    .mockResolvedValueOnce(template("a", "Welcome"));
  renderPage();

  await screen.findByRole("alert");
  expect(saveButton()).toBeNull();
  expect(screen.queryByLabelText(/^Name/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));

  await waitFor(() =>
    expect(screen.getByLabelText(/^Name/)).toHaveProperty("value", "Welcome"),
  );
  expect(saveButton()).not.toBeNull();
  expect(api.updateTemplate).not.toHaveBeenCalled();
});

it("never leaves one template's form open over another that failed to load", async () => {
  api.fetchTemplate.mockImplementation((slug: string) =>
    slug === "a"
      ? Promise.resolve(template("a", "Welcome"))
      : Promise.reject(serverError()),
  );
  renderPage();
  await waitFor(() =>
    expect(screen.getByLabelText(/^Name/)).toHaveProperty("value", "Welcome"),
  );

  fireEvent.click(screen.getByRole("link", { name: "Open B" }));

  await screen.findByRole("alert");
  expect(saveButton()).toBeNull();
  expect(screen.queryByDisplayValue("Welcome")).toBeNull();
  expect(api.updateTemplate).not.toHaveBeenCalled();
});

it("ignores a late answer for a template the user has left", async () => {
  let answerA!: (t: ReturnType<typeof template>) => void;
  api.fetchTemplate.mockImplementation((slug: string) =>
    slug === "a"
      ? new Promise((resolve) => (answerA = resolve))
      : Promise.resolve(template("b", "Reminder")),
  );
  api.updateTemplate.mockResolvedValue(template("b", "Reminder"));
  renderPage();
  fireEvent.click(screen.getByRole("link", { name: "Open B" }));
  await waitFor(() =>
    expect(screen.getByLabelText(/^Name/)).toHaveProperty("value", "Reminder"),
  );

  await act(async () => answerA(template("a", "Welcome")));

  fireEvent.click(saveButton()!);
  await waitFor(() => expect(api.updateTemplate).toHaveBeenCalledTimes(1));
  expect(api.updateTemplate).toHaveBeenCalledWith("b", {
    name: "Reminder",
    subject: "Subject of Reminder",
    bodyHtml: "<p>Reminder</p>",
  });
});

it("leaves the inbox out of a save when the inboxes failed to load", async () => {
  api.fetchStats.mockRejectedValue(serverError());
  api.fetchTemplate.mockResolvedValue({
    ...template("a", "Welcome"),
    fromAddress: "support@e2e.test",
  });
  api.updateTemplate.mockResolvedValue(template("a", "Welcome"));
  renderPage();

  await screen.findByText("Couldn't load your inboxes.");
  expect(screen.getByLabelText(/^Inbox/)).toHaveProperty(
    "value",
    "support@e2e.test",
  );
  fireEvent.click(saveButton()!);

  await waitFor(() => expect(api.updateTemplate).toHaveBeenCalledTimes(1));
  expect(api.updateTemplate.mock.calls[0][1]).not.toHaveProperty("fromAddress");
});

it.each(["/templates/new", "/templates/new?format=block"])(
  "opens %s for a member only once an inbox to save in is known",
  async (path) => {
    user.role = "member";
    let answer!: (stats: { recipients: string[] }) => void;
    api.fetchStats
      .mockRejectedValueOnce(serverError())
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    renderPage(path);

    expect(screen.queryByLabelText(/^Name/)).toBeNull();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Couldn't load your inboxes.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.queryByLabelText(/^Name/)).toBeNull();

    await act(async () => answer({ recipients: ["support@e2e.test"] }));
    expect(await screen.findByLabelText(/^Name/)).toBeTruthy();
  },
);

it("offers a member without an inbox no form", async () => {
  user.role = "member";
  api.fetchStats.mockResolvedValue({ recipients: [] });
  renderPage("/templates/new?format=block");
  expect((await screen.findByRole("alert")).textContent).toContain(
    "You need an inbox to create a template.",
  );
  expect(screen.queryByLabelText(/^Name/)).toBeNull();
});

it("takes no typing while a save runs, and gives the form back if it fails", async () => {
  api.fetchTemplate.mockResolvedValue(template("a", "Welcome"));
  let fail = (_: Error) => {};
  api.updateTemplate.mockReturnValue(
    new Promise((_, reject) => (fail = reject)),
  );
  renderPage();
  const name = await screen.findByLabelText(/^Name/);
  fireEvent.click(saveButton()!);
  expect(name.closest("[inert]")).not.toBeNull();

  await act(async () => fail(serverError()));
  expect(name.closest("[inert]")).toBeNull();
});
