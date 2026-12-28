/**
 * Ticket 7fc4b4bb (2026-12-07) — the owner asked, in chat c3339e77, for the
 * NVIDIA onboarding form to be filled in the Digby in-app sidebar browser
 * ("i just want you to fill out the form for me in the inapp digby browser
 * sidebar…i want this so i can watch"). Two defects made the assistant fail
 * him:
 *
 *  1. CAPABILITY LIE: the assistant twice told him the sidebar browser pane
 *     "is a viewer, not a socket I can reach into" (msgs 6058212f / a6b6137a)
 *     — while the router had already routed background browser_task
 *     att_b11d87881373 INTO that exact sidebar browser ("connected (Digby
 *     macOS native sidebar browser · app v0.2.6)", result msg faed3428). The
 *     browser_task tool description listed only CLOUD/HOSTED/LOCAL/COMPUTER
 *     and never named the DESKTOP (native macOS sidebar) destination, so the
 *     calling model honestly believed the sidebar was undrivable and refused
 *     the user's request instead of using it.
 *
 *  2. STEP-BUDGET DEAD-END WORDING: the fill run's record reported 17 steps
 *     against the 16-step attended ceiling (BROWSER_TASK_ATTENDED_MAX_STEPS)
 *     — it exhausted its step budget; the wrap-up model produced no usable
 *     report, and the fallback text
 *     ("Do NOT retry this same lookup… a dead end for this source… fall back
 *     to search_engine snippets") — written for READ/lookup tasks — told the
 *     caller to abandon an INTERACTIVE ERRAND. The user got a refusal of a
 *     job the platform can actually continue (the sidebar keeps its open
 *     tabs; a short continuation task finishes the fill).
 *
 * COMPOSITION with owner main product line (feat/sota-browser-hardening, opened
 * 2026-12-07 19:31Z): that PR rewrites the browser_task description itself —
 * it names the DESKTOP (native macOS In-App Sidebar Browser) destination,
 * makes browser_task the default for web forms, and adds a target="in_app"
 * pin — so root cause (1) ships THERE; this suite's pins for it were dropped
 * rather than duplicated (ticket-lane steer: drop what main-line already ships,
 * keep only what composes). What this suite still pins: the two pre-existing
 * description contracts ANY rewrite must preserve (the LOCAL separate-profile
 * disclosure 88915954 and the read-only-worker camera-only rule 8fe9429c —
 * main-line's rewrite carries both, verified at source), and root cause (2) in
 * full: a budget-exhausted run must return CONTINUATION guidance rather than
 * read-task dead-end guidance — main-line does not touch the no-report fallback
 * at source, so that arm is still this PR's. The read-task dead-end wording
 * itself is preserved for the non-budget failure classes (degenerate/empty
 * wrap-up).
 *
 * Supervisor steer 17:35Z (chat daee2916): the async-result/continuation race
 * (the continuation's answer landed 69ms AFTER the background result posted)
 * and the step-5 repeated-click loop are DIAGNOSED in the PR body, not fixed
 * here — action-verifier internals belong to lane cf95df82 (ticket f38c2dda).
 */

import { readFileSync } from 'fs';
import { join } from 'path';

// Repo idiom (tool-executor.88915954.test.ts / browser-agent.test.ts): mock
// the logger and env-touching modules BEFORE requiring tool-executor — logger
// imports config/env, which zod-validates process.env and exits at module
// load; the description surface under test does not need real env.
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));
jest.mock('../mcp-search', () => ({
  __esModule: true,
  callMcpTool: jest.fn(async () => null),
  webToolsDegraded: jest.fn(() => false),
}));
jest.mock('../coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));

describe('ticket 7fc4b4bb — description contracts that must survive the main-line rewrite', () => {
  const { TOOL_DEFINITIONS } = require('../tool-executor');

  // Both-worlds guard: every substring below holds on the pre-main-line
  // description (this branch's base) AND on main-line's rewrite (verified at
  // source against its head 7119ac8a), so the train keeps them regardless
  // of boarding order.
  it('1. the LOCAL separate-profile disclosure (88915954) and the read-only camera-only rule (8fe9429c) survive any description rewrite', () => {
    const def = TOOL_DEFINITIONS.find((t: any) => t.function?.name === 'browser_task');
    expect(def).toBeTruthy();
    const d = def.function.description;
    expect(d).toContain(
      'MUST ALWAYS state plainly that it used a separate Digby browser profile',
    );
    expect(d).toContain(
      'never describe it as just "their real browser" or "not headless"',
    );
    expect(d).toContain('camera-only (look, never act)');
  });
});

// ── The glm-loop half: budget exhaustion is a CONTINUATION, not a dead end ──
// Idiom from glm-loop.sidebar-unresponsive.bb89fe35.test.ts: mock glm-client,
// router, and the desktop-sidebar presence store, then drive the loop with a
// driver that succeeds on actions while the model never issues `done`.
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: jest.fn(),
  stripThink: (s: string | null | undefined) => s || '',
}));
jest.mock('./router', () => ({
  __esModule: true,
  selectBrowserDriver: jest.fn(),
  selectLocalFallbackDriver: jest.fn(),
  freshLocalBrowserStatus: jest.fn(async (_id: string, fb: string) => fb),
}));

import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { runBrowserAgentSession } from './glm-loop';
import { __setDesktopSidebarStoreForTests } from './desktop-sidebar-relay';
import { memoryControlStore, __setControlStoreForTests } from './run-control';

