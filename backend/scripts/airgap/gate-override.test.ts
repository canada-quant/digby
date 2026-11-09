/**
 * gate-override.test.ts — pins that the generated no-egress compose override
 * actually REMOVES egress, not just relabels the stack (Enterprise Phase 3,
 * todo e1578987).
 *
 * THE DEFECT THIS EXISTS TO KILL (gate run 42421237490, 2026-11-07T22:49Z)
 *   That run got further than any before it — `Start the stack` PASSED and L0
 *   PASSED — and then L1 failed with a finding that is REAL, not cosmetic:
 *
 *     backend network: digby-selfhost_digby-network
 *     ::error::backend is not on the internal network
 *
 *   `digby-network` is the BASE compose's own network — `driver: bridge`, which
 *   HAS a gateway. The override only ADDED `int` to each service and never
 *   neutralised that bridge, so the "air-gapped" deployment still had a live
 *   egress path and the gate was proving nothing about egress. Compose merges a
 *   service's `networks` list by APPENDING, and it cannot DELETE a network, so
 *   adding `int` alongside `digby-network` leaves the service on both.
 *
 * WHY THE FIX IS SHAPED THIS WAY
 *   The override redefines EVERY base network as `internal: true`. That makes
 *   the answer independent of the merge rule:
 *
 *     - if compose REPLACES the list: the service is on `int`            (internal)
 *     - if compose APPENDS:          the service is on `int` + base net,
 *                                    and BOTH are internal              (internal)
 *
 *   Every path ends with egress dead. That is the whole point, and it is fragile
 *   enough to deserve a test rather than a comment.
 *
 * LEGS
 *   G1 every base network is redefined `internal: true` (the fix itself)
 *   G2 `int` exists and is `internal: true`
 *   G3 exactly ONE non-internal network (`edge`), and caddy is the only service
 *      on it — caddy is the single permitted dual-homed hop
 *   G4 no service other than caddy is attached to any non-internal network
 *   G5 every service in the base compose appears in the override (a service
 *      added later and forgotten would silently land on the default bridge,
 *      which has a gateway)
 *   G6 the generator REFUSES a compose with no caddy
 *   G7 POSITIVE CONTROL: the real committed compose renders, and renders with
 *      the base network neutralised — so G1/G5 are not asserting on a fixture
 *      that no longer resembles the shipped file
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// __dirname = <repo>/backend/scripts/airgap -> three up is the repo root.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const GENERATOR = path.join(REPO_ROOT, 'scripts', 'airgap', 'gate-override.mjs');
const COMPOSE = path.join(REPO_ROOT, 'docker-compose.airgap.yml');

/**
 * The generator is ESM (.mjs) and jest does not transform it, so importing it
 * throws "Cannot use import statement outside a module". Shell out — the same
 * pattern the sibling suites use.
 */
function render(composePath: string): string {
  return execFileSync(process.execPath, [GENERATOR, '--compose', composePath], {
    encoding: 'utf8',
  });
}

/** Split the rendered override into its `services:` and `networks:` sections. */
function sections(text: string): { services: string; networks: string } {
  const idx = text.indexOf('\nnetworks:\n');
  return {
    services: idx >= 0 ? text.slice(0, idx) : text,
    networks: idx >= 0 ? text.slice(idx) : '',
  };
}

/** `name: { internal: boolean }` for every network the override declares. */
function declaredNetworks(networksSection: string): Record<string, string> {
  const out: Record<string, string> = {};
  let current: string | null = null;
  for (const line of networksSection.split('\n')) {
    const top = line.match(/^ {2}([a-z][a-z0-9_-]*):\s*$/);
    if (top) { current = top[1]; out[current] = ''; continue; }
    const internal = line.match(/^ {4}internal:\s*(\S+)\s*$/);
    if (internal && current) out[current] = internal[1];
  }
  return out;
}

