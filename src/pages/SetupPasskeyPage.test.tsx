import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, it, vi } from "vitest";
import SetupPasskeyPage from "@/pages/SetupPasskeyPage";

const signOut = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({ authClient: {}, signOut }));

it.each([
  ["refused", () => Promise.resolve({ error: { message: "nope" } })],
  ["lost", () => Promise.reject(new TypeError("offline"))],
])("stays when the sign-out is %s, and leaves once it works", async (_, no) => {
  signOut.mockImplementationOnce(no);
  render(
    <MemoryRouter initialEntries={["/setup-passkey"]}>
      <Routes>
        <Route path="/setup-passkey" element={<SetupPasskeyPage />} />
        <Route path="/login" element={<p>sign-in page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const button = screen.getByRole("button", { name: "Sign out" });
  fireEvent.click(button);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Signing out failed. Try again.",
  );

  signOut.mockResolvedValueOnce({ error: null });
  await waitFor(() => expect(button).toHaveProperty("disabled", false));
  fireEvent.click(button);
  expect(await screen.findByText("sign-in page")).toBeTruthy();
});
