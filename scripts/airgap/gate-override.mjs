#!/usr/bin/env node
/**
 * gate-override.mjs — emit the compose override that puts the stack on an
 * INTERNAL docker network, for the no-egress gate (Enterprise Phase 3,
 * todo e1578987).
 *
 * WHY A GENERATED OVERRIDE AND NOT A HAND-WRITTEN FILE
 *   The override must name EVERY service in docker-compose.airgap.yml. A service
 *   added to the stack later and forgotten here would silently land on the
 *   DEFAULT bridge network — which has a gateway and therefore egress — and the
 *   gate would pass while no longer proving anything. Generating the list from
 *   the compose file makes that omission impossible: either the script covers a
 *   service or it fails by name.
 *
 * THE TOPOLOGY
 *   `int`  — `internal: true`: no gateway, no NAT, no DNS forwarder. Everything
 *            that could plausibly phone home lives here.
 *   `edge` — a normal bridge, so the test runner can reach the app.
 *
 *   ONLY caddy is dual-homed. `--internal` forbids published ports, so a
 *   single-service hop is the only way to serve HTTP to the runner while keeping
 *   every other container unable to resolve or connect to anything external.
 *
 * ── THE BUG THAT MADE THIS FILE LIE (gate run 42421237490, 2026-11-07T22:49Z) ──
 *   The first version of this override only ADDED `int` to each service. The gate
 *   then failed L1 with:
 *
 *     backend network: digby-selfhost_digby-network
 *     ::error::backend is not on the internal network
 *
 *   `digby-network` is the BASE compose's own network — `driver: bridge`, which
 *   HAS a gateway. Adding `int` alongside it did not remove that attachment, so
 *   the "no egress" deployment kept a live egress path through the bridge, and
 *   the whole gate would have been proving nothing. The security property was
 *   never established; only the label changed.
 *
 *   The fix does NOT depend on whether compose REPLACES or APPENDS a service's
 *   `networks` list (the merge semantics are easy to get wrong, and getting them
 *   wrong is silent). Instead the override redefines EVERY network the base
 *   compose declares as `internal: true`, and adds exactly one non-internal
 *   network (`edge`) attached to caddy alone. So:
 *
 *     - if compose REPLACES: the service is on `int`                      → internal
 *     - if compose APPENDS: the service is on `int` + `digby-network`,
 *       and BOTH are internal                                            → internal
 *
 *   Every path through the merge rules ends with egress dead. That is the only
 *   reason this shape is correct, and it is why the base network is redefined
 *   here rather than removed (a network cannot be removed by an override).
 *
 *   The published port is NOT set here: the base compose already maps
 *   `${SELFHOST_BIND_ADDR}:${SELFHOST_PORT}:8080`, so the gate sets those two
 *   env values instead of fighting compose's port-merge semantics (!override).
 *
 * USAGE
 *   node scripts/airgap/gate-override.mjs [--compose <f>] [--out <f>]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

const DEFAULT_COMPOSE = path.join(REPO_ROOT, 'docker-compose.airgap.yml');
/** The one service allowed to touch the outside world, because it must serve us. */
export const EDGE_SERVICE = 'caddy';

/** Every `service:` key under `services:` in the compose text. */
export function serviceNames(text) {
  const names = [];
  let inServices = false;
  for (const line of text.split('\n')) {
    if (/^services:\s*$/.test(line)) { inServices = true; continue; }
    if (inServices && /^[a-zA-Z_]/.test(line) && !/^services:/.test(line)) break;
    const m = inServices ? line.match(/^ {2}([a-z][a-z0-9_-]*):\s*$/) : null;
    if (m) names.push(m[1]);
  }
  return names;
}

/**
 * Every network the BASE compose declares under its top-level `networks:` key.
 *
 * These are the ones that can carry a gateway. An override cannot DELETE a
 * network, so the only way to make one harmless is to redefine it here — which
 * is exactly what renderOverride does.
 */
export function declaredNetworks(text) {
  const out = [];
  let inNetworks = false;
  for (const line of text.split('\n')) {
    if (/^networks:\s*$/.test(line)) { inNetworks = true; continue; }
    // Any other top-level key ends the block.
    if (inNetworks && /^[a-zA-Z_]/.test(line) && !/^networks:/.test(line)) break;
    const m = inNetworks ? line.match(/^ {2}([a-z][a-z0-9_-]*):\s*$/) : null;
    if (m) out.push(m[1]);
  }
  return out;
}

export function renderOverride(composeText) {
  const names = serviceNames(composeText);
  if (!names.length) {
    throw new Error('gate-override: no services found — the compose is not what this expects');
  }
  if (!names.includes(EDGE_SERVICE)) {
    throw new Error(
      `gate-override: the compose has no "${EDGE_SERVICE}" service. The runner reaches the ` +
      'app through it; without it the gate cannot serve HTTP at all.',
    );
  }
  // Every network the BASE compose declares must be neutralised. If the base
  // attaches a service to a bridge and this override leaves that bridge with a
  // gateway, the deployment keeps an egress path no matter what else is added.
  const baseNetworks = declaredNetworks(composeText);
  const lines = [
    '# GENERATED by scripts/airgap/gate-override.mjs — do not hand-edit.',
    '#',
    '# Puts every service on an --internal network (no gateway, no NAT, no DNS',
    '# forwarder) and dual-homes ONLY caddy so the runner can reach the app.',
    '# This is what makes "no egress" a property of the deployment rather than a',
    '# claim about the runner.',
    '#',
    '# Every network the base compose declares is REDEFINED as internal here, so',
    '# the result is internal whether compose replaces or appends service network',
    '# lists. See the header for the gate run that failed before this existed.',
    'services:',
  ];
  for (const n of names) {
    if (n === EDGE_SERVICE) {
      lines.push(`  ${n}:`);
      lines.push('    networks:');
      lines.push('      - int');
      // caddy keeps every base network too: it is the only dual-homed hop and it
      // must still reach postgres/backend on the network they were created with.
      for (const b of baseNetworks) lines.push(`      - ${b}`);
      lines.push('      - edge');
    } else {
      lines.push(`  ${n}:`);
      lines.push('    networks:');
      lines.push('      - int');
    }
  }
  lines.push('networks:');
  lines.push('  int:');
  lines.push('    internal: true');
  for (const b of baseNetworks) {
    lines.push(`  ${b}:`);
    lines.push('    internal: true');
  }
  lines.push('  edge:');
  lines.push('    driver: bridge');
  return `${lines.join('\n')}\n`;
}

function main() {
  const args = process.argv.slice(2);
  const cIdx = args.indexOf('--compose');
  const oIdx = args.indexOf('--out');
  const compose = cIdx >= 0 ? args[cIdx + 1] : DEFAULT_COMPOSE;
  if (cIdx >= 0 && !compose) { console.error('gate-override: --compose needs a path'); process.exit(2); }

  let out;
  try {
    out = renderOverride(readFileSync(compose, 'utf8'));
  } catch (err) {
    console.error(String(err.message ?? err));
    process.exit(2);
  }
  if (oIdx >= 0) {
    const dest = args[oIdx + 1];
    if (!dest) { console.error('gate-override: --out needs a path'); process.exit(2); }
    writeFileSync(dest, out);
    console.log(`gate-override: wrote ${dest}`);
    return;
  }
  process.stdout.write(out);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}