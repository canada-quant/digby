/**
 * Phase 4B / G17 — MCP OAuth 2.1 + PKCE (S256) + Dynamic Client Registration
 * unit tests.
 *
 * Covers:
 *  - RFC 9728 Protected Resource Metadata → RFC 8414 Authorization Server Metadata discovery
 *  - Strict HTTPS + SSRF rejection (HTTP, loopback, RFC 1918, link-local, CGNAT,
 *    cloud metadata IPs/hosts, malicious discovered endpoints, HTTP redirects)
 *  - RFC 7591 Dynamic Client Registration + callback redirect URI pinning
 *  - Full PKCE S256 start → callback round-trip with verifier/challenge proof
 *  - HMAC-SHA256 signed state tampering, expiry, and single-use replay rejection
 *  - Redis single-use state store consumption
 *  - Token encryption via Digby's `google/crypto.ts` and automatic/single-flight refresh
 */

import {
  assertPinnedMcpRedirectUri,
  assertSafeMcpOAuthUrl,
  completeMcpOAuthCallback,
  computePkceChallenge,
  createRedisMcpOAuthStateStore,
  decryptToken,
  discoverMcpOAuthMetadata,
  encryptToken,
  generatePkceVerifier,
  mcpOAuthCallbackUrl,
  McpOAuthError,
  refreshMcpOAuthToken,
  registerDynamicOAuthClient,
  startMcpOAuthFlow,
  __resetMcpOAuthStateForTests,
  type McpOAuthFetch,
  type McpOAuthFetchResponse,
  type McpOAuthServerPersistence,
} from './mcp-oauth.service';
import type { StoredMcpServer } from './user-mcp.store';

const TEST_ENC_KEY = 'a'.repeat(64);
const TEST_JWT_SECRET = 'mcp-oauth-unit-test-secret-0123456789abcdef';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const SERVER_ID = '22222222-2222-4222-8222-222222222222';
const MCP_SERVER_URL = 'https://mcp.notion.example/v1/mcp';
const AUTH_SERVER_ORIGIN = 'https://auth.notion.example';

const ENV_SNAPSHOT = { ...process.env };

function jsonResponse(body: unknown, status = 200): McpOAuthFetchResponse {
  const raw = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => raw,
    json: async () => body,
  };
}

function createServerStore(initial?: StoredMcpServer): {
  store: McpOAuthServerPersistence;
  rows: Map<string, StoredMcpServer>;
} {
  const rows = new Map<string, StoredMcpServer>();
  if (initial) rows.set(`${initial.userId}:${initial.id}`, initial);
  return {
    rows,
    store: {
      async getServer(userId, serverId) {
        const s = rows.get(`${userId}:${serverId}`);
        return s ? (JSON.parse(JSON.stringify(s)) as StoredMcpServer) : null;
      },
      async putServer(server) {
        rows.set(`${server.userId}:${server.id}`, JSON.parse(JSON.stringify(server)));
      },
    },
  };
}

function makeStoredServer(): StoredMcpServer {
  const now = '2026-12-02T23:00:00.000Z';
  return {
    id: SERVER_ID,
    userId: USER_ID,
    name: 'Notion MCP',
    slug: 'notion_mcp',
    urlEnc: 'enc-url',
    urlDisplay: MCP_SERVER_URL,
    transport: 'auto',
    command: null,
    args: null,
    authHeader: '',
    authEnc: null,
    authPreview: null,
    enabled: true,
    machineWrites: false,
    disabledTools: [],
    templateId: 'notion',
    createdAt: now,
    updatedAt: now,
  };
}

beforeEach(() => {
  process.env = {
    ...ENV_SNAPSHOT,
    GOOGLE_TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY,
    JWT_SECRET: TEST_JWT_SECRET,
    FRONTEND_URL: 'https://digby.ai',
  };
  delete process.env.USER_MCP_ALLOW_HTTP;
  delete process.env.USER_MCP_ALLOW_PRIVATE_HOSTS;
  __resetMcpOAuthStateForTests();
});

afterAll(() => {
  process.env = ENV_SNAPSHOT;
});

