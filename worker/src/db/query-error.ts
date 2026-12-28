import { DrizzleQueryError } from "drizzle-orm/errors";

/**
 * Keep the values bound to a failed query out of the log.
 *
 * drizzle puts them in the error's message, and so in its stack, and in
 * `params`. Anything that prints the error (our `console.error` lines,
 * better-auth, Hono) prints them too: password hashes, session and invitation
 * tokens, mail text. The statement and the cause stay.
 *
 * Two setters on the prototype take the place of properties that drizzle's
 * constructor assigns:
 * - `params`, right after the message: drops the values and rewrites the
 *   message without them.
 * - `cause`, once before the constructor captures the stack and once after:
 *   workerd starts a stack with the text the error was created with, whatever
 *   its message is by then, so that text is replaced in the stack as well.
 */
const originals = new WeakMap<
  DrizzleQueryError,
  { message: string; captured: boolean }
>();

Object.defineProperties(DrizzleQueryError.prototype, {
  params: {
    configurable: true,
    get: () => undefined,
    set(this: DrizzleQueryError) {
      originals.set(this, { message: this.message, captured: false });
      this.message = `Failed query: ${this.query}`;
    },
  },
  cause: {
    configurable: true,
    get: () => undefined,
    set(this: DrizzleQueryError, cause: unknown) {
      const original = originals.get(this);
      if (original && !original.captured) {
        // An own property now would keep the second assignment from coming here.
        original.captured = true;
        return;
      }
      if (original) {
        // The exact text: a bound value can hold a line that looks like a
        // stack frame. A function, because a statement can hold a `$`.
        this.stack = this.stack?.replace(original.message, () => this.message);
      }
      // As on any other error: a console prints an own `cause` only.
      Object.defineProperty(this, "cause", {
        value: cause,
        configurable: true,
        enumerable: false,
        writable: true,
      });
    },
  },
});
