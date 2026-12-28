import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LiveRegion from "@/components/shell/LiveRegion";
import { useAnnounceSelected } from "@/lib/announce";

function List({ selected }: { selected: number }) {
  useAnnounceSelected(selected);
  return null;
}

function Page({ selected }: { selected?: number }) {
  return (
    <>
      <LiveRegion />
      {selected !== undefined && <List selected={selected} />}
    </>
  );
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("says that the selection is cleared, and keeps no old count", () => {
  const { rerender } = render(<Page selected={0} />);
  const says = (selected: number | undefined, text: string) => {
    rerender(<Page selected={selected} />);
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByRole("status").textContent).toBe(text);
  };
  says(0, "");
  says(2, "2 selected");
  says(0, "Selection cleared");
  says(1, "1 selected");
  // The list is gone.
  says(undefined, "");
});
