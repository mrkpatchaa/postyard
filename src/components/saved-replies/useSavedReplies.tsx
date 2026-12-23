import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { fillSavedReply, usableName } from "@worker/lib/saved-reply-text";
import { fetchPersonName, fetchSavedReplies, type SavedReply } from "@/lib/api";
import { useSession } from "@/lib/auth-client";
import type { ReplyBox } from "./boxes";
import type { Customer } from "./customer";
import SavedReplyMenu from "./SavedReplyMenu";
import { matchReplies, slashQuery } from "./slash";

export interface SavedRepliesTarget {
  /** The From address: its replies and everyone's are offered. */
  inbox: string;
  inboxName?: string | null;
  /** Who the message will really go to, first. */
  customer: Customer | null;
}

export interface SavedReplies {
  /** Tells the menu which box replies go into. */
  attach: (box: ReplyBox | null) => void;
  /** Call when the text (`typed`) or only the cursor changed. */
  track: (typed: boolean) => void;
  close: () => void;
  /** The `/` menu, to render next to the box. */
  menu: ReactNode;
  /** For the button's own list. */
  replies: SavedReply[] | null;
  failed: boolean;
  setListOpen: (open: boolean) => void;
  insert: (reply: SavedReply) => void;
  /** The reply as it would go in now. */
  textOf: (reply: SavedReply) => string;
}

type Slash = { query: string; length: number; at: number };

/** The `/…` before the cursor, and where its slash stands. */
function slashIn(box: ReplyBox | null): Slash | null {
  const before = box?.before() ?? null;
  const found = before === null ? null : slashQuery(before);
  return found && { ...found, at: before!.length - found.length };
}

/**
 * Saved replies for one composer: loads the list when it is first needed,
 * fills the variables in, and runs the `/` menu. See docs/saved-replies.md.
 */
export function useSavedReplies(target: SavedRepliesTarget): SavedReplies {
  const { inbox } = target;
  const email = target.customer?.email.trim() ?? "";
  const givenName = target.customer?.name ?? null;
  const { data: session } = useSession();

  const boxRef = useRef<ReplyBox | null>(null);
  const [slash, setSlash] = useState<Slash | null>(null);
  // Where the `/` stands that Esc closed the menu for; typing on after it
  // does not open the menu again.
  const dismissedRef = useRef<number | null>(null);
  const slashRef = useRef(slash);
  slashRef.current = slash;
  const [listOpen, setListOpen] = useState(false);
  const open = slash !== null || listOpen;

  // Both answers are kept with the question they belong to, so one that
  // comes late, for the previous From or To, is never used.
  const [loaded, setLoaded] = useState<{
    inbox: string;
    replies: SavedReply[] | null;
  } | null>(null);
  useEffect(() => {
    if (!open || !inbox) return;
    let stale = false;
    fetchSavedReplies(inbox)
      .then((replies) => !stale && setLoaded({ inbox, replies }))
      .catch(
        () =>
          !stale &&
          setLoaded((prev) =>
            prev?.inbox === inbox && prev.replies
              ? prev
              : { inbox, replies: null },
          ),
      );
    return () => {
      stale = true;
    };
  }, [open, inbox]);
  const current = loaded?.inbox === inbox ? loaded : null;

  const [found, setFound] = useState<{ email: string; name: string | null }>();
  const lookUp = open && !usableName(givenName) && email.includes("@");
  useEffect(() => {
    if (!lookUp) return;
    let stale = false;
    fetchPersonName(email)
      .then((name) => !stale && setFound({ email, name }))
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [lookUp, email]);

  const close = useCallback(() => setSlash(null), []);
  const attach = useCallback((box: ReplyBox | null) => {
    boxRef.current = box;
    if (!box) setSlash(null);
  }, []);
  const track = useCallback((typed: boolean) => {
    const next = boxRef.current?.isFocused() ? slashIn(boxRef.current) : null;
    if (!next) {
      dismissedRef.current = null;
      setSlash(null);
      return;
    }
    if (next.at === dismissedRef.current) return;
    // Moving the cursor next to an old `/…` does not open the menu.
    if (typed || slashRef.current) setSlash(next);
  }, []);
  const dismiss = useCallback(() => {
    dismissedRef.current = slashIn(boxRef.current)?.at ?? null;
    setSlash(null);
  }, []);

  const textOf = (reply: SavedReply) =>
    fillSavedReply(reply.body, {
      name:
        usableName(givenName) ?? (found?.email === email ? found.name : null),
      email: email || null,
      myName: session?.user?.name?.trim() || target.inboxName?.trim() || inbox,
    });

  function put(reply: SavedReply, length: number) {
    boxRef.current?.insert(textOf(reply), length);
    setSlash(null);
  }

  const replies = current?.replies ?? null;
  const matches = useMemo(
    () => (slash && replies ? matchReplies(replies, slash.query) : []),
    [slash, replies],
  );

  return {
    attach,
    track,
    close,
    menu:
      slash && matches.length > 0 && boxRef.current ? (
        <SavedReplyMenu
          key={slash.query}
          replies={matches}
          box={boxRef.current}
          length={slash.length}
          textOf={textOf}
          matchesNow={() => {
            const now = slashIn(boxRef.current);
            if (now?.query === slash.query) return matches;
            return now && replies ? matchReplies(replies, now.query) : [];
          }}
          onChoose={(reply) => put(reply, slashIn(boxRef.current)?.length ?? 0)}
          onDismiss={dismiss}
        />
      ) : null,
    replies,
    failed: current !== null && current.replies === null,
    setListOpen,
    insert: (reply) => put(reply, 0),
    textOf,
  };
}
