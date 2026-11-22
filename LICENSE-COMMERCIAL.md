# Digby Commercial License

Digby is **dual-licensed**.

Copyright (C) 2026 Canada Quant Labs Inc. All rights reserved.

---

## 1. The open-source licence (default)

Digby is made available under the **GNU Affero General Public License, version 3
or later (AGPL-3.0-or-later)**. The full text is in [`LICENSE`](./LICENSE).

You may use, study, modify and redistribute Digby under the AGPL at no charge,
provided you comply with its terms. The AGPL's central obligation is **§13**: if
you run a modified version of Digby and let other people interact with it over a
network, you must offer those users the Corresponding Source of your modified
version.

In plain English, if you:

- **self-host Digby for yourself or your own organisation** — the AGPL normally
  requires nothing of you beyond keeping the copyright notices intact;
- **modify Digby and expose it to users over a network** (a hosted service, a
  managed offering, an embedded product) — the AGPL requires you to publish your
  modifications under the AGPL.

Running Digby unmodified as a service is permitted under the AGPL. The
obligations attach to **modifications you distribute or operate for others**.

**MIT exceptions.** The client packages and device agents are licensed under the
MIT License, not the AGPL: `packages/api`, `packages/digby-cli`, `apps/mobile`,
`macos-app`, `windows-shell`, `windows-agent` and `imessage-agent`. Each carries
its own `LICENSE`. You need no commercial licence to embed or redistribute them.

## 2. The commercial licence (what the AGPL does not allow)

A **commercial licence** is available for organisations that need to do
something the AGPL does not permit, or that need contractual guarantees the AGPL
does not provide.

| Need | AGPL alone | Commercial licence |
|---|---|---|
| Embed Digby in a **closed-source** product or appliance | No (copyleft reaches your combined work) | Yes |
| Offer Digby as a **hosted/managed service without publishing your modifications** | No (§13 network obligation) | Yes |
| **Rebrand** and ship Digby inside your own commercial offering | No (must keep notices, publish changes) | Yes |
| **Indemnification**, warranty, and a support/SLA commitment | No (no warranty) | Yes |
| Guaranteed **security-notification** channel and patched-release window | No | Yes |
| **Enterprise features** (see below) maintained on a separate track | No | Yes |

### Enterprise tier

An enterprise edition is delivered under the commercial licence and adds
contractual cover plus operational support terms. It is important to be accurate
about what the open-source repository already contains: **single sign-on
(SAML 2.0 / OIDC), SCIM 2.0 provisioning, org-scoped role-based access control
beyond the per-project `viewer` / `editor` / `admin` roles, audit-log export with
a SIEM sink, and air-gapped deployment packaging all ship in this repository and
work without a commercial licence.** They are not withheld features.

The commercial edition adds what a contract — not a code path — can provide:
closed-source embedding, the right to operate a modified version without
publishing changes, warranty and indemnification, a named support/SLA commitment,
and a guaranteed security-notification channel with a patched-release window.

Enterprise deployments further gain **licence management**: an offline,
Ed25519-signed licence recording the licensed seat count, contract term and
support tier, verified locally with no network callout (so it works on a
zero-egress installation) and enforced at the configuration boundary. It is
**opt-in and fail-open** — an instance with no licence installed gates nothing,
which is precisely what keeps this repository a complete product.

This open-source repository is a complete, self-hostable product. The commercial
edition is for organisations that need those contractual terms.

## 3. Contributor licensing

By submitting a contribution to this repository you agree that Canada Quant Labs
Inc. may license your contribution under both the AGPL-3.0-or-later (for this
repository) and the commercial licence described above. This is what makes dual
licensing possible. See [`CONTRIBUTING.md`](./CONTRIBUTING.md).

If you are contributing on behalf of an employer, you confirm you have authority
to grant that licence.

## 4. Trademarks

The "Digby" name and logo are trademarks of Canada Quant Labs Inc. The licences
above grant rights to the **code**, not to the marks. You may not use the name or
logo in a way that suggests endorsement, or as the name of a redistributed
product, without written permission. Forking the code and giving your fork a
different name is always fine.

## 5. Contact

For commercial licensing, enterprise deployment, or trademark permission:

**Canada Quant Labs Inc.** — open an issue at
`https://github.com/canada-quant/digby/issues` marked `licensing`, or use the
private route in [`SECURITY.md`](./SECURITY.md) if the matter is sensitive.

---

*This document is a summary for convenience; it is not itself a licence grant.
The commercial licence terms are set out in a separate signed agreement. If this
summary and the AGPL text disagree about your AGPL rights, the AGPL text
controls.*

---

## 6. Licence history — earlier MIT releases

Commits published to `canada-quant/digby` before 2026-11-06 shipped an **MIT**
`LICENSE` file (carrying a leftover `Admin Dashboard Template` copyright line).
That was inconsistent with this document and with the project's intent, and it
has been corrected: `LICENSE` now holds the verbatim AGPL-3.0 text.

**This correction is not retroactive, and we do not claim it is.** A licence
already granted cannot be revoked. Anyone who obtained Digby under those earlier
commits may continue to use, modify and redistribute **that** code under the MIT
terms that accompanied it. The AGPL-3.0-or-later applies to the repository from
this release forward, and to every subsequent commit.

If you are relying on the earlier MIT grant, pin your dependency to a commit
before 2026-11-06 and keep the MIT notice that came with it.
