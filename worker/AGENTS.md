# worker/ gotchas

- A condition read in one statement and acted on in the next races a concurrent writer (a queue consumer, the hourly sweep, an admin save): put the condition in the UPDATE's `WHERE`, or run both statements in one `db.batch`. Check: any `SELECT` followed by an `UPDATE` of the same row without a guard on the value it read.
- A stored campaign is changed only through `lib/campaign-write.ts`, which names the state and the inbox it expects; zero rows back means stop. Check: `rg "(update|delete)\(campaigns\)" worker/src` finds that file and tests only.
- `env.R2.delete(keys)` takes at most 1,000 keys per call: chunk the list. Check: any `R2.delete` fed by a query result.
- One Worker invocation may run at most 1,000 D1 queries (a `db.batch` counts as one), shared by every step of the cron chain: size a sweep by statement count, not row count. Check: any loop in `scheduledChain` that calls a per-row helper.
- The agents library trusts a client-sent `x-cf-agents-subagent-url` header, so `authorizeMailAgentRequest` refuses it. Check: re-run the sub-agent header test in `agent-runtime.test.ts` when you upgrade `agents`.
- D1 refuses a `LIKE` pattern over 50 bytes, `%` signs and escapes included: look a row up by id, not by address, and search text with `containsText`. Check: any `LIKE` fed by user text or an address.
- Vitest rebuilds `error.stack` when it is read; workerd keeps the text the error was created with, so a test can pass while the deployed log still prints the original message. Check: whatever a change removes from an error, print that error in the built Worker under `wrangler dev`.
