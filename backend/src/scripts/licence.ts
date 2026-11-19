/**
 * LICENCE ISSUANCE CLI — the issuer-side half of Phase 3 licence management
 * (todo 0c7fedb5).
 *
 *   npm run licence:keygen -- --out /secure/licence-authority.pem
 *   npm run licence:issue  -- --key /secure/licence-authority.pem \
 *        --org acme-corp --seats 50 --entitlements sso.saml,sso.oidc,scim.provisioning \
 *        --support-tier priority --support-until 2027-11-01 --support-ref PO-4471 \
 *        --days 365
 *
 * ── THE PRIVATE KEY NEVER ENTERS THIS REPOSITORY ───────────────────────────
 * `--key` is read from wherever the issuer keeps it (a KMS-backed file, a
 * hardware token's export, an operator's secure store). This script REFUSES to
 * write a generated key anywhere inside the working tree, and refuses an `--out`
 * path inside it, because a licence authority's private key in a git object is
 * the same class of incident as committing a cloud credential — worse, actually:
 * it is the key that mints every customer's contract.
 *
 * ── WHY THIS IS A SCRIPT AND NOT A ROUTE ───────────────────────────────────
 * Issuance must happen where the private key is, and the key must never be on the
 * application server: a server that can MINT licences can mint one for any tenant,
 * which would make the whole asymmetry pointless. There is deliberately no admin
 * endpoint that signs. Signing is an offline, human-supervised act.
 *
 * ── WHY NO ARGUMENT-PARSING LIBRARY ────────────────────────────────────────
 * `yargs` resolves in node_modules only as an UNDECLARED transitive dependency
 * (nothing else in the tree imports it). Building a CLI on that is a latent break:
 * a future dependency bump that stops hoisting it takes the issuance tool down at
 * exactly the moment somebody needs to mint a licence. Twenty lines of parser
 * below has no such failure mode.
 */
import '../config/model-profile-boot'; // FIRST: MODEL_PROFILE must strip vendor keys before any module reads them
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import {
  LICENCE_ENTITLEMENTS,
  SUPPORT_TIERS,
  type LicencePayload,
  type SupportTier,
  signLicenceToken,
  verifyLicenceToken,
  resolveLicencePublicKeyKeyPem,
} from '../modules/crossmodel/org/licence.token';

const REPO_ROOT = resolve(__dirname, '..', '..', '..');

/** True when `p` would land inside the repository working tree. */
function insideRepo(p: string): boolean {
  const target = resolve(p);
  const rel = relative(REPO_ROOT, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Minimal `--flag value` / `--flag=value` parser. Every option this CLI accepts
 * takes a value, so there is no boolean handling to get wrong.
 */
function parseFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      fail(`unexpected argument: ${token}`);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq > -1) {
      out[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const name = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      fail(`--${name} requires a value`);
      continue;
    }
    out[name] = next;
    i++;
  }
  return out;
}

function fail(message: string): never {
  console.error(`✖ ${message}`);
  process.exit(2);
}

function isoDate(input: string, flag: string): string {
  const t = Date.parse(input);
  if (Number.isNaN(t)) fail(`${flag} is not a parseable date: "${input}" (use YYYY-MM-DD)`);
  return new Date(t).toISOString();
}

const USAGE = `Digby enterprise licence tool

  npm run licence:keygen -- --out <path-outside-repo>

  npm run licence:issue -- --key <private.pem> --org <tenant-slug> --seats <n> [options]

Options for issue:
  --entitlements   comma-separated: ${LICENCE_ENTITLEMENTS.join(',')}
  --support-tier   ${SUPPORT_TIERS.join('|')}            (default: none)
  --support-until  YYYY-MM-DD (support contract end)
  --support-ref    contract / PO reference
  --sla-hours      response-time promise, business hours
  --days           days until expiry                     (default: 365)
  --not-before     YYYY-MM-DD (start a future term)
  --id             explicit licence id                   (default: generated)
  --issuer         issuer name recorded in the token
  --notes          free-text notes for the customer
  --out            write the token to a file instead of stdout`;

function keygen(flags: Record<string, string>) {
  const out = flags.out;
  if (!out) fail('--out is required (where to write the PRIVATE key)');
  if (insideRepo(out)) {
    fail(
      `refusing to write a licence-authority PRIVATE key inside the repository (${out}).\n` +
        '  Choose a path outside the working tree, e.g. ~/digby-licence/authority.pem',
    );
  }
  if (existsSync(out)) fail(`${out} already exists — refusing to overwrite a signing key`);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, { mode: 0o600 });

  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  console.log('✔ private key written (mode 0600):', out);
  console.log('\nPublic key — bake this into the release build, or set it as');
  console.log('DIGBY_LICENCE_PUBLIC_KEY on instances that should trust this authority:\n');
  console.log(publicPem);
  console.log('KEEP THE PRIVATE KEY OFF THIS HOST ONCE THE PUBLIC HALF IS DEPLOYED.');
}

