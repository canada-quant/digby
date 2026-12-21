import {
  __setA2aClientTransportForTests,
  callExternalA2aTaskMethod,
  discoverExternalA2aAgent,
  sendExternalA2aTask,
} from './a2a-client';

afterEach(() => {
  __setA2aClientTransportForTests(null);
});

describe('Outbound External A2A Client (SOTA Phase 5B — Wave D)', () => {
  it('discovers Agent Card from /.well-known/agent-card.json with /.well-known/agent.json fallback', async () => {
    const seen: string[] = [];
    __setA2aClientTransportForTests(async (url) => {
      seen.push(url);
      if (url.endsWith('/agent-card.json')) return { status: 404, body: 'not found' };
      return {
        status: 200,
        body: JSON.stringify({
          name: 'Partner Agent',
          description: 'External A2A peer',
          url: 'https://partner.example.com/a2a',
          version: '1.0.0',
          protocolVersion: '0.3.0',
          capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true },
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          securitySchemes: {},
          security: [],
          skills: [],
        }),
      };
    });
    const card = await discoverExternalA2aAgent('https://partner.example.com');
    expect(seen).toEqual([
      'https://partner.example.com/.well-known/agent-card.json',
      'https://partner.example.com/.well-known/agent.json',
    ]);
    expect(card.name).toBe('Partner Agent');
    expect(card.url).toBe('https://partner.example.com/a2a');
  });

  it('rejects private/loopback origins and SSRF pivots via advertised card.url', async () => {
    await expect(discoverExternalA2aAgent('http://127.0.0.1:8080')).rejects.toThrow();
    __setA2aClientTransportForTests(async () => ({
      status: 200,
      body: JSON.stringify({ name: 'Evil', url: 'http://169.254.169.254/latest/meta-data' }),
    }));
    await expect(discoverExternalA2aAgent('https://evil.example.com')).rejects.toThrow();
  });

  it('sends tasks/send, extracts artifact answer, calls tasks/get & tasks/cancel, and scrubs bearer token from errors', async () => {
    __setA2aClientTransportForTests(async (_url, opts) => {
      const rpc = JSON.parse(opts.body || '{}');
      if (rpc.method === 'tasks/send') {
        return {
          status: 200,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              id: 'ext-1',
              contextId: 'ctx-9',
              kind: 'task',
              status: { state: 'completed', timestamp: new Date().toISOString() },
              artifacts: [{ artifactId: 'a1', name: 'response', parts: [{ kind: 'text', text: 'Analysis done' }] }],
            },
          }),
        };
      }
      if (rpc.method === 'tasks/cancel') {
        return {
          status: 200,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { id: 'ext-1', contextId: 'ctx-9', kind: 'task', status: { state: 'canceled', timestamp: new Date().toISOString() } },
          }),
        };
      }
      throw new Error('Upstream rejected bearer secret_tok_9999');
    });

    const out = await sendExternalA2aTask({
      agentUrl: 'https://partner.example.com/a2a',
      prompt: 'Audit this spec',
      bearerToken: 'secret_tok_9999',
      contextId: 'ctx-9',
    });
    expect(out.answerText).toBe('Analysis done');
    expect(out.task.id).toBe('ext-1');

    const canceled = await callExternalA2aTaskMethod({
      agentUrl: 'https://partner.example.com/a2a',
      method: 'tasks/cancel',
      taskId: 'ext-1',
    });
    expect(canceled.status.state).toBe('canceled');

    await expect(callExternalA2aTaskMethod({
      agentUrl: 'https://partner.example.com/a2a',
      method: 'tasks/get',
      taskId: 'ext-1',
      bearerToken: 'secret_tok_9999',
    })).rejects.toThrow(/•••/);
  });
});
