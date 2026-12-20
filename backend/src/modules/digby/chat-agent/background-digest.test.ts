/**
 * Periodic concise progress digests for background tasks (chats & coding sessions).
 * Pins cadence (10s first beat, 15s active updates, 30s quiet check-in),
 * plain-language rendering for research + coding + worker workflows,
 * deduplication, architecture/secret scrubbing, history capping, and timer cleanup.
 */
import {
  BACKGROUND_DIGEST_FIRST_MS,
  BACKGROUND_DIGEST_INTERVAL_MS,
  BACKGROUND_DIGEST_QUIET_MS,
  BackgroundDigestTracker,
  TASK_UPDATES_MAX,
  createBackgroundDigestLoop,
  sanitizeDigestSummary,
} from './background-digest';

describe('BackgroundDigestTracker', () => {
  it('follows the 10s first beat, 15s active cadence, and 30s quiet check-in', () => {
    let t = 1_000_000;
    const tracker = new BackgroundDigestTracker({ now: () => t, subject: 'deep research' });

    // No activity yet at 10s → not due until 30s quiet mark.
    t += BACKGROUND_DIGEST_FIRST_MS;
    expect(tracker.due()).toBe(false);

    // Real activity arrives → due immediately past 10s.
    tracker.observe('tool_call', { name: 'search_engine', args: { query: 'Canada housing starts 2026' } });
    expect(tracker.due()).toBe(true);
    const first = tracker.flush();
    expect(first).not.toBeNull();
    expect(first!.summary).toContain('Canada housing starts 2026');

    // New activity 10s later → not due until 15s interval elapses.
    t += 10_000;
    tracker.observe('tool_call', { name: 'scrape_as_markdown', args: { url: 'https://www.statcan.gc.ca/report' } });
    expect(tracker.due()).toBe(false);

    t += 5_000; // 15s since first beat
    expect(tracker.due()).toBe(true);
    const second = tracker.flush();
    expect(second).not.toBeNull();
    expect(second!.summary).toContain('statcan.gc.ca');

    // Quiet period (no new events): not due at 15s, due at 30s.
    t += BACKGROUND_DIGEST_INTERVAL_MS;
    expect(tracker.due()).toBe(false);
    t += BACKGROUND_DIGEST_QUIET_MS - BACKGROUND_DIGEST_INTERVAL_MS;
    expect(tracker.due()).toBe(true);
    const quiet = tracker.flush();
    expect(quiet).not.toBeNull();
    expect(quiet!.summary).toMatch(/still reading statcan\.gc\.ca/i);

    // Never repeats identical summary on a subsequent quiet flush with no changes.
    t += BACKGROUND_DIGEST_QUIET_MS;
    expect(tracker.flush()).toBeNull();
  });

  it('produces readable plain-English digests for a coding sub-session workflow', () => {
    let t = 2_000_000;
    const tracker = new BackgroundDigestTracker({ now: () => t });

    tracker.observe('plan_update', {
      plan: {
        steps: [
          { status: 'completed', title: 'Inspect routes' },
          { status: 'in_progress', title: 'Add rate-limit middleware' },
          { status: 'pending', title: 'Run tests' },
        ],
      },
    });
    tracker.observe('tool_call', { name: 'edit_file', args: { path: '/workspace/backend/src/middleware/rate-limit.ts' } });
    tracker.observe('tool_call', { name: 'edit_file', args: { path: '/workspace/backend/src/routes/auth.routes.ts' } });
    tracker.observe('tool_result', { name: 'edit_file', result: 'ok' });
    t += BACKGROUND_DIGEST_FIRST_MS;

    const u1 = tracker.flush();
    expect(u1).not.toBeNull();
    expect(u1!.summary).toContain('Step 2 of 3 (Add rate-limit middleware)');
    expect(u1!.summary).toContain('rate-limit.ts');
    expect(u1!.summary).toContain('auth.routes.ts');
    expect(u1!.summary).not.toContain('/workspace/');
    expect(tracker.planSteps()).toEqual({ done: 1, total: 3 });

    // Tests + verification
    t += BACKGROUND_DIGEST_INTERVAL_MS;
    tracker.observe('tool_call', { name: 'run_command', args: { command: 'SECRET_KEY=abc npm test -- --watchAll=false' } });
    const u2 = tracker.flush();
    expect(u2).not.toBeNull();
    expect(u2!.summary).toContain('running tests');
    expect(u2!.summary).not.toContain('SECRET_KEY');

    t += BACKGROUND_DIGEST_INTERVAL_MS;
    tracker.observe('verify_result', { passed: true });
    tracker.observe('pr_opened', {});
    const u3 = tracker.flush();
    expect(u3).not.toBeNull();
    expect(u3!.summary).toContain('opened a pull request');
    expect(u3!.summary).toContain('verification checks passed');
  });

  it('tracks research helpers, connected apps, and drafting phase cleanly', () => {
    let t = 3_000_000;
    const tracker = new BackgroundDigestTracker({ now: () => t });

    tracker.observe('agent-activity', { kind: 'sub_start', label: 'Double Checker', detail: 'checking Q3 numbers' });
    tracker.observe('agent-activity', { kind: 'tool', name: 'slack_search_messages', detail: 'launch timeline' });
    t += BACKGROUND_DIGEST_FIRST_MS;

    const u1 = tracker.flush();
    expect(u1!.summary).toContain('Slack');
    expect(u1!.summary).toContain('Double Checker');

    t += BACKGROUND_DIGEST_INTERVAL_MS;
    tracker.observe('agent-activity', { kind: 'sub_end', label: 'Double Checker' });
    tracker.observe('agent-activity', { kind: 'tool', name: 'scrape_as_markdown', detail: 'https://www.reuters.com/markets/q3' });
    const u2 = tracker.flush();
    expect(u2!.summary).toContain('Double Checker finished');
    expect(u2!.summary).toContain('reuters.com');

    t += BACKGROUND_DIGEST_INTERVAL_MS;
    tracker.observe('chunk', { content: 'Here is the complete synthesis of the Q3 findings across all reviewed reports.' });
    const u3 = tracker.flush();
    expect(u3!.summary).toMatch(/pulling the full answer together/i);
  });

  it('never leaks model names, vendor names, HTTP codes, or operator jargon', () => {
    let t = 4_000_000;
    const tracker = new BackgroundDigestTracker({ now: () => t });

    tracker.observe('progress', { message: 'Coding seat moonshot-plan:k3.1-pro returned HTTP 429 — failing over to glm-5.3', stage: 'seat-fallback' });
    tracker.observe('progress', { message: 'Still digging — 1:20 so far…', stage: 'query' });
    tracker.observe('subagent_start', { role: 'deepseek-flash', title: 'provider fallback' });
    t += BACKGROUND_DIGEST_FIRST_MS;

    const u = tracker.flush();
    if (u) {
      expect(u.summary).not.toMatch(/moonshot|glm|deepseek|429|seat|provider|fallback/i);
    }

    const scrubbed = sanitizeDigestSummary('Coding seat kimi-k3 hit HTTP 429 on custom endpoint');
    expect(scrubbed).not.toMatch(/kimi|429|seat|endpoint/i);
  });

  it('caps stored digest history at TASK_UPDATES_MAX (newest kept)', () => {
    let t = 5_000_000;
    const tracker = new BackgroundDigestTracker({ now: () => t });

    for (let i = 1; i <= TASK_UPDATES_MAX + 4; i += 1) {
      tracker.observe('tool_call', { name: 'read_file', args: { path: `src/file-${i}.ts` } });
      t += BACKGROUND_DIGEST_INTERVAL_MS;
      tracker.flush();
    }

    const hist = tracker.history();
    expect(hist).toHaveLength(TASK_UPDATES_MAX);
    expect(hist[hist.length - 1].summary).toContain(`file-${TASK_UPDATES_MAX + 4}.ts`);
    expect(hist[0].summary).toContain('file-5.ts');
  });
});

describe('createBackgroundDigestLoop', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('delivers periodic updates on cadence, swallows callback errors, and stops cleanly', async () => {
    let now = 10_000_000;
    const seen: string[] = [];
    const loop = createBackgroundDigestLoop({
      now: () => now,
      firstMs: 10_000,
      intervalMs: 15_000,
      pollMs: 5_000,
      onUpdate: (u) => {
        seen.push(u.summary);
        if (seen.length === 1) throw new Error('transient persist hiccup');
      },
    });

    loop.observe('tool_call', { name: 'search_engine', args: { query: 'solar panel efficiency 2026' } });
    now += 10_000;
    jest.advanceTimersByTime(5_000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('solar panel efficiency 2026');

    loop.observe('tool_call', { name: 'scrape_as_markdown', args: { url: 'https://nrel.gov/pv' } });
    now += 15_000;
    jest.advanceTimersByTime(5_000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain('nrel.gov');

    loop.stop();
    loop.observe('tool_call', { name: 'read_file', args: { path: 'after-stop.ts' } });
    now += 30_000;
    jest.advanceTimersByTime(10_000);
    await Promise.resolve();
    expect(seen).toHaveLength(2);
  });
});
