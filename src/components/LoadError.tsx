import { cn } from "@/lib/utils";

/**
 * What stands in place of a list that could not be loaded, so that the
 * failure never reads as "nothing here". `inline` is one line, for above rows
 * that stay on screen.
 */
export default function LoadError({
  message,
  onRetry,
  className,
  inline,
}: {
  message: string;
  onRetry?: () => void;
  className?: string;
  inline?: boolean;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "pt-empty",
        inline && "flex-row flex-wrap justify-start gap-x-3 gap-y-1 px-5 py-3",
        className,
      )}
    >
      <p className="font-medium text-text-primary">{message}</p>
      <p className="text-[13px]">
        <button
          type="button"
          onClick={onRetry}
          className="font-medium text-accent-subtle-fg hover:underline"
        >
          Try again
        </button>
      </p>
    </div>
  );
}
