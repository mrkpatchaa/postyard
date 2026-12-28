/// <reference types="vite/client" />
import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { fillMailBox } from "@/lib/mail-box";
import { cn } from "@/lib/utils";
import sheet from "@/styles/mail-html.css?inline";

/**
 * Shows the HTML of a message (received, sent, a draft, a signature) in the
 * page; src/lib/mail-box.ts prints it. The message keeps its own styles and
 * stays inside its box: a shadow root keeps its rules to itself, and the app's
 * element around it keeps its painting and its fixed or absolute positions
 * inside, also when a `:host` rule styles the shadow host. Wide content scrolls
 * in the box.
 *
 * `className` styles the box. `look` picks the app's styles for the text, in
 * src/styles/mail-html.css.
 */
export default function MailHtml({
  html,
  look,
  className,
  ...box
}: {
  html: string;
  look?: "thread" | "modal" | "chat" | "gmail" | "outlook";
} & Omit<ComponentProps<"div">, "children" | "dangerouslySetInnerHTML">) {
  const host = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    fillMailBox(host.current!, html, sheet, look);
  }, [html, look]);

  return (
    <div
      {...box}
      className={cn("overflow-x-auto [contain:layout_paint]", className)}
    >
      <div ref={host} />
    </div>
  );
}
