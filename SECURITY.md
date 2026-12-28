# Security Policy

## Reporting a Vulnerability

If you believe you've found a security vulnerability in Postyard, please **do not** open a public GitHub issue.

Instead, report it privately by opening a [private security advisory](https://github.com/mrkpatchaa/postyard/security/advisories/new) on the repository.

Please include:

- A description of the issue and its potential impact
- Steps to reproduce (proof-of-concept, affected endpoints, sample payloads)
- Your suggested remediation, if any

You can expect an initial response within a few business days. Fixes for confirmed vulnerabilities will be coordinated privately and released alongside a public advisory once a patch is available.

## Scope

In scope:

- The Postyard worker (`worker/`)
- The web UI (`src/`)
- The deployment templates (`wrangler.jsonc.example`, `.dev.vars.example`)

Out of scope:

- Vulnerabilities in upstream dependencies (please report those to the respective projects)
- Misconfiguration of a self-hosted instance (e.g., missing `BETTER_AUTH_SECRET`, exposed secrets, unrestricted email routing)

## Supported Versions

Postyard is distributed as the npm package [`postyard`](https://www.npmjs.com/package/postyard) and as source. Security fixes land on `main` and go out with the next release. Deployers are responsible for updating their own instance: `npx postyard@latest upgrade` for an install made with `npx postyard install`, or pull and redeploy for a clone or a fork ([Updating](docs/updating.md)).
