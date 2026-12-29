/**
 * Structural pin: frontend/lib/api/browser-agent.ts MUST route through the
 * canonical `/digby/browser-agent/*` API prefix (never `/crossmodel/browser-agent/*`).
 *
 * Self-hosted / OSS installs mount `/api/digby` only; leaving `/crossmodel`
 * on the browser-agent client silently 404s the macOS desktop sidebar SSE
 * presence stream, takeover controls, Cloud Browser status, and saved logins,
 * causing the native right-hand sidebar browser to stay blank while tasks fall
 * back to server-side hosted browsing.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const readSrc = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf-8');

describe('browser-agent API client prefix parity', () => {
  const src = readSrc('./browser-agent.ts');
  const bridgeSrc = readSrc('../../app/digby/components/DesktopSidebarAgentBridge.tsx');

  it('uses the canonical /digby/browser-agent prefix on every endpoint and zero /crossmodel/browser-agent paths', () => {
    expect(src).not.toMatch(/\/crossmodel\/browser-agent/);
    expect(src).toContain('/api/digby/browser-agent/desktop-sidebar/stream?');
    expect(src).toContain('/digby/browser-agent/desktop-sidebar/status');
    expect(src).toContain('/digby/browser-agent/desktop-sidebar/result');
    expect(src).toContain('/digby/browser-agent/routing-preference');
    expect(src).toContain('/digby/browser-agent/session/status');
    expect(src).toContain('/digby/browser-agent/session/stream');
    expect(src).toContain('/digby/browser-agent/runs/');
    expect(src).toContain('/digby/browser-agent/saved-logins');
  });

  it('DesktopSidebarAgentBridge triggers an auth refresh probe on 401 instead of spinning on a stale token', () => {
    expect(bridgeSrc).not.toMatch(/\/crossmodel\/browser-agent/);
    expect(bridgeSrc).toContain("apiClient.get('/auth/me')");
  });
});
