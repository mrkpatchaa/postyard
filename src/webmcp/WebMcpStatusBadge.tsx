import { useSyncExternalStore } from "react";
import { Bot } from "lucide-react";
import { registeredToolCount, subscribeToolCount } from "./runtime";

/**
 * Small header indicator. Shows how many WebMCP tools are registered in this
 * page now, and nothing when there are none. Purely informational.
 */
export function WebMcpStatusBadge() {
  const toolCount = useSyncExternalStore(
    subscribeToolCount,
    registeredToolCount,
  );
  if (toolCount === 0) return null;
  return (
    <span
      className="hidden h-6 items-center gap-1.5 rounded-full border border-chrome-line px-2 text-[11px] font-medium text-chrome-dim md:inline-flex"
      title={`Your AI agent can use ${toolCount} Postyard tools on this page.`}
    >
      <Bot className="h-3 w-3" />
      WebMCP · {toolCount}
    </span>
  );
}
