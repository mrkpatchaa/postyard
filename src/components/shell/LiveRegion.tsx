import { useEffect, useState } from "react";
import { onAnnounce } from "@/lib/announce";

/** Tells a screen reader what changed on the page. One per shell. */
export default function LiveRegion() {
  const [text, setText] = useState("");
  useEffect(
    () =>
      onAnnounce((next) =>
        // The same words twice in a row are a change too.
        setText((last) => (last === next ? `${next}\u00a0` : next)),
      ),
    [],
  );
  return (
    <div
      role="status"
      aria-live="polite"
      className="sr-only"
      data-testid="live-region"
    >
      {text}
    </div>
  );
}
