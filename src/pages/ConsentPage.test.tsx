import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import ConsentPage from "@/pages/ConsentPage";

vi.mock("@/lib/auth-client", () => ({
  authClient: { $fetch: async () => ({ data: { name: "Example app" } }) },
}));

it("says what every app sees and what each permission includes", async () => {
  render(
    <MemoryRouter
      initialEntries={[
        "/consent?client_id=c1&scope=email:read+email:send+email:manage",
      ]}
    >
      <ConsentPage />
    </MemoryRouter>,
  );
  await screen.findByText("Example app");
  screen.getByText(/every connected app sees your name.*role.*inboxes/i);
  const [read, send, manage] = screen
    .getAllByRole("listitem")
    .map((item) => item.textContent);
  expect(read).toMatch(/test mail.*contacts.*automation rules/);
  // No tool reads a template.
  expect(read).not.toMatch(/template/);
  expect(send).toMatch(/replies.*templates.*sequences.*support case/);
  expect(manage).toMatch(/archive.*spam.*trash.*delete.*everyone/i);
});
