/**
 * Per-chat lead-seat override (WI-O #4c, 2026-09-25) — the pure pick
 * validator against the Digby seat's pick set (built-ins from
 * builtInOptionsFor('chat_orchestrator') + [coding]-flagged registry models,
 * legacy ids aliased forward) and the run-time override rule (never on
 * supervisor chats).
 *
 * CHAT-3 (the composer's model picker): the instance's model POLICY on top of
 * the pick set — MODEL_PROFILE=sovereign refuses hosted models, and
 * FRONTIER_SEATS_REFUSE=1 refuses frontier-class ones — read by the write gate,
 * the picker's option list and the run path's re-check.
 */

const mockBuiltInOptionsFor = jest.fn((_key: string): string[] => ['kimi-k3', 'glm-5.3', 'deepseek-flash', 'qwen3.6-27b']);
const mockResolveRoleModel = jest.fn(async (_key: string): Promise<string> => 'kimi-k3');
jest.mock('../../crossmodel/model-endpoints/model-roles.service', () => ({
  __esModule: true,
  builtInOptionsFor: (...a: any[]) => mockBuiltInOptionsFor(...(a as [string])),
  resolveRoleModel: (...a: any[]) => mockResolveRoleModel(...(a as [string])),
}));
const mockResolveRegistryModel = jest.fn(async (_spec: string, _userId?: string): Promise<any> => null);
jest.mock('../../crossmodel/model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: any[]) => mockResolveRegistryModel(...(a as [string, string?])),
}));
// CHAT-3: the picker's options walk the SAME catalog the admin Auto-pools editor reads.
const mockListChatModelCatalog = jest.fn(async (): Promise<any[]> => []);
jest.mock('../../crossmodel/model-endpoints/model-catalog', () => ({
  __esModule: true,
  listChatModelCatalog: () => mockListChatModelCatalog(),
}));

import {
  resolveChatLeadPick, validateChatLeadPick, chatLeadOverrideForRun, chatLeadBuiltInOptions,
  chatLeadPolicyRefusal, listChatLeadOptions, chatLeadRunRefusal, chatLeadSeatModel,
} from './chat-lead-model';

const POLICY_ENVS = ['MODEL_PROFILE', 'FRONTIER_SEATS_REFUSE', 'SOVEREIGN_EGRESS_ALLOW_HOSTS'] as const;
const savedPolicyEnv = Object.fromEntries(POLICY_ENVS.map((k) => [k, process.env[k]]));

beforeEach(() => {
  jest.clearAllMocks();
  mockResolveRegistryModel.mockReset();
  mockResolveRegistryModel.mockImplementation(async () => null);
  for (const k of POLICY_ENVS) delete process.env[k];
});
afterAll(() => {
  for (const k of POLICY_ENVS) {
    if (savedPolicyEnv[k] !== undefined) process.env[k] = savedPolicyEnv[k]!;
    else delete process.env[k];
  }
});

/** A registry resolution shaped like resolveRegistryModel's (the fields the policy reads). */
const reg = (baseUrl: string, extra: Record<string, unknown> = {}) => ({ coding: true, chatCapable: true, baseUrl, url: `${baseUrl}/chat/completions`, ...extra });

describe('resolveChatLeadPick — the Digby seat\'s own pick set', () => {
  it('accepts every built-in the seat offers and asks the SEAT list (chat_orchestrator), not a frontend list', async () => {
    expect(await resolveChatLeadPick('deepseek-flash', 'u1')).toBe('deepseek-flash');
    expect(await resolveChatLeadPick(' glm-5.3 ', 'u1')).toBe('glm-5.3');
    expect(mockBuiltInOptionsFor).toHaveBeenCalledWith('chat_orchestrator');
  });

  it('aliases legacy ids forward the way resolveOneCodingPick does', async () => {
    expect(await resolveChatLeadPick('kimi-k2.6')).toBe('kimi-k3');
    expect(await resolveChatLeadPick('glm-5.2')).toBe('glm-5.3');
    expect(await resolveChatLeadPick('deepseek-v4-pro')).toBe('deepseek-flash');
    expect(await resolveChatLeadPick('deepseek-v4-flash')).toBe('deepseek-flash');
  });

  it('refuses ids the seat does not offer (a utility model, a frontier id, garbage, empty)', async () => {
    expect(await resolveChatLeadPick('glm-5.3-flash')).toBeNull();
    expect(await resolveChatLeadPick('gpt-5.6-sol')).toBeNull();
    expect(await resolveChatLeadPick('not-a-model')).toBeNull();
    expect(await resolveChatLeadPick('')).toBeNull();
    expect(await resolveChatLeadPick(null)).toBeNull();
    expect(mockResolveRegistryModel).not.toHaveBeenCalled();
  });

  it('a "<label>:<modelId>" spec resolves ONLY to an enabled registry model flagged [coding] (assertAssignable\'s chat-seat rule)', async () => {
    mockResolveRegistryModel.mockResolvedValueOnce({ coding: true });
    expect(await resolveChatLeadPick('ollama:llama4', 'u1')).toBe('ollama:llama4');
    expect(mockResolveRegistryModel).toHaveBeenCalledWith('ollama:llama4', 'u1');
    mockResolveRegistryModel.mockResolvedValueOnce({ coding: false });
    expect(await resolveChatLeadPick('ollama:embed-only', 'u1')).toBeNull();
    mockResolveRegistryModel.mockResolvedValueOnce(null);
    expect(await resolveChatLeadPick('gone:model', 'u1')).toBeNull();
    mockResolveRegistryModel.mockRejectedValueOnce(new Error('registry down'));
    expect(await resolveChatLeadPick('ollama:llama4', 'u1')).toBeNull(); // fail closed on a write
  });

  it('chatLeadBuiltInOptions mirrors the seat list (used in refusal messages)', async () => {
    expect(await chatLeadBuiltInOptions()).toEqual(['kimi-k3', 'glm-5.3', 'deepseek-flash', 'qwen3.6-27b']);
  });
});

