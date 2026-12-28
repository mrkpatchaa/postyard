[Postyard](../README.md) › [Docs](README.md) › **Local development**

# Local development

```bash
# Start dev server (frontend + worker)
yarn dev

# Run tests (worker, then frontend under jsdom)
yarn test
yarn test:web

# Type-check
yarn typecheck

# Generate a migration after schema changes
yarn db:generate

# Apply migrations locally
yarn db:migrate:dev

# Seed the local database with mock inboxes, people, and email threads
yarn db:seed:dev

# Open Drizzle Studio (local)
yarn db:studio:dev

# Regenerate worker-configuration.d.ts after binding changes
yarn cf-typegen

# Generate VAPID keys for push notifications
yarn vapid:generate
```

`yarn dev` serves both the SPA and the worker on **`http://localhost:8080`**.

Since Cloudflare Email Routing can't deliver to `wrangler dev`, the seed script populates `seeds/demo.sql` so you can exercise the inbox UI without real inbound email. The one exception is a [Gmail-mapped inbox](gmail.md): mail is pulled from the Gmail API rather than pushed to the worker, so it is the only way to watch real inbound mail land on a local instance. Setting that up is [Gmail on a local instance](gmail-local-setup.md).

## Firing the cron by hand

The worker's `scheduled` handler runs every hour in production. It dispatches due sequence emails, processes the retry outbox, and syncs every connected Gmail mailbox — and it is the only caller of the Gmail sync, so there is no route, button or script that syncs one mailbox on demand.

The Vite dev server forwards Miniflare's trigger endpoint, so this runs the whole handler immediately against a running `yarn dev`:

```bash
curl "http://localhost:8080/cdn-cgi/mf/scheduled"
```

**Verified from the Vite plugin and Miniflare sources, not executed** — confirm it on first use. A successful trigger answers `200` with the body `ok` and the `yarn dev` terminal prints the handler's own log lines; HTML or a `404` coming back means the request never reached the handler. The endpoint also accepts `?cron=…`, `?time=<unix-ms>` and `?format=json`.

## Type checking

Use Node 22, matching CI and the repository's `.nvmrc`, then run:

```bash
yarn typecheck
```

The frontend check (`tsc -p tsconfig.app.json --noEmit`) is a zero-error gate. The worker still carries older TypeScript debt, so `scripts/check-worker-types.mjs` compares `tsc -p worker/tsconfig.json --noEmit --pretty false` against the committed per-file counts in `scripts/worker-tsc-baseline.json`. A file that exceeds its count, or a file absent from the baseline that gains an error, fails the check. Files that improve are printed but do not fail, so the baseline only moves downward during normal development.

Only when intentionally accepting a new snapshot of existing worker debt, regenerate the file with:

```bash
yarn typecheck:update-baseline
```

Review that diff carefully; newly added worker files should be error-free rather than added to the baseline.

Web tests use jsdom for `localStorage` and `sessionStorage`. Node 25 and newer also provide experimental built-in web storage, which can shadow jsdom's globals, so `vitest.config.web.ts` passes `--no-experimental-webstorage` to its test workers. Node 22 accepts the same negated flag, keeping local and CI behavior aligned.

## API description

The API is generated from Zod schemas in `worker/src/routers/`. Each running worker exposes an OpenAPI 3.0 spec at `/doc` (JSON). It is public — no auth required to read it. To browse it, open that address or a saved copy in the OpenAPI viewer of your choice: Postyard has no viewer page of its own, because the usual ones run a script from another host with the rights of your site.

## Scripts in a page

HTML pages are sent with `script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'` (`applyHtmlHeaders` in `worker/src/index.ts`). So a script is always a file of the app: no inline `<script>`, no other host, and no `eval` or `new Function`. The script that sets the theme before the first paint is `public/theme.js`.

`yarn dev` sends pages without that policy, because Vite's development server puts a script of its own in the page. After adding a package to the web app, check the built app too: `yarn build`, then `yarn vite preview`, and look for policy errors in the browser's console.

## The HTML of a message

Anything that shows the HTML of a message or a signature uses `src/components/MailHtml.tsx`, never `dangerouslySetInnerHTML`; a print window uses `printMail` in `src/lib/mail-box.ts`. It sanitizes the HTML, leaves out the controls of a form, and puts it in a shadow root inside a box that keeps its painting and positions. The app's styles do not reach in there: how the app styles mail text (paragraphs, links, quotes, images) is in `src/styles/mail-html.css`, one `look` for each view. In a unit test, read the message through `shadowRoot`; Playwright's locators find it as usual. For HTML that goes out in a reply or a forward, use `sanitizeEmailHtml`.

## End-to-end tests

Playwright drives the UI against a local `vite dev` running in demo mode (port 8788).

```bash
# Install Playwright browsers (first run only)
yarn playwright install chromium

# Run the full E2E suite (wipes and re-seeds the local D1 first)
yarn test:e2e

# Interactive runner
yarn test:e2e:ui

# Debug a single spec
yarn test:e2e e2e/specs/compose.spec.ts
```

The E2E suite **wipes and re-seeds the local D1 database** (`.wrangler/state/v3/d1/`) every time it runs. If you have hand-seeded dev data you want to keep, re-run `yarn db:seed:dev` after the E2E suite finishes.

Requirements in `.dev.vars`: `DEMO_MODE=1` and `DISABLE_PASSKEY_GATE=true` — both are in `.dev.vars.example`. The suite also expects `http://localhost:8788` in `TRUSTED_ORIGINS`. A `wrangler.jsonc` generated by `yarn postyard install` sets `TRUSTED_ORIGINS` to `BASE_URL` only, so for `yarn dev` and the e2e suite add the localhost origins in `.dev.vars` (for example `TRUSTED_ORIGINS=http://localhost:8080,http://localhost:8788`), which overrides the var for local runs.

`yarn dev:e2e` starts that demo-mode dev server on its own, and `yarn db:reset:e2e` wipes and re-seeds the local D1 without running the suite.

## Other scripts

- `yarn jmap:e2e` — checks a deployed instance's JMAP sending end to end. It sends real email; see [JMAP](jmap.md#pointing-a-client-at-postyard).
- `node scripts/restore-backup.mjs` — loads a database backup into a D1 database. See [Restoring](data.md#restoring).

---

**See also:** [AGENTS.md](../AGENTS.md) for CI gates, Prettier, and the migration workflow · [CONTRIBUTING.md](../CONTRIBUTING.md) · [Architecture](architecture.md) · [Gmail on a local instance](gmail-local-setup.md)
