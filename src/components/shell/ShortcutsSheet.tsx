import { Keyboard } from "lucide-react";
import SingleLettersOff from "@/components/SingleLettersOff";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { useKeyHint } from "@/lib/default-layout-settings";
import { SHORTCUT_GROUPS } from "@/lib/shortcuts";
import { shellStore, useShell } from "./shellStore";

const isMac =
  typeof navigator !== "undefined" &&
  /Mac|iP(hone|ad)/.test(navigator.platform);

/** The "?" sheet: every keyboard shortcut in the default layout. */
export default function ShortcutsSheet() {
  const open = useShell((s) => s.keys);
  const keyHint = useKeyHint();
  const setOpen = (keys: boolean) => shellStore.set({ keys });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        className="pt-keys max-w-[min(760px,calc(100vw-24px))] gap-0 p-0"
        onKeyDown={(e) => {
          if (e.key !== "?") return;
          e.preventDefault();
          setOpen(false);
        }}
      >
        <div className="pt-keys-head">
          <Keyboard size={16} aria-hidden />
          <DialogTitle>Keyboard shortcuts</DialogTitle>
        </div>
        <div className="pt-keys-body">
          {SHORTCUT_GROUPS.map((g) => (
            <section key={g.title} aria-label={g.title}>
              <h3 className="pt-cmd-group">{g.title}</h3>
              <dl>
                {g.items.map((it) => (
                  <div key={it.label} className="pt-keys-row">
                    <dt>{it.label}</dt>
                    <dd>
                      {it.keys.map((k, i) => (
                        <kbd key={i}>{k === "⌘" && !isMac ? "Ctrl" : k}</kbd>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <div className="pt-cmd-foot">
          <DialogDescription asChild>
            <span>
              Shortcuts work in the inbox when you are not typing.
              {keyHint("?") && (
                <>
                  {" "}
                  Press <kbd>?</kbd> any time to see this list.
                </>
              )}
            </span>
          </DialogDescription>
          <SingleLettersOff onNavigate={() => setOpen(false)} />
        </div>
      </DialogContent>
    </Dialog>
  );
}