function issue(flags: Record<string, string>) {
  const missing = ['key', 'org', 'seats'].filter((k) => flags[k] === undefined);
  if (missing.length) fail(`missing required flag(s): ${missing.map((m) => `--${m}`).join(', ')}`);
  if (!existsSync(flags.key)) fail(`--key not found: ${flags.key}`);

  const seats = Number(flags.seats);
  if (!Number.isInteger(seats) || seats < 1) fail('--seats must be a positive integer');

  const tier = (flags['support-tier'] ?? 'none') as SupportTier;
  if (!SUPPORT_TIERS.includes(tier)) fail(`--support-tier must be one of: ${SUPPORT_TIERS.join(', ')}`);

  // Entitlements are validated against the registry THIS build knows. Issuing one
  // it does not know would be accepted (unknown names are ignored on read) but
  // would silently grant nothing — worse than a typo, because it looks issued.
  const requested = (flags.entitlements ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = requested.filter((e) => !(LICENCE_ENTITLEMENTS as readonly string[]).includes(e));
  if (unknown.length) {
    fail(`unknown entitlement(s): ${unknown.join(', ')}\n  known: ${LICENCE_ENTITLEMENTS.join(', ')}`);
  }

  const now = new Date();
  const days = Number(flags.days ?? 365);
  if (!Number.isInteger(days) || days < 1) fail('--days must be a positive integer');

  const slaRaw = flags['sla-hours'];
  const slaHours = slaRaw === undefined ? null : Number(slaRaw);
  if (slaHours !== null && (!Number.isFinite(slaHours) || slaHours < 0)) {
    fail('--sla-hours must be a non-negative number');
  }

  const payload: LicencePayload = {
    v: 1,
    id:
      flags.id ??
      `DL-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
    orgSlug: flags.org,
    edition: 'ENTERPRISE',
    seats,
    entitlements: requested,
    support: {
      tier,
      contractRef: flags['support-ref'] ?? null,
      until: flags['support-until'] ? isoDate(flags['support-until'], '--support-until') : null,
      slaHours,
    },
    issuedAt: now.toISOString(),
    notBefore: flags['not-before'] ? isoDate(flags['not-before'], '--not-before') : null,
    expiresAt: new Date(now.getTime() + days * 86_400_000).toISOString(),
    issuer: flags.issuer ?? 'Canada Quant Labs Inc.',
    notes: flags.notes ?? null,
  };

  const privatePem = readFileSync(flags.key, 'utf8');
  const token = signLicenceToken(payload, privatePem);

  // ── SELF-CHECK BEFORE HAND-OFF ────────────────────────────────────────────
  // Verify against the configured anchor when one is set, because that is what the
  // customer's instance will actually use. When no anchor is configured in this
  // shell we cannot know the target's trust root, so we skip the check and SAY SO
  // rather than printing a green tick we did not earn.
  if (process.env.DIGBY_LICENCE_PUBLIC_KEY) {
    const check = verifyLicenceToken(token, {
      publicKeyPem: resolveLicencePublicKeyKeyPem(),
      now,
      expectedOrgSlug: payload.orgSlug,
    });
    if (!check.ok) fail(`self-check FAILED (${check.code}) — the token would be refused by the instance.`);
    console.log('✔ self-check: verifies against DIGBY_LICENCE_PUBLIC_KEY in this shell');
  } else {
    console.log(
      '• self-check skipped: DIGBY_LICENCE_PUBLIC_KEY is not set in this shell, so the\n' +
        "  target instance's trust anchor is unknown here. Verify on the instance with\n" +
        '  POST /orgs/:orgId/licence/preview before installing.',
    );
  }

  if (flags.out) {
    if (insideRepo(flags.out)) fail(`refusing to write a licence token inside the repository (${flags.out})`);
    writeFileSync(flags.out, token + '\n');
    console.log('✔ token written:', flags.out);
  } else {
    console.log('\n' + token + '\n');
  }

  console.log(
    `\n${payload.id} · ${payload.orgSlug} · ${payload.edition} · ${payload.seats} seats\n` +
      `entitlements: ${payload.entitlements.join(', ') || '(none)'}\n` +
      `support: ${payload.support.tier}${payload.support.until ? ` until ${payload.support.until.slice(0, 10)}` : ''}\n` +
      `expires: ${payload.expiresAt.slice(0, 10)}`,
  );
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log(USAGE);
    process.exit(command ? 0 : 2);
  }
  const flags = parseFlags(rest);
  switch (command) {
    case 'keygen':
      keygen(flags);
      break;
    case 'issue':
      issue(flags);
      break;
    default:
      fail(`unknown command "${command}"\n\n${USAGE}`);
  }
}

main();