describe('SSRF & HTTPS URL guard (assertSafeMcpOAuthUrl)', () => {
  it('accepts public HTTPS URLs', () => {
    expect(assertSafeMcpOAuthUrl('https://mcp.notion.example/v1/mcp').toString()).toBe('https://mcp.notion.example/v1/mcp');
    expect(assertSafeMcpOAuthUrl('https://auth.linear.app/oauth/token').toString()).toBe('https://auth.linear.app/oauth/token');
  });

  it('rejects plain http:// and non-HTTPS schemes even if USER_MCP_ALLOW_HTTP=1', () => {
    process.env.USER_MCP_ALLOW_HTTP = '1';
    for (const bad of [
      'http://mcp.example.com/oauth',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'ftp://files.example.com/meta',
    ]) {
      expect(() => assertSafeMcpOAuthUrl(bad)).toThrow(McpOAuthError);
    }
  });

  it('rejects loopback, RFC1918 private, link-local, CGNAT, cloud metadata, and local hostnames even when USER_MCP_ALLOW_PRIVATE_HOSTS=1', () => {
    process.env.USER_MCP_ALLOW_PRIVATE_HOSTS = '1';
    const blocked = [
      'https://127.0.0.1/oauth',
      'https://10.0.0.5/oauth',
      'https://172.16.10.2/oauth',
      'https://192.168.1.10/oauth',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.100.100.200/latest/meta-data/',
      'https://100.64.0.1/tailnet',
      'https://[::1]/oauth',
      'https://[fd00:ec2::254]/latest/meta-data',
      'https://[fe80::1]/oauth',
      'https://localhost/oauth',
      'https://sub.localhost/oauth',
      'https://redis.internal/oauth',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://postgres/oauth',
      'https://user:pass@mcp.example.com/oauth',
    ];
    for (const url of blocked) {
      expect(() => assertSafeMcpOAuthUrl(url)).toThrow(McpOAuthError);
    }
  });
});

