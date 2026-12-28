/**
 * Ticket c416dbb5 — "Local-files error on Windows names only 'Digby Mac
 * agent' — unclear how to pair a Windows desktop app".
 *
 * What happened: a Windows user with the Digby Windows app installed, running
 * and signed in added an allowed folder (C:\Workspace) and local_list_files
 * answered `device_unavailable` with "no Digby Mac agent is paired (pair the
 * Mac app to let Digby see and drive your computer)". A Windows user was told
 * to pair the Mac app, and get_account_overview showed pairedMac.paired=false
 * with NO devices field.
 *
 * Pins:
 *   1. noPairedAgentStatus / computerAgentStatus / localBrowserStatus are
 *      platform-aware — a Windows hint names the Windows app + the exact next
 *      step (never "Mac"); a macOS hint keeps the historical Mac copy
 *      byte-identically; an unknown hint names BOTH desktop apps.
 *   2. inferAllowedFolderPlatform derives the OS from the allowlist's path
 *      style (a C:\ folder ⇒ windows) so the no-agent error can pick the copy.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => {
  const store: any = { rows: [] };
  return { __esModule: true, default: store };
});
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test' },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { setEx: jest.fn(), get: jest.fn(), del: jest.fn() },
}));

import { computerAgentStatus, noPairedAgentStatus } from './availability';
import { detectPathStyle, inferAllowedFolderPlatform } from './local-files-guard';

describe('platform-aware no-paired-agent copy (ticket c416dbb5)', () => {
  it('a Windows hint names the Windows app and the exact next step — never "Mac app"', () => {
    const s = computerAgentStatus(null, 'windows');
    expect(s).toContain('not connected');
    expect(s).toContain('no Digby Windows agent is paired');
    expect(s).toContain('Account → Integrations');
    expect(s).toContain('Connect your PC');
    expect(s).toContain('Set up the Digby agent on this PC');
    expect(s).not.toContain('Mac');
  });

  it('a macOS hint keeps the exact historical Mac copy (byte parity)', () => {
    expect(computerAgentStatus(null, 'macos')).toBe(
      'not connected — no Digby Mac agent is paired (pair the Mac app to let Digby see and drive your computer)',
    );
  });

  it('an unknown platform hint is neutral and names BOTH the Mac and Windows apps', () => {
    const s = computerAgentStatus(null);
    expect(s).toContain('not connected');
    expect(s).toContain('no Digby desktop agent is paired');
    expect(s).toContain('Mac or Windows PC');
    expect(s).not.toBe('not connected — no Digby Mac agent is paired (pair the Mac app to let Digby see and drive your computer)');
  });

  it('noPairedAgentStatus builds all three variants for an arbitrary purpose', () => {
    expect(noPairedAgentStatus('windows', 'do X')).toContain('no Digby Windows agent is paired');
    expect(noPairedAgentStatus('macos', 'do X')).toBe('not connected — no Digby Mac agent is paired (pair the Mac app to do X)');
    expect(noPairedAgentStatus(undefined, 'do X')).toContain('no Digby desktop agent is paired');
  });
});

describe('inferAllowedFolderPlatform — the OS signal even with NO agent paired (ticket c416dbb5)', () => {
  it('a Windows-style allowlist ⇒ windows; a POSIX-only allowlist ⇒ macos', () => {
    expect(inferAllowedFolderPlatform([{ path: 'C:\\Workspace' }])).toBe('windows');
    expect(inferAllowedFolderPlatform([{ path: '/Users/alice/Documents/Work' }])).toBe('macos');
  });

  it('mixed, empty or malformed allowlists ⇒ undefined (neutral two-platform copy)', () => {
    expect(inferAllowedFolderPlatform([{ path: 'C:\\Workspace' }, { path: '/Users/alice/Work' }])).toBeUndefined();
    expect(inferAllowedFolderPlatform([])).toBeUndefined();
    expect(inferAllowedFolderPlatform([{}])).toBeUndefined();
  });

  it('agrees with detectPathStyle on the exact shapes addAllowedLocalFolder normalizes', () => {
    expect(detectPathStyle('C:\\Workspace')).toBe('windows');
    expect(detectPathStyle('/Users/alice/Documents/Work')).toBe('posix');
  });
});