describe('chatLeadOverrideForRun — what the run honours', () => {
  it('a stored pick on a plain chat is honoured; blank / missing / null rows are not', () => {
    expect(chatLeadOverrideForRun({ leadModel: 'deepseek-flash' })).toBe('deepseek-flash');
    expect(chatLeadOverrideForRun({ leadModel: '  ' })).toBeNull();
    expect(chatLeadOverrideForRun({ leadModel: null })).toBeNull();
    expect(chatLeadOverrideForRun({})).toBeNull();
    expect(chatLeadOverrideForRun(null)).toBeNull();
  });

  it('supervisor chats (fleet or project) NEVER honour the column — they resolve their own seats', () => {
    expect(chatLeadOverrideForRun({ leadModel: 'deepseek-flash', isSupervisor: true })).toBeNull();
    expect(chatLeadOverrideForRun({ leadModel: 'deepseek-flash', isProjectSupervisor: true })).toBeNull();
  });
});

// ── CHAT-3: the instance's model POLICY on top of the pick set ───────────────
describe('validateChatLeadPick — MODEL_PROFILE=sovereign (only self-hosted endpoints)', () => {
  beforeEach(() => { process.env.MODEL_PROFILE = 'sovereign'; });

  it('every built-in is refused — a hosted vendor model with its key stripped at boot — with a policy sentence', async () => {
    for (const id of ['kimi-k3', 'glm-5.3', 'deepseek-flash', 'qwen3.6-27b']) {
      expect(await validateChatLeadPick(id, 'u1')).toMatchObject({ ok: false, reason: 'sovereign', message: expect.stringContaining('MODEL_PROFILE=sovereign') });
      expect(await resolveChatLeadPick(id, 'u1')).toBeNull();
    }
    // A legacy alias is judged as the model it aliases to — still refused.
    expect(await validateChatLeadPick('kimi-k2.6')).toMatchObject({ ok: false, reason: 'sovereign' });
  });

  it('an id the seat never offered stays "not_offered" (unknown values are not dressed up as policy)', async () => {
    expect(await validateChatLeadPick('gpt-5.6-sol')).toEqual({ ok: false, reason: 'not_offered' });
    expect(await validateChatLeadPick('   ')).toEqual({ ok: false, reason: 'not_offered' });
  });

  it('a registry model on a SELF-HOSTED host is accepted (the sovereign happy path)', async () => {
    mockResolveRegistryModel.mockResolvedValueOnce(reg('http://10.0.0.7:8000/v1'));
    expect(await validateChatLeadPick('sovereign:qwen3-32b', 'u1')).toEqual({ ok: true, spec: 'sovereign:qwen3-32b' });
    expect(mockResolveRegistryModel).toHaveBeenCalledWith('sovereign:qwen3-32b', 'u1');
  });

  it('a registry model whose endpoint is a HOSTED model API is refused (an endpoint saved before the switch)', async () => {
    mockResolveRegistryModel.mockResolvedValueOnce(reg('https://api.deepseek.com/v1'));
    expect(await validateChatLeadPick('legacy:deepseek-chat', 'u1'))
      .toMatchObject({ ok: false, reason: 'sovereign', message: expect.stringContaining('api.deepseek.com') });
  });

  it('SOVEREIGN_EGRESS_ALLOW_HOSTS lets an operator-allowed host through, exactly like the egress guard', async () => {
    process.env.SOVEREIGN_EGRESS_ALLOW_HOSTS = 'api.deepseek.com';
    mockResolveRegistryModel.mockResolvedValueOnce(reg('https://api.deepseek.com/v1'));
    expect(await validateChatLeadPick('legacy:deepseek-chat', 'u1')).toEqual({ ok: true, spec: 'legacy:deepseek-chat' });
  });

  it('chatLeadBuiltInOptions is empty (refusal messages never suggest a hosted built-in)', async () => {
    expect(await chatLeadBuiltInOptions()).toEqual([]);
  });
});

