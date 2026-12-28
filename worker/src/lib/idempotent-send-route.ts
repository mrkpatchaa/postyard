import type { Context } from "hono";
import { z } from "@hono/zod-openapi";
import { destroyLinkedJmapDraft } from "../jmap/web-drafts";
import { deleteUnchanged, draftAt, getDraft } from "./drafts";
import type { ParsedFile } from "./multipart-send";
import {
  DAILY_SEND_LIMIT_CODE,
  currentSendChannel,
  reserveDailySend,
} from "./sending-controls";
import {
  idempotencyFailure,
  idempotencyKeyOf,
  sendFingerprint,
  withIdempotency,
  type IdempotentResponse,
} from "./send-idempotency";

/** The draft a send is made from (docs/sending.md). */
export const sentDraftSchema = z
  .object({ contextKey: z.string().min(1).max(200), version: z.string() })
  .optional()
  .openapi({
    description:
      "The caller's draft that this message was written in, with the `version` that `/api/drafts` returned. When the message is accepted, the draft is deleted in the same step, if it still is that version. It is not part of what makes two requests the same.",
  });

type Draft = NonNullable<Awaited<ReturnType<typeof draftAt>>>;

/**
 * Whatever the key's own step left to do: the request had no key, or was
 * replayed, or the draft is in a mail client too. One that was edited since
 * stays, there as well.
 */
export async function deleteSentDraft(
  db: Parameters<typeof draftAt>[0],
  env: CloudflareBindings,
  draft: Draft,
): Promise<void> {
  try {
    await deleteUnchanged(db, draft);
    const left = await getDraft(db, draft.userId, draft.contextKey);
    if (left?.id !== draft.id) await destroyLinkedJmapDraft(db, env, draft);
  } catch (error) {
    // The message is out: only its draft stays.
    console.error("[send] draft not deleted:", error);
  }
}

/**
 * Answers a send route: runs `run` under the request's idempotency key when
 * it has one (the `Idempotency-Key` header, else `idempotencyKey` in the
 * payload), and directly when it has none. Call it after the request is
 * parsed and validated, so a 400 never consumes a key.
 *
 * Each message that runs counts against the caller's daily limit for the
 * channel (web or API key); a replay never runs, so it never counts.
 */
export async function respondIdempotently(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: Context<any>,
  request: {
    payloadKey: unknown;
    /** The parsed request, without the key: what makes it the same request. */
    fields: Record<string, unknown>;
    files?: ParsedFile[];
    draft?: { contextKey: string; version: string };
  },
  run: () => Promise<IdempotentResponse>,
): Promise<Response> {
  const { key, error } = idempotencyKeyOf(
    c.req.header("Idempotency-Key"),
    request.payloadKey,
  );
  if (error) return c.json({ error, code: "INVALID_IDEMPOTENCY_KEY" }, 400);
  const counted = () => runCounted(c, run);
  const answer = (response: IdempotentResponse) => {
    for (const [name, value] of Object.entries(response.headers ?? {})) {
      c.header(name, value);
    }
    return c.json(response.body as object, response.status as 201);
  };
  const db = c.get("db");
  const userId = c.get("user").id;
  const draft = request.draft && (await draftAt(db, userId, request.draft));
  const takeDraft = async ({ status }: IdempotentResponse) => {
    if (draft && status >= 200 && status < 300)
      await deleteSentDraft(db, c.env, draft);
  };
  if (!key) {
    const response = await counted();
    await takeDraft(response);
    return answer(response);
  }

  try {
    const outcome = await withIdempotency(
      db,
      {
        userId,
        key,
        onAccepted: draft && deleteUnchanged(db, draft),
        // A key used over MCP answers there only: the two store different
        // answers for the same send.
        fingerprint: await sendFingerprint(
          { surface: "http", ...request.fields },
          request.files,
        ),
      },
      counted,
    );
    await takeDraft(outcome);
    if (outcome.replayed) c.header("Idempotency-Replayed", "true");
    return answer(outcome);
  } catch (caught) {
    const failure = idempotencyFailure(caught);
    if (!failure) throw caught;
    if (failure.retryAfter) c.header("Retry-After", failure.retryAfter);
    return c.json(failure.body, failure.status);
  }
}

/**
 * Runs one send against the caller's daily limit: refused with 429 over the
 * limit, and the slot given back when the send is refused or fails.
 */
async function runCounted(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: Context<any>,
  run: () => Promise<IdempotentResponse>,
): Promise<IdempotentResponse> {
  const reservation = await reserveDailySend(c.get("db"), {
    userId: c.get("user").id,
    channel: currentSendChannel(),
  });
  if (!reservation.allowed) {
    return {
      status: 429,
      body: {
        error: reservation.message,
        code: DAILY_SEND_LIMIT_CODE,
        retryAfter: reservation.retryAfter,
      },
      headers: { "Retry-After": String(reservation.retryAfter) },
    };
  }
  try {
    const response = await run();
    // A failure that may have sent the message keeps its slot.
    if (
      (response.status < 200 || response.status >= 300) &&
      !response.remember
    ) {
      await reservation.release();
    }
    return response;
  } catch (error) {
    await reservation.release();
    throw error;
  }
}
