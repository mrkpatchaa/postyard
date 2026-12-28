/** What `GET /api/setup/status` says about this install. */
export type SetupStatus =
  | { state: "open"; codeRequired: boolean }
  | { state: "closed" }
  | { state: "migration-required"; error?: string; command?: string };

/**
 * Asks whether the first administrator still has to be created. Throws unless
 * the answer is clear: a rate limit, a server fault or a lost connection says
 * nothing about it.
 */
export async function fetchSetupStatus(): Promise<SetupStatus> {
  const res = await fetch("/api/setup/status", {
    // The sign-in form waits for this answer.
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json()) as {
    setupRequired?: unknown;
    codeRequired?: unknown;
    code?: string;
    error?: string;
    command?: string;
  };
  if (res.ok && data.setupRequired === true) {
    return { state: "open", codeRequired: data.codeRequired === true };
  }
  if (res.ok && data.setupRequired === false) return { state: "closed" };
  if (data.code === "DATABASE_MIGRATION_REQUIRED") {
    const { error, command } = data;
    return { state: "migration-required", error, command };
  }
  throw new Error(`No clear setup status (HTTP ${res.status})`);
}