describe('RFC 9728 + RFC 8414 metadata discovery', () => {
  it('discovers PRM (path-scoped → root fallback) and AS metadata', async () => {
    const seenUrls: string[] = [];
    const fetchFn: McpOAuthFetch = async (url) => {
      seenUrls.push(url);
      if (url === 'https://mcp.notion.example/.well-known/oauth-protected-resource/v1/mcp') {
        return jsonResponse({ error: 'not_found' }, 404);
      }
      if (url === 'https://mcp.notion.example/.well-known/oauth-protected-resource') {
        return jsonResponse({
          resource: MCP_SERVER_URL,
          authorization_servers: [AUTH_SERVER_ORIGIN],
          scopes_supported: ['mcp:read', 'mcp:write'],
        });
      }
      if (url === `${AUTH_SERVER_ORIGIN}/.well-known/oauth-authorization-server`) {
        return jsonResponse({
          issuer: AUTH_SERVER_ORIGIN,
          authorization_endpoint: `${AUTH_SERVER_ORIGIN}/authorize`,
          token_endpoint: `${AUTH_SERVER_ORIGIN}/token`,
          registration_endpoint: `${AUTH_SERVER_ORIGIN}/register`,
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      }
      return jsonResponse({}, 404);
    };

    const meta = await discoverMcpOAuthMetadata(MCP_SERVER_URL, fetchFn);
    expect(seenUrls).toEqual([
      'https://mcp.notion.example/.well-known/oauth-protected-resource/v1/mcp',
      'https://mcp.notion.example/.well-known/oauth-protected-resource',
      `${AUTH_SERVER_ORIGIN}/.well-known/oauth-authorization-server`,
    ]);
    expect(meta).toMatchObject({
      resource: MCP_SERVER_URL,
      issuer: AUTH_SERVER_ORIGIN,
      authorizationEndpoint: `${AUTH_SERVER_ORIGIN}/authorize`,
      tokenEndpoint: `${AUTH_SERVER_ORIGIN}/token`,
      registrationEndpoint: `${AUTH_SERVER_ORIGIN}/register`,
      scopesSupported: ['mcp:read', 'mcp:write'],
      codeChallengeMethodsSupported: ['S256'],
    });
  });

  it('blocks SSRF when PRM advertises a private/metadata authorization_server BEFORE fetching it', async () => {
    const seenUrls: string[] = [];
    const fetchFn: McpOAuthFetch = async (url) => {
      seenUrls.push(url);
      if (url.includes('oauth-protected-resource')) {
        return jsonResponse({
          resource: MCP_SERVER_URL,
          authorization_servers: ['https://169.254.169.254/latest/meta-data'],
        });
      }
      throw new Error(`Should never fetch blocked URL: ${url}`);
    };

    await expect(discoverMcpOAuthMetadata(MCP_SERVER_URL, fetchFn)).rejects.toThrow(/cloud metadata|blocked/i);
    expect(seenUrls).toHaveLength(1);
  });

  it('blocks SSRF when AS metadata returns an internal token_endpoint or http registration_endpoint', async () => {
    const fetchFn: McpOAuthFetch = async (url) => {
      if (url.includes('oauth-protected-resource')) {
        return jsonResponse({ resource: MCP_SERVER_URL, authorization_servers: [AUTH_SERVER_ORIGIN] });
      }
      return jsonResponse({
        issuer: AUTH_SERVER_ORIGIN,
        authorization_endpoint: `${AUTH_SERVER_ORIGIN}/authorize`,
        token_endpoint: 'https://10.0.0.12/internal-token',
      });
    };

    await expect(discoverMcpOAuthMetadata(MCP_SERVER_URL, fetchFn)).rejects.toThrow(/private|loopback|link-local/i);
  });

  it('rejects authorization servers that explicitly exclude PKCE S256', async () => {
    const fetchFn: McpOAuthFetch = async (url) => {
      if (url.includes('oauth-protected-resource')) {
        return jsonResponse({ resource: MCP_SERVER_URL, authorization_servers: [AUTH_SERVER_ORIGIN] });
      }
      return jsonResponse({
        issuer: AUTH_SERVER_ORIGIN,
        authorization_endpoint: `${AUTH_SERVER_ORIGIN}/authorize`,
        token_endpoint: `${AUTH_SERVER_ORIGIN}/token`,
        code_challenge_methods_supported: ['plain'],
      });
    };

    await expect(discoverMcpOAuthMetadata(MCP_SERVER_URL, fetchFn)).rejects.toThrow(/S256/);
  });

  it('refuses HTTP redirects during metadata discovery', async () => {
    const fetchFn: McpOAuthFetch = async () => jsonResponse({}, 302);
    await expect(discoverMcpOAuthMetadata(MCP_SERVER_URL, fetchFn)).rejects.toThrow(/redirect/i);
  });
});

describe('RFC 7591 Dynamic Client Registration (DCR)', () => {
  it('registers client with pinned Digby callback URL', async () => {
    const pinnedCb = mcpOAuthCallbackUrl();
    let capturedBody: any;
    const fetchFn: McpOAuthFetch = async (_url, init) => {
      capturedBody = JSON.parse(init?.body || '{}');
      return jsonResponse({
        client_id: 'dyn_client_123',
        client_secret: 'dyn_secret_xyz',
        redirect_uris: [pinnedCb],
        token_endpoint_auth_method: 'none',
      }, 201);
    };

    const reg = await registerDynamicOAuthClient(`${AUTH_SERVER_ORIGIN}/register`, pinnedCb, fetchFn);
    expect(reg).toMatchObject({
      clientId: 'dyn_client_123',
      clientSecret: 'dyn_secret_xyz',
      redirectUri: pinnedCb,
    });
    expect(capturedBody.redirect_uris).toEqual([pinnedCb]);
    expect(capturedBody.grant_types).toEqual(['authorization_code', 'refresh_token']);
  });

  it('rejects unpinned / third-party redirectUri', async () => {
    const fetchFn: McpOAuthFetch = async () => {
      throw new Error('fetch should not be called');
    };
    expect(() => assertPinnedMcpRedirectUri('https://evil.example/callback')).toThrow(McpOAuthError);
    await expect(
      registerDynamicOAuthClient(`${AUTH_SERVER_ORIGIN}/register`, 'https://evil.example/callback', fetchFn),
    ).rejects.toThrow(/pinned/i);
  });

  it('rejects private IP registration_endpoint', async () => {
    const fetchFn: McpOAuthFetch = async () => {
      throw new Error('fetch should not be called');
    };
    await expect(
      registerDynamicOAuthClient('https://127.0.0.1/register', mcpOAuthCallbackUrl(), fetchFn),
    ).rejects.toThrow(/private|loopback/i);
  });
});

describe('PKCE S256 round-trip, state replay rejection, encryption & refresh', () => {
  it('completes full discovery → DCR → PKCE S256 authorize → callback exchange → encrypted persistence and rejects state replay', async () => {
    const { store, rows } = createServerStore(makeStoredServer());
    let exchangedForm: URLSearchParams | null = null;
    let tokenCalls = 0;

    const fetchFn: McpOAuthFetch = async (url, init) => {
      if (url.includes('oauth-protected-resource')) {
        return jsonResponse({
          resource: MCP_SERVER_URL,
          authorization_servers: [AUTH_SERVER_ORIGIN],
          scopes_supported: ['mcp:tools'],
        });
      }
      if (url.includes('oauth-authorization-server')) {
        return jsonResponse({
          issuer: AUTH_SERVER_ORIGIN,
          authorization_endpoint: `${AUTH_SERVER_ORIGIN}/authorize`,
          token_endpoint: `${AUTH_SERVER_ORIGIN}/token`,
          registration_endpoint: `${AUTH_SERVER_ORIGIN}/register`,
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (url === `${AUTH_SERVER_ORIGIN}/register`) {
        return jsonResponse({
          client_id: 'dcr_client_01',
          redirect_uris: [mcpOAuthCallbackUrl()],
        }, 201);
      }
      if (url === `${AUTH_SERVER_ORIGIN}/token`) {
        tokenCalls++;
        exchangedForm = new URLSearchParams(init?.body || '');
        return jsonResponse({
          access_token: 'mcp_live_access_token_secret_9999',
          refresh_token: 'mcp_live_refresh_token_secret_8888',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp:tools',
        });
      }
      return jsonResponse({}, 404);
    };

    const startNowSec = 1_796_250_000;
    const started = await startMcpOAuthFlow({
      userId: USER_ID,
      serverId: SERVER_ID,
      serverUrl: MCP_SERVER_URL,
      fetchFn,
      nowSec: startNowSec,
    });

    const authUrl = new URL(started.authorizeUrl);
    expect(authUrl.origin + authUrl.pathname).toBe(`${AUTH_SERVER_ORIGIN}/authorize`);
    expect(authUrl.searchParams.get('client_id')).toBe('dcr_client_01');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(mcpOAuthCallbackUrl());
    expect(authUrl.searchParams.get('resource')).toBe(MCP_SERVER_URL);
    expect(authUrl.searchParams.get('state')).toBe(started.state);
    expect(authUrl.searchParams.get('code_verifier')).toBeNull();

    const expectedChallenge = authUrl.searchParams.get('code_challenge')!;
    expect(expectedChallenge.length).toBeGreaterThan(20);

    // Complete callback with valid code + state + initiating browser's binding cookie
    const completed = await completeMcpOAuthCallback({
      code: 'auth_code_xyz',
      state: started.state,
      bindingCookie: started.bindingCookieToken,
      fetchFn,
      serverStore: store,
      nowSec: startNowSec + 15,
    });

    expect(completed).toMatchObject({
      userId: USER_ID,
      serverId: SERVER_ID,
      tokenType: 'Bearer',
      scopes: ['mcp:tools'],
      hasRefreshToken: true,
    });

    // Verify PKCE S256 match between start's challenge and callback's verifier
    expect(exchangedForm).not.toBeNull();
    const sentVerifier = exchangedForm!.get('code_verifier')!;
    expect(sentVerifier.length).toBeGreaterThanOrEqual(43);
    expect(computePkceChallenge(sentVerifier)).toBe(expectedChallenge);
    expect(exchangedForm!.get('grant_type')).toBe('authorization_code');
    expect(exchangedForm!.get('code')).toBe('auth_code_xyz');

    // Verify tokens are stored encrypted (never plaintext!)
    const persisted = rows.get(`${USER_ID}:${SERVER_ID}`)!;
    const rawJson = JSON.stringify(persisted);
    expect(rawJson).not.toContain('mcp_live_access_token_secret_9999');
    expect(rawJson).not.toContain('mcp_live_refresh_token_secret_8888');
    expect(persisted.oauth).toBeDefined();
    expect(decryptToken(persisted.oauth!.accessTokenEnc)).toBe('mcp_live_access_token_secret_9999');
    expect(decryptToken(persisted.oauth!.refreshTokenEnc!)).toBe('mcp_live_refresh_token_secret_8888');
    expect(persisted.authHeader).toBe('Authorization');
    expect(persisted.authPreview).toBe('••••9999');

    // Replaying the EXACT same state MUST fail closed without hitting token endpoint again
    await expect(
      completeMcpOAuthCallback({
        code: 'auth_code_xyz',
        state: started.state,
        bindingCookie: started.bindingCookieToken,
        fetchFn,
        serverStore: store,
        nowSec: startNowSec + 20,
      }),
    ).rejects.toThrow(/Invalid, expired, or already-used OAuth state/);
    expect(tokenCalls).toBe(1);
  });

  it('rejects tampered state signatures and expired states', async () => {
    const { store } = createServerStore(makeStoredServer());
    const fetchFn: McpOAuthFetch = async (url) => {
      if (url.includes('oauth-protected-resource')) {
        return jsonResponse({ resource: MCP_SERVER_URL, authorization_servers: [AUTH_SERVER_ORIGIN] });
      }
      return jsonResponse({
        issuer: AUTH_SERVER_ORIGIN,
        authorization_endpoint: `${AUTH_SERVER_ORIGIN}/authorize`,
        token_endpoint: `${AUTH_SERVER_ORIGIN}/token`,
      });
    };

    const startSec = 1_796_250_000;
    const { state, bindingCookieToken } = await startMcpOAuthFlow({
      userId: USER_ID,
      serverId: SERVER_ID,
      serverUrl: MCP_SERVER_URL,
      clientId: 'static-client',
      fetchFn,
      nowSec: startSec,
    });

    // Cross-session CSRF: missing or mismatched browser binding cookie fails closed with 403
    await expect(
      completeMcpOAuthCallback({ code: 'c1', state, fetchFn, serverStore: store, nowSec: startSec + 5 }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'session_binding_mismatch' });

    // Flip last character of signature
    const lastChar = state.slice(-1);
    const tampered = state.slice(0, -1) + (lastChar === 'A' ? 'B' : 'A');
    await expect(
      completeMcpOAuthCallback({ code: 'c1', state: tampered, bindingCookie: bindingCookieToken, fetchFn, serverStore: store, nowSec: startSec + 10 }),
    ).rejects.toThrow(/Invalid, expired, or already-used OAuth state/);

    // Expired state (+700s past 600s TTL)
    await expect(
      completeMcpOAuthCallback({ code: 'c1', state, bindingCookie: bindingCookieToken, fetchFn, serverStore: store, nowSec: startSec + 700 }),
    ).rejects.toThrow(/Invalid, expired, or already-used OAuth state/);
  });

  it('rejects cross-session callback with wrong binding cookie before token exchange or persistence', async () => {
    const { store, rows } = createServerStore(makeStoredServer());
    let tokenExchanges = 0;
    const fetchFn: McpOAuthFetch = async (url) => {
      if (url.includes('oauth-protected-resource')) {
        return jsonResponse({ resource: MCP_SERVER_URL, authorization_servers: [AUTH_SERVER_ORIGIN] });
      }
      if (url.includes('oauth-authorization-server')) {
        return jsonResponse({
          issuer: AUTH_SERVER_ORIGIN,
          authorization_endpoint: `${AUTH_SERVER_ORIGIN}/authorize`,
          token_endpoint: `${AUTH_SERVER_ORIGIN}/token`,
        });
      }
      tokenExchanges += 1;
      return jsonResponse({ access_token: 'victim_secret', token_type: 'Bearer' });
    };

    const startSec = 1_796_250_000;
    const attackerFlow = await startMcpOAuthFlow({
      userId: USER_ID,
      serverId: SERVER_ID,
      serverUrl: MCP_SERVER_URL,
      clientId: 'static-client',
      fetchFn,
      nowSec: startSec,
    });

    // Victim's browser arrives at callback with a different binding cookie
    await expect(
      completeMcpOAuthCallback({
        code: 'victim_auth_code',
        state: attackerFlow.state,
        bindingCookie: '0'.repeat(64),
        fetchFn,
        serverStore: store,
        nowSec: startSec + 10,
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'session_binding_mismatch' });
    expect(tokenExchanges).toBe(0);
    expect(rows.get(`${USER_ID}:${SERVER_ID}`)?.oauth).toBeUndefined();
  });

  it('uses Redis getDel atomically and encrypts codeVerifier & clientSecret at rest in createRedisMcpOAuthStateStore', async () => {
    const kv = new Map<string, string>();
    const redisStore = createRedisMcpOAuthStateStore({
      async setEx(key, _sec, val) { kv.set(key, val); },
      async get(key) { return kv.get(key) ?? null; },
      async del(key) { return kv.delete(key) ? 1 : 0; },
      async getDel(key) {
        const v = kv.get(key) ?? null;
        kv.delete(key);
        return v;
      },
    });

    const verifier = generatePkceVerifier();
    const dcrSecret = 'dcr_super_secret_value_9999';
    const dummyFlow = {
      userId: USER_ID, serverId: SERVER_ID, serverUrl: MCP_SERVER_URL,
      resource: MCP_SERVER_URL, issuer: AUTH_SERVER_ORIGIN,
      authorizationEndpoint: `${AUTH_SERVER_ORIGIN}/authorize`,
      tokenEndpoint: `${AUTH_SERVER_ORIGIN}/token`,
      clientId: 'c1', clientSecret: dcrSecret, redirectUri: mcpOAuthCallbackUrl(),
      codeVerifier: verifier, scopes: [],
      createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000,
    };
    await redisStore.set('n1', dummyFlow, 600);
    const rawStored = kv.get('mcp_oauth_state:n1')!;
    expect(rawStored).toBeDefined();
    expect(rawStored).not.toContain(verifier);
    expect(rawStored).not.toContain(dcrSecret);
    expect(rawStored).toContain('codeVerifierEnc');
    expect(rawStored).toContain('clientSecretEnc');

    const consumed = await redisStore.consume('n1');
    expect(consumed?.clientId).toBe('c1');
    expect(consumed?.codeVerifier).toBe(verifier);
    expect(consumed?.clientSecret).toBe(dcrSecret);
    expect(await redisStore.consume('n1')).toBeNull();
  });

  it('returns cached token when fresh, refreshes & re-encrypts before expiry, and deduplicates concurrent refreshes', async () => {
    const baseMs = Date.parse('2026-12-02T23:00:00.000Z');
    const server = makeStoredServer();
    server.oauth = {
      issuer: AUTH_SERVER_ORIGIN,
      resource: MCP_SERVER_URL,
      authorizationEndpoint: `${AUTH_SERVER_ORIGIN}/authorize`,
      tokenEndpoint: `${AUTH_SERVER_ORIGIN}/token`,
      registrationEndpoint: null,
      clientId: 'c-refresh',
      clientSecretEnc: null,
      scopes: ['mcp:read'],
      accessTokenEnc: encryptToken('tok_initial_1111'),
      refreshTokenEnc: encryptToken('ref_initial_2222'),
      tokenType: 'Bearer',
      expiresAt: new Date(baseMs + 30 * 60_000).toISOString(), // 30 min remaining
      connectedAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs).toISOString(),
    };
    const { store, rows } = createServerStore(server);

    let refreshHits = 0;
    const fetchFn: McpOAuthFetch = async (_url, init) => {
      refreshHits++;
      const form = new URLSearchParams(init?.body || '');
      expect(form.get('grant_type')).toBe('refresh_token');
      expect(form.get('refresh_token')).toBe('ref_initial_2222');
      expect(form.get('client_id')).toBe('c-refresh');
      return jsonResponse({
        access_token: 'tok_rotated_3333',
        refresh_token: 'ref_rotated_4444',
        token_type: 'Bearer',
        expires_in: 7200,
      });
    };

    // 1. Fresh token (25m left > 5m buffer) → no network call
    const fresh = await refreshMcpOAuthToken({
      userId: USER_ID,
      serverId: SERVER_ID,
      serverStore: store,
      fetchFn,
      nowMs: baseMs + 5 * 60_000,
    });
    expect(fresh).toMatchObject({ accessToken: 'tok_initial_1111', tokenType: 'Bearer', refreshed: false });
    expect(refreshHits).toBe(0);

    // 2. Within 5m buffer (27m elapsed, 3m left) → concurrent calls share ONE single-flight refresh
    const [r1, r2] = await Promise.all([
      refreshMcpOAuthToken({
        userId: USER_ID,
        serverId: SERVER_ID,
        serverStore: store,
        fetchFn,
        nowMs: baseMs + 27 * 60_000,
      }),
      refreshMcpOAuthToken({
        userId: USER_ID,
        serverId: SERVER_ID,
        serverStore: store,
        fetchFn,
        nowMs: baseMs + 27 * 60_000,
      }),
    ]);

    expect(refreshHits).toBe(1);
    expect(r1).toMatchObject({ accessToken: 'tok_rotated_3333', refreshed: true });
    expect(r2).toMatchObject({ accessToken: 'tok_rotated_3333', refreshed: true });

    const updated = rows.get(`${USER_ID}:${SERVER_ID}`)!;
    expect(decryptToken(updated.oauth!.accessTokenEnc)).toBe('tok_rotated_3333');
    expect(decryptToken(updated.oauth!.refreshTokenEnc!)).toBe('ref_rotated_4444');
    expect(updated.authPreview).toBe('••••3333');
  });
});
