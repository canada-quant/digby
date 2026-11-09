# Enterprise white-label branding (per organization)

> Phase 3 Enterprise — todo `9a19e00a`. Builds on the shared branding core
> (todo `d2d32b57`) and the Phase 2 instance branding packs (todo `61dc8aaf`).
> Licensing counterpart: [`ENTERPRISE_LICENSING.md`](./ENTERPRISE_LICENSING.md).

## 1. What this is

One **organization** gives its workspace its own identity: company name, full and
compact logos, light **and** dark variants, an animated spinner plus its
reduced-motion twin, favicon, PWA/app icons and an Apple touch icon. Uploads are
validated server-side, previewable by an admin before anyone else sees them, and
reversible.

There are now **three** branding layers, and the difference between them is the
whole feature:

| Layer | Scope | Who sets it | Where |
|---|---|---|---|
| Shipped / env core | the whole instance | operator env (`DIGBY_BRAND_*`) or the compiled default | `frontend/lib/branding/index.ts` |
| **Instance pack** | the whole instance | an instance ADMIN, at runtime | `branding/` (Phase 2) |
| **Tenant white-label** | ONE organization | an org OWNER/ADMIN | this feature |

**Precedence, stated once: tenant wins over instance.** An Enterprise customer
who has uploaded their own logo must not have it replaced by the operator's
seasonal skin — that is the entire point of white-label. A tenant that has
configured nothing keeps seeing the instance skin exactly as before (see §4).

## 2. Storage model

Two tables, additive migration `20261108061000_phase3_org_branding`:

- `org_branding_revisions` — one row per revision, `status` ∈
  `draft | active | archived`, carrying the sanitised text/theme `manifest`.
- `org_branding_assets` — the bytes, one row per `(revisionId, slot)`, with
  sniffed `mimeType`, dimensions and `sha256`.

Two design decisions do most of the work:

**A partial unique index enforces one active revision PER ORGANIZATION:**

```sql
CREATE UNIQUE INDEX "org_branding_revisions_one_active_per_org_idx"
    ON "org_branding_revisions"("organizationId") WHERE "status" = 'active';
```

Same technique the instance pack layer uses, but **partitioned by tenant** — that
difference is what makes this multi-tenant rather than global. Two concurrent
activations in one org cannot both win; two different orgs may each have their own
live branding, which is the point.

**Asset bytes are immutable once written.** Replacing a logo creates a NEW
revision. That is what makes rollback *exact* (§5) and what makes the `sha256` in
an ETag a truthful statement about what was validated.

## 3. Permissions

Two capabilities added to `org-access.ts`:

| Capability | OWNER | ADMIN | BILLING | MEMBER |
|---|:--:|:--:|:--:|:--:|
| `branding:read` | ✅ | ✅ | ❌ | ❌ |
| `branding:manage` | ✅ | ✅ | ❌ | ❌ |

**`branding:manage` follows `org:update`, NOT the `sso:manage` / `scim:manage` /
`licence:manage` ownership pattern.** The distinction is deliberate: those three
widen *who may get in* (an IdP, a provisioning credential, a seat cap). Branding
widens nobody's access — it changes what the tenant looks like to people already
inside it, which is the same class of power as renaming the workspace. An ADMIN
trusted to rename the tenant and run its roster is trusted to swap its logo.

The residual risk is real and is an **audit** problem rather than a capability
problem: an ADMIN can set a logo that impersonates another company, and the login
surface is where credential phishing lands. So activation is a `critical` ledger
action carrying the actor and each asset's `sha256`.

Withheld from BILLING (money, not visual identity) and from MEMBER — a preview of
an unannounced rebrand is often commercially sensitive (a new company name hits
the tagline before the press release).

Tenancy posture is inherited, not re-implemented: every handler calls
`requireOrgCapability`, so a **non-member gets 404** (no existence oracle) while an
in-tenant member lacking the capability gets **403** (they have already proven they
belong, so there is no tenancy fact left to hide).

### Audit actions (new `branding` category)

| Action | Severity | When |
|---|---|---|
| `branding.revision.created` | info | a draft is saved |
| `branding.assets.updated` | info | assets replaced on a draft |
| `branding.activated` | **critical** | a revision goes live |
| `branding.rolled_back` | info | back to a prior revision, or to Digby |
| `branding.revision.deleted` | info | a draft/archived revision removed |
| `branding.upload.rejected` | warn | the validator refused a file |
| `branding.entitlement.denied` | warn | the licence does not cover white-label |

Every emission is **best-effort**: a ledger outage must never change the outcome of
the mutation it observes, and there is a test that fails the ledger and asserts the
activation still returns 200.

## 4. Presence-driven default

**No active revision for an org ⇒ nothing changes.** `getActiveBranding` returns
`null`, `applyOrgBranding` returns its input untouched, and the client keeps
whatever it already had. Shipping this feature therefore cannot alter a single
existing tenant's appearance — the same rule the licence feature follows, and the
reason it is safe to deploy to a live instance.