/** A healthy desktop sidebar driver whose model just never calls done — the
 *  prod shape of att_b11d87881373: actions succeed, steps run out. */
function neverDoneSidebarDriver() {
  const driver: any = {
    kind: 'desktop',
    isAvailable: jest.fn(async () => true),
    execute: jest.fn(async (a: any) => ({
      ok: true,
      driver: 'desktop',
      action: a.name,
      url: 'https://nvidia.tfaforms.net/42',
      content: 'Onboarding Readiness Checklist — form fields rendered.',
    })),
    close: jest.fn(async () => {}),
    multiTabCapable: () => true,
    takeoverCapable: () => true,
  };
  return driver;
}

beforeEach(() => {
  jest.clearAllMocks();
  (glmChat as jest.Mock).mockReset();
  __setDesktopSidebarStoreForTests(memoryControlStore());
  // The fake driver below is takeover-capable (like the real sidebar driver),
  // so ensureRegistered() runs putBrowserRun → getControlStore → the lazy
  // config/redis import, whose config/env parse calls process.exit on invalid
  // env. Route the control store to the in-memory one (run-control's own test
  // hook) so that import never happens.
  __setControlStoreForTests(memoryControlStore());
});

afterAll(() => {
  __setDesktopSidebarStoreForTests(null);
  __setControlStoreForTests(null);
});

describe('ticket 7fc4b4bb — a step-budget-exhausted run tells the caller to CONTINUE, not to give up', () => {
  it('2. max_steps exhaustion returns continuation guidance for interactive errands (no dead-end wording)', async () => {
    const driver = neverDoneSidebarDriver();
    (selectBrowserDriver as jest.Mock).mockResolvedValue({
      driver,
      kind: 'desktop',
      reason: 'Using your native Digby macOS sidebar browser for this task (decision gate).',
      localStatus: 'connected (Digby macOS native sidebar browser)',
    });
    // The model navigates and reads forever — and the forced wrap-up also
    // returns empty content, so the no-report fallback must fire.
    (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
      const last = opts.messages[opts.messages.length - 1];
      if (last?.role === 'user' && String(last.content).startsWith('Answer the ORIGINAL task')) {
        return { content: '' }; // the wrap-up fails → fallback text is the result
      }
      return {
        content: '',
        tool_calls: [
          { id: `c${opts.messages.length}`, function: { name: 'get_content', arguments: '{"format":"text"}' } },
        ],
      };
    });

    const r = await runBrowserAgentSession({
      userId: 'u-7fc4',
      chatId: null,
      message: 'Fill out the NVIDIA onboarding checklist form fields, do not submit.',
      maxSteps: 4,
      sendEvent: () => {},
    });

    expect(r.driverUsed).toBe('desktop');
    expect(r.stageTiming?.stopReason).toBe('max_steps');
    // The new guidance: budget exhaustion is not a broken page —
    expect(r.finalResponse).toContain('ran out of');
    expect(r.finalResponse).toContain('not evidence the page is broken');
    expect(r.finalResponse).toContain('call browser_task AGAIN once');
    expect(r.finalResponse).toContain('the desktop sidebar browser keeps its open tabs');
    expect(r.finalResponse).toContain('continue in the tab already at that URL');
    expect(r.finalResponse).toContain('re-include the URL');
    // cross-review finding 1: the invitation is BOUNDED — a second budget
    // exhaustion or a refused second call must end in a report, not a loop.
    expect(r.finalResponse).toContain('stop and report exactly what is left to do');
    // …and the read-task dead-end wording must NOT be applied here:
    expect(r.finalResponse).not.toContain('Do NOT retry this same lookup');
    expect(r.finalResponse).not.toContain('dead end for this source');
  });

  it('3. a degenerate wrap-up (not budget) keeps the original dead-end wording for read tasks', async () => {
    const driver = neverDoneSidebarDriver();
    (selectBrowserDriver as jest.Mock).mockResolvedValue({
      driver,
      kind: 'desktop',
      reason: 'Using your native Digby macOS sidebar browser for this task.',
      localStatus: 'connected (Digby macOS native sidebar browser)',
    });
    // Model returns a degenerate monologue as its final answer (≥400 chars of
    // repeated sentences) → stopReason 'degenerate', wrap-up also degenerate.
    const wall = 'Let me check the page again. '.repeat(60);
    (glmChat as jest.Mock).mockImplementation(async (opts: any) => {
      const last = opts.messages[opts.messages.length - 1];
      if (last?.role === 'user' && String(last.content).startsWith('Answer the ORIGINAL task')) {
        return { content: wall };
      }
      return { content: wall };
    });

    const r = await runBrowserAgentSession({
      userId: 'u-7fc4b',
      chatId: null,
      message: 'read the page',
      maxSteps: 3,
      sendEvent: () => {},
    });

    expect(r.stageTiming?.stopReason).toBe('degenerate');
    expect(r.finalResponse).toContain('Do NOT retry this same lookup');
    expect(r.finalResponse).toContain('dead end for this source');
    expect(r.finalResponse).not.toContain('call browser_task AGAIN');
  });

  it('4. source pin: the fallback branch exists with both arms (budget vs dead-end)', () => {
    const src = readFileSync(join(__dirname, 'glm-loop.ts'), 'utf8');
    expect(src).toContain("stopReason === 'max_steps' || stopReason === 'deadline'");
    expect(src).toContain('continue in the tab already at that URL');
    expect(src).toContain('dead end for this source');
    // Provenance stays greppable (repo convention: incident id in the comment):
    expect(src).toContain('7fc4b4bb');
  });
});
