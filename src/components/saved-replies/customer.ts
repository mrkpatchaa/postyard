import type { Email } from "@/lib/api";

export interface Customer {
  email: string;
  name?: string | null;
}

/**
 * Who a reply to `email` reaches when it goes to its sender: for one of our
 * own messages, whoever it was sent to. `shown` is the person on screen,
 * whose name is only used when it is the same address (without a name it is
 * looked up): in a group, or after a Reply-To, they are not always the one
 * who is answered.
 */
export function replyCustomer(
  email: Pick<Email, "type" | "fromAddress" | "toAddress"> | null,
  shown: Customer | null,
): Customer | null {
  const address = email?.type === "sent" ? email.toAddress : email?.fromAddress;
  if (!address) return shown;
  const same =
    email?.type === "received" &&
    shown?.email.toLowerCase() === address.toLowerCase();
  return { email: address, name: same ? shown.name : null };
}
