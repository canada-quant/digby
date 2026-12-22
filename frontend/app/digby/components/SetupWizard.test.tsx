// @vitest-environment jsdom
/**
 * SetupWizard — interactive 6-step DOM test verifying quick-setup presets,
 * live endpoint probing & model discovery, seat auto-assignment, capabilities,
 * live provisioning execution, and verification scorecard.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import type { InstanceSetup } from '@/lib/api/digby';

const mockPush = vi.hoisted(() => vi.fn());
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
const mockSetupGet = vi.hoisted(() => vi.fn());
const mockListEndpoints = vi.hoisted(() => vi.fn(async () => []));
const mockListFrontier = vi.hoisted(() => vi.fn(async () => []));
const mockProbe = vi.hoisted(() => vi.fn());
const mockCreateEndpoint = vi.hoisted(() => vi.fn());
const mockUpdateEndpoint = vi.hoisted(() => vi.fn());
const mockDetectEndpoint = vi.hoisted(() => vi.fn());
const mockUpdateRoles = vi.hoisted(() =>
  vi.fn(async (_roles?: Record<string, string>, _fallbacks?: Record<string, string>) => []),
);
const mockApplySeats = vi.hoisted(() =>
  vi.fn(async () => ({
    dryRun: false,
    seat: 'ollama:deepseek-r1',
    at: new Date().toISOString(),
    projects: { cleared: 0, kept: 0, rows: [] },
    sessions: { restamped: 1, explicit: 0, alreadyOnSeat: 0, rows: [] },
    prefs: { explicit: 0, ignored: 0, rows: [] },
    errors: [],
  })),
);
const mockTestRole = vi.hoisted(() =>
  vi.fn(async (seat: string) => ({ ok: true, target: seat, latencyMs: 118, detail: 'OK' })),
);
const mockUpdateAutoPools = vi.hoisted(() => vi.fn(async () => ({ config: { pools: {} }, effective: {} })));
const mockGetWebSearch = vi.hoisted(() => vi.fn(async () => ({ configured: false })));
const mockSaveWebSearch = vi.hoisted(() => vi.fn(async () => ({ configured: true })));
const mockTestWebSearch = vi.hoisted(() => vi.fn(async () => ({ provider: 'searxng', ok: true, count: 3, sample: [], error: null, code: null, ms: 90 })));
const mockUpdateSetting = vi.hoisted(() => vi.fn(async () => undefined));
const mockGetUpstreamSync = vi.hoisted(() => vi.fn(async () => null));
const mockProvisionFramework = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => createElement('a', { href, ...props }, children),
}));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('motion/react', async () => {
  const React = await import('react');
  const stripMotionProps = (props: Record<string, any>) => {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(props)) {
      if (['initial', 'animate', 'exit', 'transition', 'variants', 'custom', 'whileHover', 'whileTap', 'layout'].includes(k)) continue;
      out[k] = v;
    }
    return out;
  };
  return {
    AnimatePresence: ({ children }: any) => createElement(React.Fragment, null, children),
    useReducedMotion: () => true,
    motion: new Proxy(
      {},
      {
        get: (_target, tag: string) => {
          const MotionStub = React.forwardRef(({ children, ...props }: any, ref: any) =>
            createElement(tag, { ...stripMotionProps(props), ref }, children),
          );
          MotionStub.displayName = `MotionStub(${tag})`;
          return MotionStub;
        },
      },
    ),
  };
});

vi.mock('@/lib/api/digby', () => ({
  instanceSetupApi: { get: mockSetupGet },
  adminApi: {
    getWebSearchConfig: mockGetWebSearch,
    saveWebSearchConfig: mockSaveWebSearch,
    testWebSearchConfig: mockTestWebSearch,
    updateSetting: mockUpdateSetting,
    setSupervisorSwitch: vi.fn(async () => ({ changed: true, state: {} })),
    setPatienceAutoOnly: vi.fn(async () => ({ changed: true, state: {} })),
  },
  deployApi: {
    upstreamStatus: mockGetUpstreamSync,
    provisionFrameworkProject: mockProvisionFramework,
  },
}));

vi.mock('@/lib/api/model-endpoints', async (orig) => {
  const actual = await orig<typeof import('@/lib/api/model-endpoints')>();
  return {
    ...actual,
    modelEndpointsApi: {
      list: mockListEndpoints,
      listFrontierProviders: mockListFrontier,
      probe: mockProbe,
      create: mockCreateEndpoint,
      update: mockUpdateEndpoint,
      detect: mockDetectEndpoint,
      registerFrontierProvider: vi.fn(),
    },
    modelRolesApi: {
      update: mockUpdateRoles,
      applySeats: mockApplySeats,
      test: mockTestRole,
    },
    autoPoolsApi: {
      update: mockUpdateAutoPools,
    },
  };
});

import { SetupWizard } from './SetupWizard';

const INITIAL_SETUP: InstanceSetup = {
  instance: {
    kind: 'selfhost',
    selfHosted: true,
    publicUrl: 'https://digby.local.test',
    cookieSecure: true,
    nodeEnv: 'production',
  },
  summary: { ready: 2, total: 10, missingRequired: ['lead_seat'] },
  features: [],
  viewer: { admin: true },
};

const READY_SETUP: InstanceSetup = {
  ...INITIAL_SETUP,
  summary: { ready: 8, total: 10, missingRequired: [] },
};

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
  });
}

describe('SetupWizard', () => {
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mockSetupGet.mockResolvedValue(READY_SETUP);
    mockProbe.mockResolvedValue({
      ok: true,
      models: ['DeepSeek-V4.1-Flash', 'Digby-Dart-1', 'Qwen3-Embedding-8B'],
      completionAuth: 'ok',
    });
    mockCreateEndpoint.mockImplementation(async (input: any) => ({
      id: 'ep-new-1',
      ownerUserId: null,
      label: input.label,
      providerShape: input.providerShape ?? 'openai_chat',
      baseUrl: input.baseUrl,
      hasApiKey: Boolean(input.apiKey),
      models: input.models,
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    mockDetectEndpoint.mockResolvedValue({
      endpointId: 'ep-new-1',
      label: 'litellm-gateway',
      detectedAt: new Date().toISOString(),
      models: [],
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('walks through presets, live probe discovery, smart seats, capabilities, live provisioning, and completion', async () => {
    const onProvisioned = vi.fn();
    await act(async () => {
      root.render(createElement(SetupWizard, { mode: 'page', initialSetup: INITIAL_SETUP, onProvisioned }));
    });
    await flush();

    // Step 1: Select Self-Hosted GPU Cluster preset
    expect(host.querySelector('[data-testid="wizard-step-preset"]')).toBeTruthy();
    const clusterBtn = host.querySelector('[data-testid="wizard-preset-selfhost_cluster"]') as HTMLButtonElement;
    expect(clusterBtn).toBeTruthy();
    await act(async () => {
      clusterBtn.click();
    });
    const nextBtn = host.querySelector('[data-testid="wizard-next-btn"]') as HTMLButtonElement;
    await act(async () => {
      nextBtn.click();
    });
    await flush();

    // Step 2: Connect & Probe Models
    expect(host.querySelector('[data-testid="wizard-step-models"]')).toBeTruthy();
    const probeBtn = host.querySelector('[data-testid="wizard-probe-btn"]') as HTMLButtonElement;
    await act(async () => {
      probeBtn.click();
    });
    await flush();

    expect(mockProbe).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="wizard-probe-success"]')?.textContent).toContain('3 models');
    expect(host.querySelector('[data-testid="wizard-discovered-models"]')).toBeTruthy();

    // Advance to Step 3: Seat Blueprint
    await act(async () => {
      (host.querySelector('[data-testid="wizard-next-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host.querySelector('[data-testid="wizard-step-seats"]')).toBeTruthy();
    const leadSelect = host.querySelector('[data-testid="wizard-seat-chat_orchestrator"] select') as HTMLSelectElement;
    expect(leadSelect.value).toBe('litellm-gateway:DeepSeek-V4.1-Flash');

    // Advance to Step 4: Capabilities (keep SearXNG default from cluster preset)
    await act(async () => {
      (host.querySelector('[data-testid="wizard-next-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host.querySelector('[data-testid="wizard-step-capabilities"]')).toBeTruthy();

    // Advance to Step 5: Review & Provision
    await act(async () => {
      (host.querySelector('[data-testid="wizard-next-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host.querySelector('[data-testid="wizard-step-provision"]')).toBeTruthy();

    // Execute live provisioning!
    const provBtn = host.querySelector('[data-testid="wizard-provision-btn"]') as HTMLButtonElement;
    await act(async () => {
      provBtn.click();
    });
    await flush();

    expect(mockCreateEndpoint).toHaveBeenCalledTimes(1);
    expect(mockUpdateRoles).toHaveBeenCalledTimes(1);
    expect(mockUpdateAutoPools).toHaveBeenCalledTimes(1);
    expect(mockApplySeats).toHaveBeenCalledWith(false);
    expect(mockSaveWebSearch).toHaveBeenCalledTimes(1);
    expect(mockTestRole).toHaveBeenCalledWith('chat_orchestrator');
    expect(mockTestRole).toHaveBeenCalledWith('vision_describe');
    expect(mockTestRole).toHaveBeenCalledWith('embeddings');
    expect(mockUpdateSetting).toHaveBeenCalledWith('setup_wizard_completed', expect.any(String));
    expect(onProvisioned).toHaveBeenCalledWith(READY_SETUP);

    // Step 6: Completion screen with live verification pills
    expect(host.querySelector('[data-testid="wizard-step-complete"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="wizard-verify-chat_orchestrator"]')?.textContent).toContain('118 ms');
  });

  it('reconciles vision seats after detect() returns vision:false so provisioning finishes cleanly without a 400 deadlock', async () => {
    mockProbe.mockResolvedValue({
      ok: true,
      models: ['Muse-Glimmer-1.5-30B-Derisked', 'DeepSeek-V4.1-Flash'],
      completionAuth: 'ok',
    });
    mockDetectEndpoint.mockResolvedValue({
      endpointId: 'ep-new-1',
      label: 'litellm-gateway',
      detectedAt: new Date().toISOString(),
      models: [
        {
          id: 'Muse-Glimmer-1.5-30B-Derisked',
          detectedAt: new Date().toISOString(),
          results: [],
          entry: { id: 'Muse-Glimmer-1.5-30B-Derisked', kind: 'chat', coding: true, vision: false },
          changed: ['vision=false'],
        },
        {
          id: 'DeepSeek-V4.1-Flash',
          detectedAt: new Date().toISOString(),
          results: [],
          entry: { id: 'DeepSeek-V4.1-Flash', kind: 'chat', coding: true, vision: false },
          changed: ['vision=false'],
        },
      ],
    });

    await act(async () => {
      root.render(createElement(SetupWizard, { mode: 'page', initialSetup: INITIAL_SETUP }));
    });
    await flush();

    // Select Self-Hosted GPU Cluster -> Probe -> Seats -> Capabilities -> Provision
    await act(async () => {
      (host.querySelector('[data-testid="wizard-preset-selfhost_cluster"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (host.querySelector('[data-testid="wizard-next-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (host.querySelector('[data-testid="wizard-probe-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        (host.querySelector('[data-testid="wizard-next-btn"]') as HTMLButtonElement).click();
      });
      await flush();
    }

    await act(async () => {
      (host.querySelector('[data-testid="wizard-provision-btn"]') as HTMLButtonElement).click();
    });
    await flush();

    // Vision seats must have been dropped before calling updateModelRoles
    expect(mockUpdateRoles).toHaveBeenCalledTimes(1);
    const savedRoles = mockUpdateRoles.mock.calls[0]?.[0] ?? {};
    expect(savedRoles.chat_orchestrator).toBe('litellm-gateway:DeepSeek-V4.1-Flash');
    expect(savedRoles.vision_describe).toBeUndefined();
    expect(savedRoles.pdf_ocr).toBeUndefined();
    expect(savedRoles.computer_vision).toBeUndefined();
    expect(savedRoles.grounding).toBeUndefined();
    expect(host.querySelector('[data-testid="wizard-step-complete"]')).toBeTruthy();
  });

  it('updates the already-created endpoint in place on Retry Provisioning instead of failing with a duplicate slug', async () => {
    const createdEp = {
      id: 'ep-blackfrost',
      ownerUserId: null,
      label: 'litellm-gateway',
      providerShape: 'openai_chat' as const,
      baseUrl: 'http://host.docker.internal:4000/v1',
      hasApiKey: false,
      models: [{ id: 'DeepSeek-V4.1-Flash', kind: 'chat' as const, coding: true }],
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    mockProbe.mockResolvedValue({ ok: true, models: ['DeepSeek-V4.1-Flash'], completionAuth: 'ok' });
    mockCreateEndpoint.mockResolvedValueOnce(createdEp);
    mockUpdateEndpoint.mockResolvedValue(createdEp);
    // Simulate a transient failure on the first seat-save attempt, then succeed on Retry
    mockUpdateRoles
      .mockRejectedValueOnce({ response: { data: { error: 'transient seat save failure' } } })
      .mockRejectedValueOnce({ response: { data: { error: 'transient seat save failure' } } })
      .mockRejectedValueOnce({ response: { data: { error: 'transient seat save failure' } } })
      .mockResolvedValue([]);

    await act(async () => {
      root.render(createElement(SetupWizard, { mode: 'page', initialSetup: INITIAL_SETUP }));
    });
    await flush();

    await act(async () => {
      (host.querySelector('[data-testid="wizard-preset-selfhost_cluster"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (host.querySelector('[data-testid="wizard-next-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (host.querySelector('[data-testid="wizard-probe-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        (host.querySelector('[data-testid="wizard-next-btn"]') as HTMLButtonElement).click();
      });
      await flush();
    }

    // Attempt 1 creates the endpoint, then fails on roles
    await act(async () => {
      (host.querySelector('[data-testid="wizard-provision-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(mockCreateEndpoint).toHaveBeenCalledTimes(1);
    const retryBtn = host.querySelector('[data-testid="wizard-retry-provision-btn"]') as HTMLButtonElement;
    expect(retryBtn).toBeTruthy();

    // Attempt 2 MUST update the existing endpoint by id — never call create() again
    await act(async () => {
      retryBtn.click();
    });
    await flush();
    expect(mockCreateEndpoint).toHaveBeenCalledTimes(1);
    expect(mockUpdateEndpoint).toHaveBeenCalledTimes(1);
    expect(mockUpdateEndpoint.mock.calls[0][0]).toBe('ep-blackfrost');
    expect(host.querySelector('[data-testid="wizard-step-complete"]')).toBeTruthy();
  });
});
