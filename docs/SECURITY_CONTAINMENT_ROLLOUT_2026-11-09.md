# Security auto-containment — consolidation and rollback note (goal 6c5459d9)

**Last updated: 2026-11-09.** Covers the attack-BREADTH detection and
self-containment slices, the guest arm, and the production feeder that finally
armed them.

> **Read this before touching containment.** Two facts decide every rollback and
> every future change: (1) automatic containment is **self**-containment only —
> it acts on the identity that is *proven to be acting*, never on a person the
> request merely names; and (2) the kill switch is one env var and it stops the
> **automatic action only** — detection, telemetry and alerts keep firing.

---

## 1. What shipped, in order

| Slice | Content | State |
|---|---|---|
| #2775 / #2783 | Attack-breadth detector: pure policy leaf (`security-attack-detector.ts`) + incident service (`security-incident.service.ts`) | merged |
| #2785 | Author repair on the detector | merged `59fb04cb` |
| #2795 / #2797 | Ops harnesses in CI; guard comment-blind-proof | merged |
| #2815 | Guest-session containment arm, run-cancel only | merged `e64f14cb` |
| #2818 | Seam fixtures: middleware → attack-detector | merged `5a3149cb` |
| *(this note's slice)* | **Production feeder for `authenticated_burst`** (`middleware/authz-denial-signal.ts`) — the piece that had no production emitter | see §2 |

### The dormancy this slice ends

Both self-containment predicates (`securitySignalMaySelfContain`,
`securitySignalMaySelfContainGuest`) answer true **only** for
`authenticated_burst`. Before this slice, the two production feeders emitted
only `account_enumeration` (error-handler, failed logins) and `forged_token`
(auth-signal, rejected JWTs) — **both deliberately never containable**, because
the identity they name is attacker-typed. The machinery was correct, tested and
**unreachable**. Nothing was broken; nothing fired either.

---

## 2. How containment is reached now (and why it is here, not there)

**Path:** a signature-verified session (`req.user`, set only by the
`authenticate` / `optionalAuthenticate` / `authenticatePlatform` middleware after
JWT verification) is denied on a chat that **exists** and to which it has **no
relationship** (`access === 'none'`) → `reportAuthzDenial` →
`observeSecurityAttackSignal({ signal: 'authenticated_burst', actorUserId })` →
distinct-target set per fixed 15-min window → above the cap (default **12**,
strict `>`) → `revokeAllUserAccess(actor)` + cancel that actor's runs.

**Why not the service layer.** The authorization primitive
(`getChatAccess` / the 403-404 throw in `getChatById`) sees every denial, and is
the obvious seam. It is **refuted**: an in-loop agent tool call reaches it
carrying the **chat owner's** user id, byte-identical to that owner's own HTTP
request. A supervisor dispatching its own roster is indistinguishable there from
a sweep, so wiring containment at that point would revoke the **fleet owner's**
sessions and cancel their runs on ordinary fleet work. An SSE send also runs the
whole agent turn inside the originating request's async context, so no
request-scoped "am I in HTTP?" flag separates the two. Presence of a verified
Express session is the only structural discriminator — tool executors have no
Express request, and `executePlatformTool` converts AppErrors into tool-result
strings, so the tool leg cannot reach the feeder.

**What is not counted, on purpose:** the `access !== 'none'` 403 (a signed-in
member attempting a write on a chat in their own project) — ordinary overreach
with an innocent explanation; and `exists: false` (phantom ids are usually random
UUIDs and would inflate breadth for anyone).

### The guest arm is NOT wired — recorded gap

`observeSecurityAttackSignal` accepts `guestSessionId` and the detector has a
guest containment set, but **no production caller passes one**. This is
deliberate, and it is a **gap, not an oversight**:

- `crossmodel.controller.ts` resolves a guest session id as
  `?sessionId query || registered body || cookie || randomUUID()` — the **cookie
  is last**, so it is consulted only when the attacker-nameable channels are both
  absent. A caller cannot honestly attest "cookie possession" for a value the
  same request may have supplied in its query string.
- `GUEST_SESSION_ID_RE` is **shape-only** (`8-4-4-4-12` hex) — no signature, no
  server-side session row.
- `rate-limit.service.ts` says so itself when it declines to key a quota on it:
  *"the cm_session cookie is client-controlled and trivially rotated"*.

Wiring the guest arm on today's evidence would hand an attacker a guest-run
cancel lever against any visitor whose id they can observe. **To arm it, one of
these must land first:** a server-side session row the server itself created and
can look up, or a **signed** cookie whose value the server can verify. Then pass
`guestSessionId` **only** when the id came exclusively from that verified
channel.

---

## 3. Rollback

### 3.1 Stop the automatic action — no deploy required (first move)

```bash
SECURITY_AUTO_CONTAINMENT_DISABLED=1   # then restart the backend container
```

This stops **only** the machine acting on its own judgement. Detection,
`security_attack_observe` telemetry rows, redacted alerts and every **manual**
admin control keep working. That asymmetry is deliberate: a kill switch must
never be able to leave an operator powerless.

Revert with `SECURITY_AUTO_CONTAINMENT_DISABLED=0` (or unset) + restart.

> Also available, for the detector as a whole:
> `SECURITY_ATTACK_MAX_DISTINCT_TARGETS` raises/lowers the cap (floored at 3 so a
> misconfigured low value cannot alarm on one person retrying their password).

### 3.2 Roll the code back

The containment slices carry **no migration** — no schema change, so §5.3 of
`docs/SUPPORT_RUNBOOK.md` ("the schema does not roll back") does not bite here.
Roll back the application image/revision per `SUPPORT_RUNBOOK.md` §5.1 / §5.2.

**Order matters within the code:** roll back the **feeder** first (this slice) if
you want to silence the signal, because the detector and service are inert
without it. Rolling back the service while the feeder still emits is harmless —
the feeder's import fails and it swallows the error by design (fire-and-forget,
never turns a denial into a 500) — but you lose visibility rather than regain it.

### 3.3 What rollback does NOT undo

Revoked sessions stay revoked and cancelled runs stay cancelled. Containment is
**not** transactional and there is no "un-revoke": a contained user simply signs
in again (that is the whole reason false-positive cost is bounded). If a
containment was wrong, the remedy is a note to the affected person, not a
restore.

---

## 4. Operating it

- **The detector is quiet at rest.** `security_attack_observe` returning **0
  rows in 24h** is the correct resting state, *not* evidence the arm is broken.
  Rows appear only when a window crosses the cap.
- **One incident per source per window.** A 200-target sweep files **one** row and
  runs containment **once** (NX trip marker). This is why you cannot count "how
  many attacks" from row count.
- **Rows are redacted by construction:** hashes and counts only — no email, no IP
  in the clear, no token, no message prose. The `targets8` field is short hash
  prefixes.
- **A red alert with `pending: true`** was emitted *before* containment was
  attempted. It does not claim an action; the CONTAINED line that follows does.

## 5. Known limits (do not overstate this feature)

- It contains the **actor**, and only when the actor is proven. It is not a
  ban, not an IP block, and it never deactivates an account — those stay manual
  admin actions.
- A legitimate owner opening **>12 distinct foreign chats in 15 minutes** could
  self-trip. Mitigations: strict `>` cap, one incident per window, and the kill
  switch. Watch the false-positive rate in the telemetry before considering any
  widening.
- The **guest arm is unwired** (§2). Guest sessions are detected and alerted
  where a feeder exists, but cannot be contained automatically today.