import { useAnnounceResults, useAnnounceSelected } from "@/lib/announce";
import { MailUiProvider } from "./actions";
import { useIsMobile } from "./context";
import DesktopMail from "./DesktopMail";
import MobileMail from "./MobileMail";
import { useOutlookMail } from "./useOutlookMail";

/**
 * Outlook mail module. Desktop: ribbon, folder pane, message list and
 * reading pane. Phones: the Outlook mobile app (Focused/Other, swipe
 * actions, full-screen conversation and compose).
 */
export default function OutlookInbox() {
  const mail = useOutlookMail();
  const isMobile = useIsMobile();
  // One open conversation is not a selection.
  const picked = mail.selected.size;
  const onlyOpen = picked === 1 && !!mail.openKey && !mail.checkMode;
  useAnnounceSelected(onlyOpen ? 0 : picked);
  useAnnounceResults(
    mail.q,
    mail.list.loading || !!mail.list.error,
    mail.list.total,
  );
  return (
    <MailUiProvider mail={mail}>
      {isMobile ? <MobileMail mail={mail} /> : <DesktopMail mail={mail} />}
    </MailUiProvider>
  );
}
