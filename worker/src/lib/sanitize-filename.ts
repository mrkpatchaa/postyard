const MAX_LENGTH = 255;

/**
 * Cut a long name before its ending, so the file still opens in the right
 * program, and never through the two halves of an emoji.
 */
function limitLength(name: string): string {
  if (name.length <= MAX_LENGTH) return name;
  const ending = /\.[^.]{1,20}$/u.exec(name)?.[0] ?? "";
  const start = name
    .slice(0, name.length - ending.length)
    .slice(0, MAX_LENGTH - ending.length)
    .replace(/[\uD800-\uDBFF]$/, "");
  return start + ending;
}

/**
 * Strip path traversal sequences and dangerous characters from filenames.
 * Returns "unnamed" if the cleaned result would be empty.
 */
export function sanitizeFilename(filename: string): string {
  let cleaned = filename;
  let previous: string;

  do {
    previous = cleaned;
    cleaned = cleaned.replace(/\.\.[/\\]/g, ""); // strip path traversal
  } while (cleaned !== previous);

  return (
    limitLength(
      cleaned
        .replace(/[/\\]/g, "_") // replace path separators
        .replace(/[\x00-\x1f]/g, ""), // strip control characters
    ) || "unnamed"
  );
}
