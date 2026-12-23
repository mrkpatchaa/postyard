import { useRef } from "react";
import { MessageSquareText, Settings2 } from "lucide-react";
import type { SavedReply } from "@/lib/api";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SavedReplyRow } from "./SavedReplyMenu";
import type { SavedReplies } from "./useSavedReplies";

/** Opens the same list as `/`: for touch screens, and to be found. */
export default function SavedRepliesButton({
  replies: saved,
  className = "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary",
  iconSize = 16,
  align = "end",
}: {
  replies: SavedReplies;
  className?: string;
  iconSize?: number;
  align?: "start" | "end";
}) {
  // Inserted once the menu has closed: until then it holds the focus.
  const chosen = useRef<SavedReply | null>(null);
  const { replies, failed } = saved;
  const note = failed
    ? "Could not load saved replies."
    : replies === null
      ? "Loading…"
      : replies.length === 0
        ? "No saved replies for this inbox yet."
        : null;

  return (
    <DropdownMenu modal={false} onOpenChange={saved.setListOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title="Saved replies (type / in the message)"
          aria-label="Saved replies"
          className={className}
        >
          <MessageSquareText size={iconSize} aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        collisionPadding={8}
        className="flex max-h-[min(22rem,var(--radix-dropdown-menu-content-available-height))] w-[min(21rem,calc(100vw-1rem))] flex-col overflow-hidden"
        onKeyDown={(e) => {
          // Esc closes this list, not the composer it belongs to.
          if (e.key === "Escape") e.stopPropagation();
        }}
        onCloseAutoFocus={(e) => {
          if (!chosen.current) return;
          e.preventDefault();
          saved.insert(chosen.current);
          chosen.current = null;
        }}
      >
        <div className="min-h-0 flex-1 overflow-y-auto">
          {note && (
            <p className="px-2 py-2 text-[13px] text-text-secondary">{note}</p>
          )}
          {replies?.map((reply) => (
            <DropdownMenuItem
              key={reply.id}
              textValue={reply.name}
              onKeyDown={(e) => {
                // ⌘/Ctrl+Enter sends the message; it chooses nothing.
                if (e.metaKey || e.ctrlKey) e.preventDefault();
              }}
              onSelect={() => {
                chosen.current = reply;
              }}
            >
              <SavedReplyRow reply={reply} text={saved.textOf(reply)} />
            </DropdownMenuItem>
          ))}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          {/* A new tab: the message being written stays open. */}
          <a href="/templates/saved-replies" target="_blank" rel="noreferrer">
            <Settings2 aria-hidden />
            Manage saved replies
          </a>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
