import DOMPurify from "dompurify";

// Ensure all links in sanitized email HTML open in a new tab safely.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

export function sanitizeEmailHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ["target"],
  });
}

/**
 * For HTML the app shows (src/lib/mail-box.ts): the controls of a form
 * go and their text stays. A reply or a forward uses sanitizeEmailHtml.
 */
export function sanitizeForDisplay(html: string): string {
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ["target"],
    FORBID_TAGS: ["form", "input", "button", "select", "textarea"],
  });
}
