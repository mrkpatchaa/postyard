import { sanitizeForDisplay } from "@/lib/sanitize-html";

/**
 * Puts the HTML of a message into a shadow root of `host`, behind `sheet`, the
 * app's styles for it. The element around `host` belongs to the app and must
 * keep fixed and absolute positions inside, because a `:host` rule of the
 * message can style `host` itself.
 */
export function fillMailBox(
  host: Element,
  html: string,
  sheet: string,
  look?: string,
): ShadowRoot {
  const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  const style = host.ownerDocument.createElement("style");
  style.textContent = sheet;
  // A <body>, because that is what a message's own `body` rules name.
  const body = host.ownerDocument.createElement("body");
  if (look) body.dataset.look = look;
  body.innerHTML = sanitizeForDisplay(html);
  root.replaceChildren(style, body);
  return root;
}

/** In the HTML given to `printMail`: where the next message goes. */
export const PRINT_BOX = `<div class="mail-box"><div></div></div>`;

// Like the box of MailHtml, for paper: it has no scroll box and it cuts off
// above and below only, so a long message runs over the pages and a wide one
// still makes the browser fit it to the paper.
const BOX_STYLE =
  ".mail-box{display:flow-root;position:relative;will-change:transform;overflow-x:visible;overflow-y:clip}";

/** Longest wait for the images of a print window. */
const IMAGE_WAIT_MS = 10_000;

/**
 * Prints in a window of its own. `page` is the app's part, with a PRINT_BOX for
 * each of `messages`. `pageStyle` is for the app's part only, `textStyle` for
 * the text of the messages too.
 */
export function printMail({
  title,
  pageStyle,
  textStyle,
  page,
  messages,
}: {
  /** Escaped, like everything in `page`. */
  title: string;
  pageStyle: string;
  textStyle: string;
  page: string;
  messages: string[];
}) {
  const w = window.open("", "_blank", "width=820,height=900");
  if (!w) return;
  w.document.write(
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>${pageStyle}${textStyle}${BOX_STYLE}</style></head><body>${page}</body></html>`,
  );
  w.document.close();
  const images = Array.from(w.document.querySelectorAll(".mail-box > div"))
    .map((host, i) =>
      fillMailBox(host, messages[i], `body{margin:0}${textStyle}`),
    )
    .flatMap((root) => Array.from(root.querySelectorAll("img")));
  w.focus();

  const loaded = images.map((img) => {
    img.loading = "eager";
    return img.complete
      ? null
      : new Promise((done) => {
          img.addEventListener("load", done);
          img.addEventListener("error", done);
        });
  });
  const wait = (ms: number) =>
    new Promise((done) => window.setTimeout(done, ms));
  void Promise.all([
    wait(300),
    Promise.race([Promise.all(loaded), wait(IMAGE_WAIT_MS)]),
  ]).then(() => {
    if (!w.closed) w.print();
  });
}