describe('validateChatLeadPick — hosted profile and FRONTIER_SEATS_REFUSE', () => {
  it('hosted (the default) keeps the pre-CHAT-3 answers: built-ins and an open registry model pass', async () => {
    expect(await validateChatLeadPick('deepseek-flash', 'u1')).toEqual({ ok: true, spec: 'deepseek-flash' });
    mockResolveRegistryModel.mockResolvedValueOnce(reg('https://api.deepseek.com/v1'));
    expect(await validateChatLeadPick('gw:deepseek-chat', 'u1')).toEqual({ ok: true, spec: 'gw:deepseek-chat' });
  });

  it('a frontier-class registry model is refused ONLY under FRONTIER_SEATS_REFUSE=1 (the Digby seat\'s save-time rule)', async () => {
    const frontier = () => reg('https://gateway.example.test/v1', { governanceClass: 'frontier' });
    mockResolveRegistryModel.mockResolvedValueOnce(frontier());
    expect(await validateChatLeadPick('gw:claude-x', 'u1')).toEqual({ ok: true, spec: 'gw:claude-x' }); // observe-only default
    process.env.FRONTIER_SEATS_REFUSE = '1';
    mockResolveRegistryModel.mockResolvedValueOnce(frontier());
    expect(await validateChatLeadPick('gw:claude-x', 'u1'))
      .toMatchObject({ ok: false, reason: 'frontier', message: expect.stringContaining('FRONTIER_SEATS_REFUSE=1') });
    // An OPEN model on the same instance is unaffected.
    mockResolveRegistryModel.mockResolvedValueOnce(reg('https://gateway.example.test/v1'));
    expect(await validateChatLeadPick('gw:qwen3-32b', 'u1')).toEqual({ ok: true, spec: 'gw:qwen3-32b' });
  });

  it('chatLeadPolicyRefusal is pure over (spec, registry facts, env)', () => {
    expect(chatLeadPolicyRefusal('deepseek-flash', null, {})).toBeNull();
    expect(chatLeadPolicyRefusal('deepseek-flash', null, { MODEL_PROFILE: 'sovereign' })).toMatchObject({ reason: 'sovereign' });
    expect(chatLeadPolicyRefusal('x:y', { baseUrl: 'https://api.openai.com/v1' }, { MODEL_PROFILE: 'sovereign' })).toMatchObject({ reason: 'sovereign' });
    expect(chatLeadPolicyRefusal('x:y', { baseUrl: 'http://ollama:11434/v1' }, { MODEL_PROFILE: 'sovereign' })).toBeNull();
    expect(chatLeadPolicyRefusal('x:y', { baseUrl: 'https://api.openai.com/v1' }, {})).toBeNull();
  });
});

