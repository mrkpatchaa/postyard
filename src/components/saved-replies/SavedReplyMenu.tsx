import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SavedReply } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { Anchor, ReplyBox } from "./boxes";

const WIDTH = 340;
const MAX_HEIGHT = 264;
const MARGIN = 8;

/** Below the `/`, or above it when it only fits there. */
function placeAt(anchor: Anchor, height: number): React.CSSProperties {
  // The visual viewport: on a phone, what the keyboard leaves visible.
  const viewport = window.visualViewport;
  const top = viewport?.offsetTop ?? 0;
  const bottom = top + (viewport?.height ?? window.innerHeight);
  const width = Math.min(WIDTH, window.innerWidth - 2 * MARGIN);
  const below = bottom - anchor.bottom - 2 * MARGIN;
  const above = anchor.top - top - 2 * MARGIN;
  const down = below >= Math.min(height, MAX_HEIGHT) || below >= above;
  return {
    width,
    left: Math.max(
      MARGIN,
      Math.min(anchor.left, window.innerWidth - width - MARGIN),
    ),
    maxHeight: Math.max(96, Math.min(MAX_HEIGHT, down ? below : above)),
    ...(down
      ? { top: anchor.bottom + 4 }
      : { bottom: window.innerHeight - anchor.top + 4 }),
  };
}

/** One reply in the `/` menu and in the button's list. */
export function SavedReplyRow({
  reply,
  text,
}: {
  reply: SavedReply;
  /** What would go in, with the variables filled. */
  text: string;
}) {
  return (
    <span className="flex min-w-0 flex-1 flex-col text-left">
      <span className="flex items-baseline gap-3">
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-text-primary">
          {reply.name}
        </span>
        <span className="max-w-[45%] shrink-0 truncate text-xs text-text-tertiary">
          {reply.inbox ?? "Everyone"}
        </span>
      </span>
      <span className="truncate text-xs text-text-secondary">{text}</span>
    </span>
  );
}

/**
 * The `/` menu. The cursor stays in the box, so the keys are caught on the
 * window, before the editor and before the reply window (Esc closes both).
 */
export default function SavedReplyMenu({
  replies,
  box,
  length,
  textOf,
  matchesNow,
  onChoose,
  onDismiss,
}: {
  replies: SavedReply[];
  box: ReplyBox;
  length: number;
  textOf: (reply: SavedReply) => string;
  /** The replies for the text as it is now: `replies`, unless a key typed
   * just before is not on screen yet. */
  matchesNow: () => SavedReply[];
  onChoose: (reply: SavedReply) => void;
  onDismiss: () => void;
}) {
  const [active, setActive] = useState(0);
  const index = Math.min(active, replies.length - 1);
  const activeRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<React.CSSProperties>();

  useLayoutEffect(() => {
    const place = () =>
      setStyle(placeAt(box.anchor(length), menuRef.current?.scrollHeight ?? 0));
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
    };
  }, [box, length]);

  const onKey = useRef<(e: KeyboardEvent) => void>(() => {});
  onKey.current = (e) => {
    if (!box.element.contains(e.target as Node)) return;
    // ⌘/Ctrl+Enter still sends; an input method keeps its own keys.
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    // Safari ends a composition before its last key, which is then a 229.
    if (e.isComposing || e.keyCode === 229) return;
    const now = matchesNow();
    if (now.length === 0 && e.key !== "Escape") return;
    const chosen = now === replies ? now[index] : now[0];
    const count = replies.length;
    const actions: Record<string, () => void> = {
      ArrowDown: () => setActive((index + 1) % count),
      ArrowUp: () => setActive((index + count - 1) % count),
      Enter: () => onChoose(chosen),
      Tab: () => onChoose(chosen),
      Escape: onDismiss,
    };
    if (!Object.hasOwn(actions, e.key)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    actions[e.key]();
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey.current(e);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, []);

  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [index]);

  return createPortal(
    <div
      ref={menuRef}
      role="listbox"
      aria-label="Saved replies"
      style={style}
      // The cursor must stay where it is.
      onMouseDown={(e) => e.preventDefault()}
      className="fixed z-[70] overflow-y-auto rounded-xl border border-border-strong bg-popover p-1 shadow-overlay"
    >
      {replies.map((reply, i) => (
        <button
          key={reply.id}
          ref={i === index ? activeRef : undefined}
          type="button"
          role="option"
          aria-selected={i === index}
          tabIndex={-1}
          onMouseMove={() => setActive(i)}
          onClick={() => onChoose(reply)}
          className={cn(
            "flex w-full rounded-md px-2 py-1.5",
            i === index && "bg-bg-muted",
          )}
        >
          <SavedReplyRow reply={reply} text={textOf(reply)} />
        </button>
      ))}
    </div>,
    document.body,
  );
}
