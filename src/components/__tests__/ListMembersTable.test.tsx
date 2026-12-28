import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ListMembersTable from "@/components/ListMembersTable";

const LIMIT_TEXT = "List has reached the 10000 member limit";

/** Answers the member list empty, an upload with a job, an add with a 422. */
function mockServer() {
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") {
        return Response.json({ items: [], nextCursor: null });
      }
      return String(input).endsWith("/import")
        ? Response.json({ jobId: "job-1" }, { status: 202 })
        : Response.json({ error: LIMIT_TEXT }, { status: 422 });
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("ListMembersTable", () => {
  it("sends the chosen file itself as text/csv, not as a form", async () => {
    const fetchMock = mockServer();
    const { container } = render(<ListMembersTable listId="list-1" />);
    await screen.findByText("No members here yet.");

    const file = new File(["email\na@example.com\n"], "members.csv", {
      type: "application/vnd.ms-excel",
    });
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    });
    await screen.findByText(/Import running/);

    const [url, init] = fetchMock.mock.calls.find(
      ([, options]) => options?.method === "POST",
    )!;
    expect(url).toBe("/api/lists/list-1/members/import");
    expect(init!.body).toBe(file);
    expect(new Headers(init!.headers).get("Content-Type")).toBe("text/csv");
  });

  it("shows the server's reason for a refused address", async () => {
    mockServer();
    render(<ListMembersTable listId="list-1" />);
    await screen.findByText("No members here yet.");

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const email = screen.getByPlaceholderText("subscriber@example.com");
    fireEvent.change(email, { target: { value: "new@example.com" } });
    fireEvent.submit(email.closest("form")!);

    await waitFor(() => expect(screen.getByText(LIMIT_TEXT)).toBeTruthy());
  });

  it("uses its own words when the server cannot be reached", async () => {
    const fetchMock = mockServer();
    render(<ListMembersTable listId="list-1" />);
    await screen.findByText("No members here yet.");

    // What a browser throws when it is offline.
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const email = screen.getByPlaceholderText("subscriber@example.com");
    fireEvent.change(email, { target: { value: "new@example.com" } });
    fireEvent.submit(email.closest("form")!);

    await screen.findByText("Could not add that address.");
  });
});