describe('listChatLeadOptions — the picker offers exactly what the write gate accepts', () => {
  const card = (spec: string, extra: Record<string, unknown> = {}) => ({
    spec, name: spec.replace(':', ' · '), source: spec.includes(':') ? 'registry' : 'builtin', vision: false, servable: true, ...extra,
  });

  it('hosted: servable built-ins the seat offers + accepted registry models; unservable / utility / alias / non-chat cards are dropped', async () => {
    mockListChatModelCatalog.mockResolvedValueOnce([
      card('kimi-k3', { servable: false }), // no MOONSHOT key on this box
      card('deepseek-flash', { vision: true }),
      card('kimi-k2.6'), // a legacy alias of kimi-k3 — never listed under the old id
      card('glm-5.3-flash'), // a utility built-in the Digby seat does not offer
      card('vllm:qwen3-32b'),
      card('vllm:qwen3-32b'), // duplicate card
      card('vllm:retired', { servable: false }),
      card('other:embed-only'),
    ]);
    mockResolveRegistryModel.mockImplementation(async (spec: string) => (spec === 'vllm:qwen3-32b' ? reg('http://vllm:8000/v1') : spec === 'other:embed-only' ? { coding: false } : null));
    expect(await listChatLeadOptions('u1')).toEqual([
      { spec: 'deepseek-flash', name: 'deepseek-flash', source: 'builtin', vision: true },
      { spec: 'vllm:qwen3-32b', name: 'vllm · qwen3-32b', source: 'registry', vision: false },
    ]);
    // Registry models resolve through the USER-scoped lookup (instance rows + the user's own).
    expect(mockResolveRegistryModel).toHaveBeenCalledWith('vllm:qwen3-32b', 'u1');
  });

  it('sovereign: no built-in and no hosted-host endpoint is ever offered', async () => {
    process.env.MODEL_PROFILE = 'sovereign';
    mockListChatModelCatalog.mockResolvedValueOnce([card('deepseek-flash'), card('sovereign:qwen3-32b'), card('legacy:deepseek-chat')]);
    mockResolveRegistryModel.mockImplementation(async (spec: string) => (spec === 'sovereign:qwen3-32b' ? reg('http://10.0.0.7:8000/v1') : reg('https://api.deepseek.com/v1')));
    expect((await listChatLeadOptions('u1')).map((o) => o.spec)).toEqual(['sovereign:qwen3-32b']);
  });

  it('FRONTIER_SEATS_REFUSE=1: a frontier-class endpoint model is never offered', async () => {
    process.env.FRONTIER_SEATS_REFUSE = '1';
    mockListChatModelCatalog.mockResolvedValueOnce([card('gw:claude-x'), card('gw:qwen3-32b')]);
    mockResolveRegistryModel.mockImplementation(async (spec: string) => reg('https://gateway.example.test/v1', spec === 'gw:claude-x' ? { governanceClass: 'frontier' } : {}));
    expect((await listChatLeadOptions('u1')).map((o) => o.spec)).toEqual(['gw:qwen3-32b']);
  });

  it('a catalog failure answers an empty list (never throws into the route)', async () => {
    mockListChatModelCatalog.mockRejectedValueOnce(new Error('db down'));
    expect(await listChatLeadOptions('u1')).toEqual([]);
  });

  it('chatLeadSeatModel is the Digby seat\'s live resolution (the "Default" hint), null on a hiccup', async () => {
    expect(await chatLeadSeatModel()).toBe('kimi-k3');
    expect(mockResolveRoleModel).toHaveBeenCalledWith('chat_orchestrator');
    mockResolveRoleModel.mockRejectedValueOnce(new Error('store down'));
    expect(await chatLeadSeatModel()).toBeNull();
  });
});

describe('chatLeadRunRefusal — the run path re-checks a STORED pick', () => {
  it('hosted profile, no frontier refusal: nothing to refuse', async () => {
    expect(await chatLeadRunRefusal('deepseek-flash', 'u1')).toBeNull();
    mockResolveRegistryModel.mockResolvedValueOnce(reg('https://api.deepseek.com/v1'));
    expect(await chatLeadRunRefusal('gw:deepseek-chat', 'u1')).toBeNull();
  });

  it('sovereign: a built-in pick saved before the switch is refused without any lookup', async () => {
    process.env.MODEL_PROFILE = 'sovereign';
    expect(await chatLeadRunRefusal('deepseek-flash', 'u1')).toContain('MODEL_PROFILE=sovereign');
    expect(mockResolveRegistryModel).not.toHaveBeenCalled();
  });

  it('sovereign: a hosted-host registry pick is refused; a self-hosted one runs', async () => {
    process.env.MODEL_PROFILE = 'sovereign';
    mockResolveRegistryModel.mockResolvedValueOnce(reg('https://api.moonshot.ai/v1'));
    expect(await chatLeadRunRefusal('legacy:kimi', 'u1')).toContain('api.moonshot.ai');
    mockResolveRegistryModel.mockResolvedValueOnce(reg('http://10.0.0.7:8000/v1'));
    expect(await chatLeadRunRefusal('sovereign:qwen3-32b', 'u1')).toBeNull();
  });

  it('FRONTIER_SEATS_REFUSE=1: a frontier pick saved while governance was observe-only is refused at run', async () => {
    process.env.FRONTIER_SEATS_REFUSE = '1';
    mockResolveRegistryModel.mockResolvedValueOnce(reg('https://gateway.example.test/v1', { governanceClass: 'frontier' }));
    expect(await chatLeadRunRefusal('gw:claude-x', 'u1')).toContain('FRONTIER_SEATS_REFUSE=1');
  });

  it('a registry lookup error or an unresolvable spec answers null (the seat pre-flight names that case)', async () => {
    process.env.MODEL_PROFILE = 'sovereign';
    mockResolveRegistryModel.mockRejectedValueOnce(new Error('db down'));
    expect(await chatLeadRunRefusal('sovereign:qwen3-32b', 'u1')).toBeNull();
    mockResolveRegistryModel.mockResolvedValueOnce(null);
    expect(await chatLeadRunRefusal('gone:model', 'u1')).toBeNull();
  });
});
