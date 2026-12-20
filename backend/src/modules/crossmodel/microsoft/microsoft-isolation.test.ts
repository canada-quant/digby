/**
 * AGT-3 — isolation:
 *  - OFF BY DEFAULT: with no MS_GRAPH_CLIENT_ID the agent is offered no
 *    Microsoft tool and no prompt line, while the write NAMES stay classified
 *    (worker denial, SUP-1); with it set, the admin's MS_GRAPH_FEATURES filters
 *    which tools exist.
 *  - SOVEREIGN PROFILE: Graph and the identity platform are external hosts the
 *    egress guard does NOT treat as model APIs — exactly like Google
 *    Workspace — and the Graph client goes through the GUARDED global fetch
 *    (resolved at call time), so the guard sees every request it makes.
 */
import { isHostedModelHost, isSelfHostedModelHost, installSovereignEgressGuard, SovereignEgressRefusedError } from '../../../config/model-profile';
import { graphRequest, __setGraphDepsForTests } from './graph-client';
import { makeFakeFetch } from './__fixtures__/fake-fetch';
import { FAKE_ACCESS_TOKEN } from './__fixtures__/graph-fixtures';

function loadSchema(env: Record<string, string | undefined>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  let mod: typeof import('../../digby/coding/integration-tool-schema') | undefined;
  try {
    jest.isolateModules(() => { mod = require('../../digby/coding/integration-tool-schema'); });
  } finally {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
  return mod!;
}

const MS = /^(outlook|teams|onedrive|sharepoint)_/;

describe('off by default', () => {
  it('no client id → no Microsoft tool in the agent\'s schema, yet the write names stay classified', () => {
    const m = loadSchema({ MS_GRAPH_CLIENT_ID: undefined, MS_GRAPH_FEATURES: undefined });
    expect(m.microsoftGraphToolsEnabled()).toBe(false);
    expect(m.INTEGRATION_TOOL_NAMES.filter((n) => MS.test(n))).toEqual([]);
    expect(m.isIntegrationTool('outlook_search_mail')).toBe(false);
    for (const w of m.MICROSOFT_WRITE_TOOL_NAMES) expect(m.INTEGRATION_WRITE_TOOL_NAMES.has(w)).toBe(true);
  });
  it('client id set → all 21 tools offered', () => {
    const m = loadSchema({ MS_GRAPH_CLIENT_ID: 'test-client-id', MS_GRAPH_FEATURES: undefined });
    expect(m.INTEGRATION_TOOL_NAMES.filter((n) => MS.test(n))).toHaveLength(21);
    expect(m.isIntegrationTool('teams_post_channel_message')).toBe(true);
  });
  it('MS_GRAPH_FEATURES=mail,files → only Outlook mail + OneDrive/SharePoint tools exist', () => {
    const m = loadSchema({ MS_GRAPH_CLIENT_ID: 'test-client-id', MS_GRAPH_FEATURES: 'mail,files' });
    const names = m.INTEGRATION_TOOL_NAMES.filter((n) => MS.test(n));
    expect(names.some((n) => n.startsWith('teams_'))).toBe(false);
    expect(names).not.toContain('outlook_list_events');
    expect(names).toEqual(expect.arrayContaining(['outlook_search_mail', 'outlook_send_mail', 'onedrive_read_file', 'sharepoint_search_files']));
  });
});

describe('sovereign profile egress', () => {
  const realFetch = globalThis.fetch;
  const saved = process.env.MODEL_PROFILE;
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (saved === undefined) delete process.env.MODEL_PROFILE; else process.env.MODEL_PROFILE = saved;
    __setGraphDepsForTests(null);
  });

  it('Graph and the identity platform are not hosted model APIs (the Google Workspace rule)', () => {
    for (const h of ['graph.microsoft.com', 'login.microsoftonline.com', 'contoso.sharepoint.com', 'contoso-my.sharepoint.com']) {
      expect(isHostedModelHost(h)).toBe(false);
      expect(isSelfHostedModelHost(h, {} as NodeJS.ProcessEnv)).toBe(true);
    }
    for (const h of ['www.googleapis.com', 'gmail.googleapis.com']) expect(isHostedModelHost(h)).toBe(false);
    // …while Azure-hosted MODEL endpoints are still refused
    expect(isHostedModelHost('contoso.openai.azure.com')).toBe(true);
    expect(isHostedModelHost('contoso.cognitiveservices.azure.com')).toBe(true);
  });

  it('with MODEL_PROFILE=sovereign and the guard installed, a Graph call passes through the guarded global fetch; a model host is refused', async () => {
    const fake = makeFakeFetch([{ match: /graph\.microsoft\.com\/v1\.0\/me/, json: { id: 'x' } }]);
    globalThis.fetch = fake.fetch;
    installSovereignEgressGuard();
    process.env.MODEL_PROFILE = 'sovereign';
    expect(globalThis.fetch).not.toBe(fake.fetch); // the guard wrapped it
    __setGraphDepsForTests(null); // no injected fetch — the client must use the (guarded) global
    await expect(graphRequest(FAKE_ACCESS_TOKEN, '/me', { operation: 'profile read' })).resolves.toEqual({ id: 'x' });
    expect(fake.calls).toHaveLength(1);
    await expect(globalThis.fetch('https://api.openai.com/v1/models')).rejects.toBeInstanceOf(SovereignEgressRefusedError);
    expect(fake.calls).toHaveLength(1);
  });
});
