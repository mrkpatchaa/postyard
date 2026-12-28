import { cn } from "@/lib/utils";

/**
 * The checkbox that selects a row of the inbox list or table: a real one,
 * see-through, over the box that is drawn. `className` is the area it takes,
 * `boxClassName` the size of the box.
 */
export default function RowCheckbox({
  checked,
  onChange,
  label,
  className,
  boxClassName,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
  className?: string;
  boxClassName?: string;
}) {
  return (
    <span
      className={cn(
        "relative flex shrink-0 items-center justify-center",
        className,
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        aria-label={label}
        onChange={onChange}
        onClick={(e) => e.stopPropagation()}
        className="peer absolute inset-0 m-0 h-full w-full cursor-pointer opacity-0"
      />
      <span
        aria-hidden
        className={cn(
          "pointer-events-none flex items-center justify-center border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-accent/50 peer-focus-visible:ring-offset-1",
          checked
            ? "border-accent bg-accent text-accent-foreground"
            : "border-border-strong bg-card peer-hover:border-text-tertiary",
          boxClassName,
        )}
      >
        {checked && (
          <svg className="h-3 w-3" viewBox="0 0 12 12" fill="none">
            <path
              d="M2.5 6.5L4.75 8.75L9.5 4"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </span>
    </span>
  );
}

/**
 * The same, over the avatars of a row in the list. It takes their place while
 * the pointer is on the row, while rows are selected (`shown`), or while it
 * has the focus: see `avatarsAway`.
 */
export function AvatarCheckbox({
  shown,
  ...props
}: {
  shown: boolean;
  checked: boolean;
  onChange: () => void;
  label: string;
}) {
  return (
    <RowCheckbox
      {...props}
      className={cn(
        "absolute left-4 top-1/2 z-20 h-9 w-9 -translate-y-1/2 pointer-coarse:left-3 pointer-coarse:size-11",
        !shown &&
          "pointer-events-none opacity-0 has-[:focus-visible]:opacity-100 [@media(hover:hover)]:group-hover:pointer-events-auto [@media(hover:hover)]:group-hover:opacity-100",
      )}
      boxClassName="h-[18px] w-[18px] rounded-[5px]"
    />
  );
}

/** For the avatars under an `AvatarCheckbox`. */
export const avatarsAway = (shown: boolean) =>
  shown
    ? "invisible"
    : "[@media(hover:hover)]:group-hover:invisible group-has-[input:focus-visible]:invisible";
