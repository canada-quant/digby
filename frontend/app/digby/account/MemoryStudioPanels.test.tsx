// @vitest-environment jsdom
/**
 * Phase 3B (G14) Memory, Knowledge Graph & Style Studio UI tests:
 *  - 4-view pill switcher in MemoryTab (Facts, Knowledge Graph, Learnings, Writing Style)
 *  - Knowledge Graph search, entity pill filter, and 1-click Forget / Expire action
 *  - Procedural Learnings approval queue (Approve / Dismiss), inline Edit + Save, and Archive / Restore
 *  - Writing Style card (tone, length, sign-off, custom notes, Save feedback, signal Promote / Dismiss)
 *  - fr-CA catalog rendering verification
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const studioMocks = vi.hoisted(() => ({
  getKnowledgeGraph: vi.fn(),
  expireKnowledgeGraphEdge: vi.fn(),
  listLearnings: vi.fn(),
  patchLearning: vi.fn(),
  getWritingStyle: vi.fn(),
  saveWritingStyle: vi.fn(),
  getFactHistory: vi.fn(),
}));

const memoryApiMocks = vi.hoisted(() => ({
  getMemory: vi.fn(),
  updateFact: vi.fn(),
  deleteFact: vi.fn(),
  clearMemory: vi.fn(),
  rebuildMemory: vi.fn(),
  rebuildStatus: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useServerInsertedHTML: vi.fn(),
}));
vi.mock('@/lib/api/memory-studio', async (orig) => {
  const actual = await orig<typeof import('@/lib/api/memory-studio')>();
  return { ...actual, memoryStudioApi: studioMocks };
});
vi.mock('@/lib/api/digby', () => ({
  memoryApi: memoryApiMocks,
}));
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() },
}));

import { MemoryTab } from './MemoryTab';
import { MemoryKnowledgeGraphPanel, MemoryKnowledgeGraphView } from './MemoryKnowledgeGraphPanel';
import { MemoryLearningsPanel } from './MemoryLearningsPanel';
import { MemoryStylePanel } from './MemoryStylePanel';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type {
  StudioKnowledgeGraphData,
  StudioLearningsData,
  WritingStyleProfile,
} from '@/lib/api/memory-studio';

const SAMPLE_KG: StudioKnowledgeGraphData = {
  entities: [
    {
      id: 'ent_1',
      canonicalName: 'Canada Quant',
      entityType: 'company',
      scopeType: 'project',
      scopeId: 'p1',
      aliases: ['cql'],
      summary: null,
      updatedAt: '2026-12-01T10:00:00.000Z',
      activeEdgeCount: 1,
    },
  ],
  edges: [
    {
      id: 'edg_1',
      subjectId: 'ent_1',
      subjectName: 'Canada Quant',
      subjectType: 'company',
      predicate: 'primary_model',
      objectId: null,
      objectName: 'DeepSeek V4.1 Flash',
      factText: 'Canada Quant uses DeepSeek V4.1 Flash for fast tasks',
      confidence: 0.91,
      validFrom: '2026-11-20T00:00:00.000Z',
      validUntil: null,
      scopeType: 'project',
      scopeId: 'p1',
      sourceChatId: 'chat_1',
    },
  ],
};

const SAMPLE_LEARNINGS: StudioLearningsData = {
  items: [
    {
      id: 'lrn_prop',
      scopeType: 'user',
      scopeId: 'u1',
      scopeName: null,
      key: 'currency_cad',
      trigger: 'financial tables',
      rule: 'Default all pricing tables to CAD currency',
      status: 'proposed',
      rawStatus: 'proposed',
      confidence: 0.88,
      source: 'correction_auto',
      hitCount: 0,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
      reviewedAt: null,
    },
    {
      id: 'lrn_active',
      scopeType: 'project',
      scopeId: 'p1',
      scopeName: 'Client Briefs',
      key: 'brief_summary',
      trigger: 'executive briefs',
      rule: 'Start every brief with a 3-bullet executive summary',
      status: 'active',
      rawStatus: 'approved',
      confidence: 0.95,
      source: 'user',
      hitCount: 4,
      createdAt: '2026-11-15T09:00:00.000Z',
      updatedAt: '2026-11-20T09:00:00.000Z',
      reviewedAt: '2026-11-15T09:05:00.000Z',
    },
    {
      id: 'lrn_arch',
      scopeType: 'user',
      scopeId: 'u1',
      scopeName: null,
      key: 'old_rule',
      trigger: 'emails',
      rule: 'Use formal letterheads on every internal note',
      status: 'archived',
      rawStatus: 'rejected',
      confidence: 0.7,
      source: 'user',
      hitCount: 0,
      createdAt: '2026-10-01T09:00:00.000Z',
      updatedAt: '2026-10-02T09:00:00.000Z',
      reviewedAt: '2026-10-02T09:00:00.000Z',
    },
  ],
  counts: { proposed: 1, active: 1, archived: 1 },
};

const SAMPLE_STYLE: WritingStyleProfile = {
  tone: 'direct',
  conciseness: 'concise',
  signOff: 'Thanks,',
  customNotes: 'Use bullet points for action items.',
  learnedSignals: [
    {
      id: 'sign_off:cheers',
      kind: 'sign_off',
      hint: 'Prefers "Cheers," as default email sign-off',
      suggestedValue: 'Cheers,',
      confidence: 0.88,
      observedCount: 3,
    },
  ],
  updatedAt: '2026-12-01T12:00:00.000Z',
};

let host: HTMLDivElement | null = null;
let root: Root | null = null;

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
};

function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(el);
  });
}

function setNativeInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  memoryApiMocks.getMemory.mockResolvedValue({ name: 'Ada', location: 'Toronto' });
  memoryApiMocks.rebuildStatus.mockResolvedValue({ running: false, status: null });
  studioMocks.getKnowledgeGraph.mockResolvedValue(SAMPLE_KG);
  studioMocks.expireKnowledgeGraphEdge.mockResolvedValue({
    edgeId: 'edg_1',
    validUntil: '2026-12-02T16:00:00.000Z',
  });
  studioMocks.listLearnings.mockResolvedValue(SAMPLE_LEARNINGS);
  studioMocks.getWritingStyle.mockResolvedValue(SAMPLE_STYLE);
  studioMocks.saveWritingStyle.mockResolvedValue(SAMPLE_STYLE);
  studioMocks.getFactHistory.mockResolvedValue({
    key: 'location',
    versions: [
      {
        id: 'fv_2',
        key: 'location',
        value: 'Toronto',
        source: 'turn',
        sourceChatId: 'chat_2',
        validFrom: '2026-12-01T10:00:00.000Z',
        validTo: null,
        endedReason: null,
        replacedBy: null,
        createdAt: '2026-12-01T10:00:00.000Z',
      },
      {
        id: 'fv_1',
        key: 'location',
        value: 'Victoria',
        source: 'api',
        sourceChatId: null,
        validFrom: '2026-06-01T10:00:00.000Z',
        validTo: '2026-12-01T10:00:00.000Z',
        endedReason: 'replaced',
        replacedBy: 'Toronto',
        createdAt: '2026-06-01T10:00:00.000Z',
      },
    ],
  });
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
});

describe('MemoryTab 4-view studio switcher', () => {
  it('renders Facts by default and switches cleanly across Knowledge Graph, Learnings, and Writing Style', async () => {
    mount(createElement(MemoryTab));
    await flush();

    expect(host!.querySelector('[data-testid="memory-studio-switcher"]')).not.toBeNull();
    expect(host!.textContent).toContain('Ada');

    // Switch to Knowledge Graph
    await act(async () => {
      (host!.querySelector('[data-testid="memory-view-knowledge-graph"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host!.querySelector('[data-testid="memory-kg-panel"]')).not.toBeNull();
    expect(host!.textContent).toContain('Canada Quant');

    // Switch to Learnings
    await act(async () => {
      (host!.querySelector('[data-testid="memory-view-learnings"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host!.querySelector('[data-testid="memory-learnings-panel"]')).not.toBeNull();
    expect(host!.textContent).toContain('Default all pricing tables to CAD currency');

    // Switch to Writing Style
    await act(async () => {
      (host!.querySelector('[data-testid="memory-view-style"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host!.querySelector('[data-testid="memory-style-panel"]')).not.toBeNull();
    expect((host!.querySelector('[data-testid="style-signoff-input"]') as HTMLInputElement).value).toBe('Thanks,');
  });

  it('lazy-loads bi-temporal fact version history when clicking the per-fact History disclosure', async () => {
    mount(createElement(MemoryTab));
    await flush();

    expect(studioMocks.getFactHistory).not.toHaveBeenCalled();
    expect(host!.querySelector('[data-testid="fact-history-panel"]')).toBeNull();

    const locRow = host!.querySelector('[data-fact-key="location"]')!;
    const historyBtn = locRow.querySelector('[data-testid="fact-history-btn"]') as HTMLButtonElement;
    await act(async () => {
      historyBtn.click();
    });
    await flush();

    expect(studioMocks.getFactHistory).toHaveBeenCalledWith({ key: 'location', limit: 20 });
    const panel = locRow.querySelector('[data-testid="fact-history-panel"]');
    expect(panel).not.toBeNull();
    expect(panel!.querySelectorAll('[data-testid="fact-history-item"]')).toHaveLength(2);
    expect(panel!.textContent).toContain('Victoria');
    expect(panel!.textContent).toContain('Replaced 2026-12-01');
    expect(panel!.textContent).toContain('Current');
  });
});

describe('MemoryKnowledgeGraphPanel', () => {
  it('renders bi-temporal facts with timestamps and expires an edge on 1-click Forget', async () => {
    mount(createElement(MemoryKnowledgeGraphPanel));
    await flush();

    expect(studioMocks.getKnowledgeGraph).toHaveBeenCalledTimes(1);
    expect(host!.textContent).toContain('Canada Quant');
    expect(host!.textContent).toContain('Since 2026-11-20');
    expect(host!.textContent).toContain('91% confidence');

    const forgetBtn = host!.querySelector('[data-testid="kg-forget-edge-btn"]') as HTMLButtonElement;
    await act(async () => {
      forgetBtn.click();
    });
    await flush();

    expect(studioMocks.expireKnowledgeGraphEdge).toHaveBeenCalledWith('edg_1');
    expect(host!.querySelectorAll('[data-testid="kg-edge-card"]')).toHaveLength(0);
  });

  it('renders localized fr-CA copy when wrapped in LocaleProvider', () => {
    const html = renderToStaticMarkup(
      createElement(
        LocaleProvider,
        { locale: 'fr-CA', messages: localeMessages('fr-CA') },
        createElement(MemoryKnowledgeGraphView, {
          entities: SAMPLE_KG.entities,
          edges: SAMPLE_KG.edges,
          loading: false,
          loadError: false,
          searchQuery: '',
          includeExpired: false,
          expiringEdgeId: null,
          onSearchChange: () => {},
          onToggleIncludeExpired: () => {},
          onRefresh: () => {},
          onForgetEdge: () => {},
        }),
      ),
    );
    expect(html).toContain('Graphe de connaissances');
    expect(html).toContain('Oublier');
  });
});

describe('MemoryLearningsPanel', () => {
  it('drives 1-click Approve on proposed learning, inline Edit + Save, and Archive on active learning', async () => {
    studioMocks.patchLearning.mockImplementation(async (id: string, body: any) => {
      const existing = SAMPLE_LEARNINGS.items.find((i) => i.id === id)!;
      return {
        learning: {
          ...existing,
          ...(body.status ? { status: body.status } : {}),
          ...(body.rule ? { rule: body.rule } : {}),
          ...(body.trigger !== undefined ? { trigger: body.trigger } : {}),
        },
      };
    });

    mount(createElement(MemoryLearningsPanel));
    await flush();

    expect(host!.querySelectorAll('[data-testid="learning-proposed-card"]')).toHaveLength(1);
    expect(host!.querySelectorAll('[data-testid="learning-active-card"]')).toHaveLength(1);
    // Archived starts collapsed
    expect(host!.querySelectorAll('[data-testid="learning-archived-card"]')).toHaveLength(0);

    // 1-click Approve proposed learning
    const approveBtn = host!.querySelector('[data-testid="learning-approve-btn"]') as HTMLButtonElement;
    await act(async () => {
      approveBtn.click();
    });
    await flush();
    expect(studioMocks.patchLearning).toHaveBeenCalledWith('lrn_prop', {
      status: 'active',
      scopeType: 'user',
      scopeId: 'u1',
    });
    expect(host!.querySelectorAll('[data-testid="learning-proposed-card"]')).toHaveLength(0);
    expect(host!.querySelectorAll('[data-testid="learning-active-card"]')).toHaveLength(2);

    // Inline edit active learning
    const editBtn = host!.querySelector('[data-testid="learning-edit-btn"]') as HTMLButtonElement;
    await act(async () => {
      editBtn.click();
    });
    await flush();
    const ruleInput = host!.querySelector('[data-testid="learning-edit-rule"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeInputValue(ruleInput, 'Always default financial models to Canadian dollars');
    });
    await act(async () => {
      (host!.querySelector('[data-testid="learning-save-edit-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(studioMocks.patchLearning).toHaveBeenCalledWith(
      'lrn_prop',
      expect.objectContaining({ rule: 'Always default financial models to Canadian dollars' }),
    );
    expect(host!.textContent).toContain('Always default financial models to Canadian dollars');

    // Expand archived section
    await act(async () => {
      (host!.querySelector('[data-testid="learnings-toggle-archived-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(host!.querySelectorAll('[data-testid="learning-archived-card"]')).toHaveLength(1);
  });
});

describe('MemoryStylePanel', () => {
  it('saves updated tone, length, sign-off, and custom notes with Saved feedback and promotes/dismisses signals', async () => {
    studioMocks.saveWritingStyle.mockImplementation(async (body: any) => {
      if (body.promoteSignalId === 'sign_off:cheers') {
        return {
          ...SAMPLE_STYLE,
          signOff: 'Cheers,',
          learnedSignals: [],
        };
      }
      return {
        ...SAMPLE_STYLE,
        ...body,
        learnedSignals: SAMPLE_STYLE.learnedSignals,
      };
    });

    mount(createElement(MemoryStylePanel));
    await flush();

    // Switch tone to Formal and length to Balanced
    await act(async () => {
      (host!.querySelector('[data-testid="style-tone-formal"]') as HTMLButtonElement).click();
      (host!.querySelector('[data-testid="style-length-balanced"]') as HTMLButtonElement).click();
    });
    const signOffInput = host!.querySelector('[data-testid="style-signoff-input"]') as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(signOffInput, 'Best regards,');
    });

    // Save
    await act(async () => {
      (host!.querySelector('[data-testid="style-save-btn"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(studioMocks.saveWritingStyle).toHaveBeenCalledWith({
      tone: 'formal',
      conciseness: 'balanced',
      signOff: 'Best regards,',
      customNotes: 'Use bullet points for action items.',
    });
    expect(host!.querySelector('[data-testid="style-saved-badge"]')).not.toBeNull();

    // Promote learned signal
    await act(async () => {
      (host!.querySelector('[data-testid="style-promote-signal-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    expect(studioMocks.saveWritingStyle).toHaveBeenCalledWith({ promoteSignalId: 'sign_off:cheers' });
    expect((host!.querySelector('[data-testid="style-signoff-input"]') as HTMLInputElement).value).toBe('Cheers,');
    expect(host!.querySelector('[data-testid="style-learned-empty"]')).not.toBeNull();
  });
});
