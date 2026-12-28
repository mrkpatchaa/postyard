import { useRef } from "react";
import { useSession } from "@/lib/auth-client";
import { copyOwner, type CopyOwner } from "@/lib/draft-copy";

/**
 * The signed-in user, for the text a composer keeps in this tab. A session
 * that ends while the composer is open doesn't change whose text it is.
 */
export function useCopyOwner(): CopyOwner | null {
  const userId = useSession().data?.user?.id;
  const owner = useRef<CopyOwner | null>(null);
  if (userId && owner.current?.userId !== userId)
    owner.current = copyOwner(userId);
  return owner.current;
}