/** `service -> [networks]` from the rendered override's services section. */
function serviceNetworks(servicesSection: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let current: string | null = null;
  let inNetworks = false;
  for (const line of servicesSection.split('\n')) {
    const svc = line.match(/^ {2}([a-z][a-z0-9_-]*):\s*$/);
    if (svc) { current = svc[1]; out[current] = []; inNetworks = false; continue; }
    if (/^ {4}networks:\s*$/.test(line)) { inNetworks = true; continue; }
    if (inNetworks && current) {
      const net = line.match(/^ {6}-\s+([a-z][a-z0-9_-]*)\s*$/);
      if (net) out[current].push(net[1]);
      else inNetworks = false;
    }
  }
  return out;
}

describe('air-gap gate override actually kills egress', () => {
  const real = render(COMPOSE);
  const { services, networks } = sections(real);
  const nets = declaredNetworks(networks);
  const svcNets = serviceNetworks(services);

  it('G1 — every network the BASE compose declares is redefined internal', () => {
    const base = readFileSync(COMPOSE, 'utf8');
    // Pull the base compose's top-level network names.
    const baseNets: string[] = [];
    let inNetworks = false;
    for (const line of base.split('\n')) {
      if (/^networks:\s*$/.test(line)) { inNetworks = true; continue; }
      if (inNetworks && /^[a-zA-Z_]/.test(line) && !/^networks:/.test(line)) break;
      const m = inNetworks ? line.match(/^ {2}([a-z][a-z0-9_-]*):\s*$/) : null;
      if (m) baseNets.push(m[1]);
    }
    // Guard against a vacuous pass.
    expect(baseNets.length).toBeGreaterThan(0);
    for (const b of baseNets) {
      expect([b, nets[b]]).toEqual([b, 'true']);
    }
  });

  it("G2 — the internal network exists and is internal", () => {
    expect(nets.int).toBe('true');
  });

  it('G3 — exactly one non-internal network, and only caddy is on it', () => {
    const nonInternal = Object.entries(nets)
      .filter(([, v]) => v !== 'true')
      .map(([k]) => k);
    expect(nonInternal).toEqual(['edge']);
    const onEdge = Object.entries(svcNets)
      .filter(([, list]) => list.includes('edge'))
      .map(([k]) => k);
    expect(onEdge).toEqual(['caddy']);
  });

  it('G4 — NO service other than caddy touches a non-internal network', () => {
    const offenders: string[] = [];
    for (const [svc, list] of Object.entries(svcNets)) {
      if (svc === 'caddy') continue;
      for (const n of list) {
        if (nets[n] !== 'true') offenders.push(`${svc} -> ${n}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('G5 — every service in the base compose is covered by the override', () => {
    const base = readFileSync(COMPOSE, 'utf8');
    const baseSvcs: string[] = [];
    let inServices = false;
    for (const line of base.split('\n')) {
      if (/^services:\s*$/.test(line)) { inServices = true; continue; }
      if (inServices && /^[a-zA-Z_]/.test(line) && !/^services:/.test(line)) break;
      const m = inServices ? line.match(/^ {2}([a-z][a-z0-9_-]*):\s*$/) : null;
      if (m) baseSvcs.push(m[1]);
    }
    expect(baseSvcs.length).toBeGreaterThan(5);
    const missing = baseSvcs.filter((s) => !(s in svcNets));
    expect(missing).toEqual([]);
  });

  it('G6 — the generator REFUSES a compose with no caddy (the single hop)', () => {
    const noCaddy = 'services:\n  backend:\n    image: x:1\nnetworks:\n  n:\n    driver: bridge\n';
    const tmp = path.join(REPO_ROOT, 'backend', '.gate-override-nocaddy.yml');
    // Written by the test itself and removed immediately: this is a fixture, not
    // a repo artifact.
    require('node:fs').writeFileSync(tmp, noCaddy);
    try {
      let failed = false;
      try {
        render(tmp);
      } catch (err: unknown) {
        failed = true;
        expect(String((err as { stderr?: string }).stderr ?? err)).toContain('caddy');
      }
      expect(failed).toBe(true);
    } finally {
      require('node:fs').rmSync(tmp, { force: true });
    }
  });

  it('G7 — positive control: the real compose renders and its base net is neutralised', () => {
    expect(real).toContain('services:');
    expect(real).toContain('digby-network:');
    expect(real).toMatch(/digby-network:\n\s+internal: true/);
    // backend must never be handed the non-internal network.
    expect(svcNets.backend).toEqual(['int']);
  });
});