It also means the **shipped Digby identity and the copyright line are never
removed**. The footer renders `© {year} {branding.name}`, so a white-labelled org
sees its own name there while terms and privacy pages keep their own notices; there
is no code path here that deletes a notice. Stated plainly because "white-label"
is often read as "strip the vendor's marks" — this does not, and under AGPL it must
not.

## 5. Preview and rollback

**Preview is a READ.** `GET /orgs/:orgId/branding/:revisionId/preview` writes
nothing — there is no status write on the path at all, so previewing a hundred
times leaves live branding byte-identical. A test asserts
`orgBrandingRevision.update` is never called. Draft assets are served through an
**authenticated** route (`branding:read` on that org); unlike an instance pack's
assets, a draft is never anonymous, because a preview of an unannounced rebrand must
not be fetchable by an outsider who guessed a uuid.

Preview renders both schemes and both motion modes at real dimensions, using the
**exact authenticated URLs a member's browser will load** rather than `data:` URLs —
a preview that passes while the real route 404s is the bug this avoids.

**Two rollback doors**, because they answer two questions:

- `POST /branding/:revisionId/rollback` — *"go back to what we had"*. Restores an
  archived revision. Its bytes were never rewritten, so the restored asset has the
  **same `sha256`** it had when last live. That is what "byte-identical" means here,
  and it is a property of the storage design, not a promise.
- `POST /branding/rollback` — *"stop white-labelling"*. Archives whatever is active
  and leaves no active row, so the org falls back to the shipped/instance identity.
  One `UPDATE`, so a half-applied rollback is impossible.

An **active** revision cannot be edited in place or deleted — visitors are being
served those bytes and rewriting them would make a cached ETag a lie. Create a new
revision, or roll back first.

## 6. The entitlement

`branding.whitelabel` was **registered but unwired** until this feature; it now
gates every **mutation** (create, update, activate, rollback ×2, delete). Refusals
are recorded (`licence.entitlement.denied`).

**Reads are deliberately not entitlement-gated.** An admin whose contract lapses
must still be able to *see* the branding they configured and the 403 that names what
to buy or install. Blacking out the read path would turn a commercial problem into
an "our settings page is broken" support ticket. Recorded as gap 3.

`holdsEntitlement` returns **true** when no licence is installed, so an unlicensed
instance — including every self-hosted install — sees no gate at all.

## 7. Surfaces

Admin: **Account → Admin → White-label** (`OrgBrandingSection.tsx`), separate from
**Branding packs**, which remains the instance-wide seasonal skin. Keeping two
entries makes the scope difference visible instead of leaving an operator to guess
which one paints their own workspace.

Runtime overlay, read by `BrandingProvider` on mount:

- `GET /branding/me` — the caller's own org's active branding.
- `GET /branding/me/asset/:slot` — its bytes, `private, immutable`, with
  `ETag: "<sha256>"`, `nosniff` and `script-src 'none'`-class CSP.

**There is no org id in either path, on purpose.** The frontend has no
organization context at all (no `/orgs/` call exists anywhere in `frontend/`), so
the server derives the org from the caller's own membership — the same
`isDefault`-first ordering `/orgs` uses. That is simpler *and* strictly safer:
there is no caller-controlled identifier, so there is no cross-tenant read to
defend against.

## 8. Honest gaps

1. **The pre-auth login page is not tenant-branded.** A logged-out visitor sends no
   cookie, so the server cannot know which tenant they belong to. Doing it needs a
   deployment-shape decision — per-tenant hostname, a slug in the URL, cookie scope,
   per-tenant TLS — not a branding one. Serving one tenant's logo to everyone was
   the alternative and it is worse. This is the single largest gap and it is the
   one customers will ask about first.
2. **Crawler-facing metadata is not rewritten mid-session.** Server-rendered
   `<title>`, OpenGraph/Twitter cards and the force-static PWA manifest stay on the
   deployed identity until the next build. The **document title and favicon ARE
   patched live** (both are DOM), which covers visible tab identity.
3. **Reads are not entitlement-gated** (§6) — deliberate, but it does mean a lapsed
   tenant can still *see* its branding.
4. **The one-active index and the FK cascades are proven structurally, not by the
   unit suite.** A mocked Prisma client cannot prove a real index exists; they are
   asserted by the migration file and `prisma validate` in the verify chain. No
   concurrent-activation race has been exercised against a real Postgres.
5. **No per-tenant CDN/URL isolation for assets.** Assets are served from the shared
   origin through an authenticated route, so they are not cacheable by a shared
   edge — correct for isolation, at the cost of per-user fetch latency.
6. **SVG is refused**, matching the Phase 2 Cloud posture: an SVG on a same-origin
   asset route can execute script. A tenant wanting a vector logo must export a PNG
   at the required sizes.
7. **Enforcement is contractual, not DRM** — as with the licence feature, a customer
   with source access can remove the check (AGPL).