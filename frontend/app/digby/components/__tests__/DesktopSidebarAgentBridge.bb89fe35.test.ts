/**
 * DesktopSidebarAgentBridge — result-POST retry pins (ticket bb89fe35).
 *
 * Per the repo's node-environment vitest constraints (no jsdom, no effects —
 * see ModelRolesSection.test.tsx / IMessageCard.permissions.2f646c10.test.tsx)
 * the effectful bridge wiring is pinned at SOURCE level: a dropped result POST
 * used to be swallowed silently (`.catch(() => {})`), which is
 * indistinguishable from a hung sidebar web view upstream — the awaiting
 * driver just times out. The bridge now retries once and logs on double
 * failure.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf-8');

const bridgeSrc = readSrc('../DesktopSidebarAgentBridge.tsx');

describe('DesktopSidebarAgentBridge result POST retry (bb89fe35)', () => {
  it('retries a failed result POST once before giving up (the backend polls 25-35s)', () => {
    // The submit call appears in the retry path AND the dispatch-failure path.
    const submits = bridgeSrc.match(/submitDesktopSidebarResult\(/g) ?? [];
    expect(submits.length).toBeGreaterThanOrEqual(3); // first submit + retry + dispatch-failure error envelope
    // First failure schedules exactly one retry…
    expect(bridgeSrc).toMatch(/submitDesktopSidebarResult\(detail\)\.catch\(\(err: unknown\) => \{\s*console\.error\('\[digby\] desktop sidebar result POST failed — retrying once'/);
    // …after a 1.5s delay, well inside the backend's 25s dispatch window.
    expect(bridgeSrc).toMatch(/setTimeout\(\(\) => \{\s*browserAgentApi\.submitDesktopSidebarResult\(detail\)/);
    expect(bridgeSrc).toMatch(/1500\)/);
  });

  it('names the consequence when the retry also fails, instead of swallowing silently', () => {
    expect(bridgeSrc).toMatch(/desktop sidebar result POST failed twice — the awaiting agent run will see a timeout \(bb89fe35\)/);
    // The silent swallow is gone from the RESULT path (the dispatch-failure
    // path still posts its own error envelope, which is correct).
    expect(bridgeSrc).not.toMatch(/void browserAgentApi\.submitDesktopSidebarResult\(detail\)\.catch\(\(\) => \{\}\)/);
  });
});
