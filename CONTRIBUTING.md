# Contributing to Digby

Thanks for your interest. This guide covers the mechanics so your contribution
lands quickly.

> **How pull requests are merged here.** Every pull request — from a maintainer, an
> outside contributor or an automated agent — goes through the same gate: the four
> required CI checks **plus** an independent-review attestation bound to the exact
> commit being merged. There is no trusted-author shortcut. The full pipeline, the
> attestation format and what a reviewer must cover are documented in
> [`docs/AUTONOMOUS_MAINTAINER.md`](./docs/AUTONOMOUS_MAINTAINER.md). Read it before
> a large change: it tells you exactly what "ready to merge" means.

## Before you start

- **Security issues** — never a public issue. Follow [`SECURITY.md`](./SECURITY.md).
- **Large changes** — open an issue describing the design first. It is cheaper to
  agree on an approach than to rewrite a pull request.
- **Small fixes** — typos, docs, obvious bugs — just send the pull request.
- **Self-hosted forks** — running a self-hosted fork and syncing with or contributing back to `canada-quant/digby`? See [`docs/FORK_AND_CONTRIBUTE.md`](./docs/FORK_AND_CONTRIBUTE.md).

By participating you agree to the [Contributor Covenant](./CODE_OF_CONDUCT.md).

## Development setup

**Backend** (`backend/`, Express + Prisma + Jest):

```bash
cd backend
npm ci
npx prisma generate
npm run dev          # tsx watch src/server.ts
npm test             # jest
npx tsc --noEmit     # typecheck
npm run lint         # eslint
```

**Frontend** (`frontend/`, Next.js + Vitest):

```bash
cd frontend
npm ci
npm run dev          # next dev
npm test             # vitest run
npm run lint         # eslint .
npm run build        # next build
```

**Full stack** — the fastest way to exercise real behaviour end to end:

```bash
cp selfhost.env.example .env   # set JWT secrets + one provider key
docker compose -f docker-compose.selfhost.yml up -d --build
# http://localhost:8080
```

## What "done" means here

A change is ready when all of the following hold:

1. **It is tested.** New behaviour gets a test that fails without your change.
   Bug fixes get a regression test that pins the exact defect. This repository
   has a strong habit of testing the *real* seam rather than a mock of it — follow
   that.
2. **The suites pass.** `backend` jest, `frontend` vitest, and `tsc --noEmit` for
   both. CI runs these; a red run is not reviewable.
3. **Lint is clean.**
4. **Docs move with the code.** If you change behaviour, an API surface, a CLI, a
   configuration variable, or a setup step, update the document that describes it
   in the same commit (`docs/`, `selfhost.env.example`, `README.md`).
5. **No secrets, ever** — see below.
6. **UI changes carry rendered evidence.** A Web, mobile, or desktop UI change
   is not done without fresh screenshots of every affected screen and state, a
   `view_image` audit of each, and zero console/crash errors — cite the artifact
   paths in the PR body. Full bar:
   [`docs/UI_VERIFICATION_DOCTRINE.md`](./docs/UI_VERIFICATION_DOCTRINE.md).

## Never commit secrets

This is a public repository. Before you push:

- No API keys, tokens, passwords, private keys or connection strings with real
  credentials — not in code, not in tests, not in fixtures, not in docs, not in
  screenshots.
- Use obvious placeholders in tests (`sk-AAAAAAAA…`, `hunter2`) or generate
  throwaway values at runtime.
- Configuration comes from the environment. Add a new variable to
  `selfhost.env.example` with a safe example value and a comment.
- If you *did* commit a credential, **rotate it first**, then tell the
  maintainers. Removing it from a later commit does not remove it from history.

## Never commit real deployment details

Secrets are not the only thing that must not leak. **Our infrastructure is also
not public information.** An internal hostname is a map: it tells a stranger
where to aim, and a name that appears in a test fixture, a comment or a doc is
just as useful to them as one in a config file.

So this repository's docs, examples and test fixtures must carry **only
obviously-fake** deployment details:

- **Hostnames and domains** — use `example.com`, or `example.test` / `.invalid`
  (RFC 2606 reserves these for documentation and they can never resolve).
  Never a real hostname of ours or of anyone else's deployment.
- **Device and host labels** — `my-laptop`, `node-a`, `example-node-1`. Not the
  real label of a machine somebody actually runs.
- **Addresses and identifiers** — AWS's own documentation values
  (`123456789012`, `i-0123456789abcdef0`, `sg-0123456789abcdef0`), the RFC 5737
  ranges (`203.0.113.0/24`), or a CGNAT address such as `100.64.0.1` that we do
  not operate.
- **Customers, vendors, projects** — an invented name, never a real one.

Screenshots count. If a terminal capture, a dashboard or a stack trace shows a
real hostname, address or path, crop it out or retake it against a local
instance — a redacted-in-a-comment screenshot is still a published one.

**This is enforced, not just requested.** The public tree is generated by a
fail-closed scrubber, and its policy carries a denylist for exactly these
classes: a commit containing one is either rewritten with a placeholder or the
export **aborts** (non-zero exit, no tree written) until the policy or the
commit is fixed. `scripts/publish/internal-infra-denylist.test.sh` replays that
denylist and runs in CI, so a regression in the policy fails the build.

If the exporter rejects your change, the fix is to remove the real value from
your commit — **never** to add an allowlist entry to wave it through.

## Adding a database change

`backend/prisma/schema.prisma` is the source of truth. Create a migration with

```bash
cd backend
npx prisma migrate dev --name describe_the_change
```

Commit the schema change **and** the generated migration. Migrations are applied
automatically by the self-host `migrate` service on `up`.

## Adding an MCP integration

Each provider connector package lives under `mcp/servers/<name>/` with its own
`package.json` and is compiled into the unified connector host under
`mcp/connectors/` (see [`mcp/README.md`](./mcp/README.md) and
[`docs/MCP_GATEWAY.md`](./docs/MCP_GATEWAY.md)). Follow the shape of an existing
connector under `mcp/servers/`, register it in `mcp/connectors/`, update
`docker-compose.selfhost.yml` (then re-render the published and air-gap compose
files), and document its environment variables in `selfhost.env.example` and
`docs/MCP_GATEWAY.md`.

## Commit messages and pull requests

- One logical change per pull request.
- Write the subject in the imperative mood: *"fix session replay on reconnect"*,
  not *"fixed"* or *"fixes"*.
- In the body, say **what was wrong**, **what you changed**, and **how you
  verified it**. Paste the command you ran and its result.
- Link the issue it closes.

## Licensing of contributions

Digby is dual-licensed (AGPL-3.0-or-later plus a commercial licence — see
[`LICENSE-COMMERCIAL.md`](./LICENSE-COMMERCIAL.md)). By submitting a
contribution you agree that Canada Quant Labs Inc. may license it under both.
If you contribute on behalf of an employer, you confirm you have authority to
grant that.

## Code of conduct

Participation is governed by the [Contributor Covenant](./CODE_OF_CONDUCT.md).
Report unacceptable behaviour to `conduct@canadaquantlabs.com`.
