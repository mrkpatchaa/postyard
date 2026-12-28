import { useCallback, useRef, useState } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { CcEntry } from "@/lib/api";

interface CcInputProps {
  /** The contacts, and the text still being typed (from `useCc`). */
  field: CcField;
  onFieldChange: (next: CcField) => void;
  /** Domains we treat as "internal" — used for chip color. */
  internalDomains?: string[];
  /** Placeholder for the typing area when no chips are present. */
  placeholder?: string;
  /** Test id for the input element (form-control identity). */
  testId?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface CcField {
  chips: CcEntry[];
  typing: string;
}

/** "Name <addr>" or bare addresses, separated by , or ; */
function parseTokens(raw: string): CcEntry[] {
  return raw
    .split(/[,;]+/)
    .map((piece) => piece.trim())
    .filter(Boolean)
    .map((piece) => {
      const m = piece.match(/^\s*(.*?)\s*<\s*([^>\s]+)\s*>\s*$/);
      if (!m || !EMAIL_RE.test(m[2])) return { email: piece };
      const name = m[1].replace(/^"|"$/g, "").trim();
      return { email: m[2], name: name || null };
    });
}

/** Everyone in the field: what is no address yet is an entry as it was typed. */
function entriesOf({ chips, typing }: CcField): CcEntry[] {
  const seen = new Set<string>();
  return [...chips, ...parseTokens(typing)].filter(({ email }) => {
    const known = seen.has(email.toLowerCase());
    seen.add(email.toLowerCase());
    return !known;
  });
}

function fieldOf(entries: CcEntry[]): CcField {
  return {
    chips: entries.filter((c) => EMAIL_RE.test(c.email)),
    typing: entries
      .filter((c) => !EMAIL_RE.test(c.email))
      .map((c) => c.email)
      .join(", "),
  };
}

/**
 * The CC of a composer, with what is still being typed in it: that is part of
 * the message for sending, for its draft and for whether there is one. Use as
 * `[cc, setCc, ccInput]`, with `ccInput` for CcInput.
 */
export function useCc(initial: CcEntry[] | (() => CcEntry[]) = []) {
  const [field, setField] = useState(() =>
    fieldOf(typeof initial === "function" ? initial() : initial),
  );
  const setCc = useCallback(
    (next: CcEntry[] | ((now: CcEntry[]) => CcEntry[])) =>
      setField((now) =>
        fieldOf(typeof next === "function" ? next(entriesOf(now)) : next),
      ),
    [],
  );
  return [entriesOf(field), setCc, { field, onFieldChange: setField }] as const;
}

/** Why a message with this CC cannot be sent, or null. */
export function ccProblem(cc: CcEntry[]): string | null {
  const wrong = cc.find((c) => !EMAIL_RE.test(c.email));
  return wrong ? `This CC address does not look right: ${wrong.email}` : null;
}

function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at === -1 ? "" : email.slice(at + 1).toLowerCase();
}

function isInternal(email: string, internalDomains: string[]): boolean {
  if (!internalDomains.length) return false;
  return internalDomains.some((d) => d.toLowerCase() === domainOf(email));
}

function labelOf(c: CcEntry): string {
  if (c.name && c.name.trim()) return c.name.trim();
  const at = c.email.indexOf("@");
  return at === -1 ? c.email : c.email.slice(0, at);
}

/**
 * Editable list of CC contacts. Type an email (or "Name <addr>") and press
 * Enter, comma, or Tab to commit. Click the × on a chip to remove it.
 * Internal contacts (matching `internalDomains`) get a accent tint.
 */
export default function CcInput({
  field,
  onFieldChange,
  internalDomains = [],
  placeholder = "Add CC — Enter to confirm",
  testId,
}: CcInputProps) {
  const { chips, typing } = field;
  const inputRef = useRef<HTMLInputElement | null>(null);

  const commit = () => onFieldChange(fieldOf(entriesOf(field)));
  const setChips = (next: CcEntry[]) => onFieldChange({ chips: next, typing });

  function remove(email: string) {
    setChips(chips.filter((c) => c.email !== email));
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" || e.key === "," || e.key === "Tab") {
      if (typing.trim()) {
        e.preventDefault();
        commit();
      }
    } else if (e.key === "Backspace" && typing === "" && chips.length > 0) {
      // Remove the last chip when backspacing into empty input
      setChips(chips.slice(0, -1));
    }
  }

  return (
    <div
      className="flex min-h-9 flex-wrap items-center gap-1 rounded-lg border border-border-strong bg-card px-2 py-1 shadow-card transition-[border-color,box-shadow] focus-within:border-accent focus-within:ring-3 focus-within:ring-accent/15"
      onClick={() => inputRef.current?.focus()}
    >
      {chips.map((c) => {
        const internal = isInternal(c.email, internalDomains);
        return (
          <span
            key={c.email}
            title={c.email}
            className={cn(
              "inline-flex min-h-6 max-w-full items-center gap-1 wrap-anywhere rounded-full border pl-2 pr-1 text-xs font-medium leading-none",
              internal
                ? "border-accent-subtle bg-accent-subtle text-accent-subtle-fg"
                : "border-border bg-bg-subtle text-text-secondary",
            )}
          >
            {labelOf(c)}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                remove(c.email);
              }}
              aria-label={`Remove ${c.email}`}
              className="rounded-full p-0.5 text-text-tertiary hover:bg-bg-muted hover:text-text-primary"
            >
              <X size={9} />
            </button>
          </span>
        );
      })}
      <input
        ref={inputRef}
        type="text"
        value={typing}
        onChange={(e) =>
          onFieldChange({ chips, typing: e.currentTarget.value })
        }
        onKeyDown={handleKeyDown}
        onBlur={() => {
          if (typing.trim()) commit();
        }}
        placeholder={chips.length === 0 ? placeholder : ""}
        data-testid={testId}
        className="min-w-[120px] flex-1 border-0 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-tertiary"
      />
    </div>
  );
}
