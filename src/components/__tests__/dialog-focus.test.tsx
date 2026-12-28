import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

/** A page with a window; `Remove` takes away the button that opened it. */
function Page({ heading }: { heading?: string }) {
  const [open, setOpen] = useState(false);
  const [removed, setRemoved] = useState(false);
  return (
    <main id="pt-main" tabIndex={-1}>
      {heading && <h1>{heading}</h1>}
      <input aria-label="Search" />
      {!removed && (
        <button type="button" onClick={() => setOpen(true)}>
          Open
        </button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Window</DialogTitle>
          <DialogDescription>About it</DialogDescription>
          <button type="button" onClick={() => setRemoved(true)}>
            Remove
          </button>
        </DialogContent>
      </Dialog>
    </main>
  );
}

describe("Dialog: where the focus goes when it closes", () => {
  /** Opens and closes the window, from a page where a field has the focus. */
  async function openAndClose(remove: boolean) {
    screen.getByRole("textbox", { name: "Search" }).focus();
    // A click does not focus its button here, as in Safari.
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("dialog");
    if (remove) fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }

  it("goes to the button that opened it", async () => {
    render(<Page heading="Mail" />);
    await openAndClose(false);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Open" }),
      ),
    );
  });

  it.each([
    ["the heading", "Mail"],
    ["the content, without a heading", undefined],
  ])("goes to %s when that button is gone", async (_, heading) => {
    render(<Page heading={heading} />);
    await openAndClose(true);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        heading
          ? screen.getByRole("heading", { name: heading })
          : screen.getByRole("main"),
      ),
    );
  });
});
