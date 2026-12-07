/**
 * User-added MCP servers (ticket e294f9a4; AGT-7) — the one-click template
 * catalogue's invariants: every pre-filled URL passes the same URL guard a
 * user's own entry does, every template names the vendor doc it was confirmed
 * on, and (AGT-7) every template DECLARES its auth, scopes, read / write
 * tools, network egress and air-gap fitness; local (stdio) templates pin an
 * exact package version and are admin-only; air-gap mode hides exactly the
 * templates that need egress.
 */

import { MCP_SERVER_TEMPLATES, LOCAL_PLACEHOLDER_RE, materializeLocalArgs, templateById, templatesForInstance } from './user-mcp-templates';
import { AUTOMATION_PROVIDERS } from './automation-bridge';
import { assertUserMcpUrl } from './url-guard';
import { downloadsAtRuntime } from '../connectors/airgap';

const EXACT_SEMVER = /^\d+\.\d+\.\d+$/;

describe('MCP quick-start templates', () => {
  it('ids are unique and stable; templateById resolves them', () => {
    const ids = MCP_SERVER_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ['github', 'linear', 'notion', 'sentry', 'cloudflare', 'stripe', 'supabase', 'atlassian', 'asana', 'zapier', 'custom',
      'airtable', 'gitlab', 'hubspot', 'box', 'dropbox', 'zoom', 'calendly', 'trello',
      'filesystem', 'postgres-readonly', 'mysql-readonly', 'mongodb-readonly', 'notion-local', 'todoist', 'monday', 'shopify-dev', 'brave-search',
      'bridge-n8n', 'bridge-node-red', 'bridge-activepieces']) {
      expect(templateById(id)?.id).toBe(id);
    }
    expect(templateById('nope')).toBeNull();
    expect(templateById(null)).toBeNull();
  });

  it('a remote template either carries a URL that passes the URL guard, or is marked URL required; local templates carry none', () => {
    for (const t of MCP_SERVER_TEMPLATES) {
      if (t.kind === 'local') {
        expect(t.url).toBeNull();
        expect(t.transport).toBe('stdio');
        continue;
      }
      if (t.url === null) {
        expect(t.urlRequired).toBe(true);
        continue;
      }
      expect(t.urlRequired).toBe(false);
      expect(() => assertUserMcpUrl(t.url!)).not.toThrow();
    }
  });

  it('every template names an https vendor doc + a verification date; token kinds name their header; oauth explains itself', () => {
    for (const t of MCP_SERVER_TEMPLATES) {
      expect(t.docsUrl).toMatch(/^https:\/\//);
      expect(t.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(t.name.length).toBeGreaterThan(1);
      expect(t.description.length).toBeGreaterThan(10);
      if (t.auth.kind === 'bearer' || t.auth.kind === 'optional_bearer' || t.auth.kind === 'header') expect(t.auth.headerName).toBeTruthy();
      if (t.auth.kind === 'oauth') expect(t.auth.note).toBeTruthy();
      if (t.auth.kind === 'env') {
        expect(t.kind).toBe('local');
        expect(t.auth.envName).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
      }
    }
  });

  it('AGT-7 schema: every template declares auth + scopes, read / write tools, network egress and air-gap fitness', () => {
    for (const t of MCP_SERVER_TEMPLATES) {
      expect(['remote', 'local', 'bridge']).toContain(t.kind);
      expect(['none', 'optional_bearer', 'bearer', 'header', 'oauth', 'env']).toContain(t.auth.kind);
      expect(Array.isArray(t.auth.scopes)).toBe(true);
      expect(Array.isArray(t.tools.read)).toBe(true);
      expect(Array.isArray(t.tools.write)).toBe(true);
      expect(t.tools.read.length + t.tools.write.length).toBeGreaterThan(0);
      for (const line of [...t.tools.read, ...t.tools.write, ...t.auth.scopes]) expect(typeof line === 'string' && line.trim().length > 0).toBe(true);
      expect(['vendor_cloud', 'your_server', 'local_only']).toContain(t.network);
      expect(typeof t.downloadsAtRuntime).toBe('boolean');
      expect(typeof t.airgap).toBe('boolean');
      expect(typeof t.adminOnly).toBe('boolean');
      // Air-gap fitness is DERIVED, never hand-waved: no vendor cloud, no runtime download.
      expect(t.airgap).toBe(t.network !== 'vendor_cloud' && !t.downloadsAtRuntime);
      // Local servers run a program on the Digby host: admin only. Nothing else is.
      expect(t.adminOnly).toBe(t.kind === 'local');
    }
  });

  it('local (stdio) templates pin an EXACT package version, start with npx (so they are marked as downloading at runtime), and declare their placeholders', () => {
    const locals = MCP_SERVER_TEMPLATES.filter((t) => t.kind === 'local');
    expect(locals.length).toBeGreaterThanOrEqual(8);
    for (const t of locals) {
      expect(t.local).toBeDefined();
      const l = t.local!;
      expect(l.command).toBe('npx');
      expect(l.version).toMatch(EXACT_SEMVER);
      expect(l.args).toContain(`${l.package}@${l.version}`);
      // No floating spec anywhere in the command line.
      for (const a of l.args) expect(a).not.toMatch(/@(latest|next|\^|~)|@\d+$/);
      expect(t.downloadsAtRuntime).toBe(true);
      expect(downloadsAtRuntime(l.command, l.args)).toBe(true);
      const placeholders = l.args.map((a) => a.match(LOCAL_PLACEHOLDER_RE)?.[1]).filter(Boolean);
      expect(placeholders.sort()).toEqual((l.placeholders ?? []).map((p) => p.key).sort());
      for (const f of l.env ?? []) {
        expect(f.name).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
        if (f.fixed) expect(f.default).toBeTruthy();
      }
      if (t.auth.kind === 'env') expect((l.env ?? []).map((f) => f.name)).not.toContain(t.auth.envName);
    }
  });

  it('a local template materializes with its placeholders filled — and refuses an empty, multi-line or option-looking value', () => {
    const fs = templateById('filesystem')!;
    expect(materializeLocalArgs(fs, { folder: '/srv/docs' })).toEqual(['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '--read-only', '/srv/docs']);
    expect(() => materializeLocalArgs(fs, {})).toThrow(/Fill in/);
    expect(() => materializeLocalArgs(fs, { folder: '/a\n/b' })).toThrow(/single line/);
    expect(() => materializeLocalArgs(fs, { folder: '--write' })).toThrow(/must not start/);
    expect(() => materializeLocalArgs(templateById('github')!, {})).toThrow(/not a local/);
  });

  it('bridge templates name a registered automation provider; only wired providers are connectable', () => {
    const bridges = MCP_SERVER_TEMPLATES.filter((t) => t.kind === 'bridge');
    expect(bridges.map((t) => t.bridge?.provider).sort()).toEqual(['activepieces', 'n8n', 'node_red']);
    for (const t of bridges) {
      const p = AUTOMATION_PROVIDERS.find((x) => x.id === t.bridge!.provider)!;
      expect(p).toBeDefined();
      expect(t.network).toBe('your_server');
      expect(t.airgap).toBe(true);
      expect(p.supported).toBe(true);
      expect(t.auth.kind === 'oauth').toBe(p.authKind === 'oauth');
    }
  });

  it('AIR-GAP: templatesForInstance hides exactly the templates that need egress (vendor cloud or a runtime download)', () => {
    const all = templatesForInstance({ airgap: false });
    expect(all.length).toBe(MCP_SERVER_TEMPLATES.length);
    const gapped = templatesForInstance({ airgap: true });
    expect(gapped.length).toBeGreaterThan(0);
    expect(gapped.length).toBeLessThan(all.length);
    for (const t of gapped) {
      expect(t.network).not.toBe('vendor_cloud');
      expect(t.downloadsAtRuntime).toBe(false);
    }
    const ids = gapped.map((t) => t.id);
    expect(ids).toEqual(expect.arrayContaining(['bridge-n8n', 'bridge-node-red', 'gitlab', 'custom']));
    for (const hidden of ['github', 'stripe', 'filesystem', 'postgres-readonly', 'notion-local', 'zapier']) expect(ids).not.toContain(hidden);
  });

  it('the vetted additions cover the commonly requested apps', () => {
    const names = MCP_SERVER_TEMPLATES.map((t) => t.name.toLowerCase()).join(' | ');
    for (const app of ['notion', 'linear', 'jira', 'todoist', 'trello', 'hubspot', 'stripe', 'airtable', 'dropbox', 'box', 'zoom', 'calendly', 'shopify', 'postgresql', 'mysql', 'folder']) {
      expect(names).toContain(app);
    }
  });
});
