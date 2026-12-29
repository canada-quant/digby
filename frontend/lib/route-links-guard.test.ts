/**
 * Regression guard for internal links, API prefixes, and UI hygiene fixes.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('route & link hygiene regression guards', () => {
  it('chatFilesApi.upload mounts cleanly under /digby/chats/:chatId/files', () => {
    const src = read('./api/digby.ts');
    expect(src).toContain(
      'fetch(`${chatFilesApiBase()}/digby/chats/${encodeURIComponent(chatId)}/files`',
    );
    expect(src).not.toContain(
      'fetch(`${chatFilesApiBase()}/chats/${encodeURIComponent(chatId)}/files`',
    );
  });

  it('lib/utils.ts has no dead Shadcn UI Kit / /images/seo.jpg boilerplate', () => {
    const src = read('./utils.ts');
    expect(src).not.toContain('Shadcn UI Kit');
    expect(src).not.toContain('/images/seo.jpg');
    expect(src).not.toContain('generateMeta(');
  });

  it('BrowserPanel.tsx links directly to /account?tab=... without /digby redirect hop', () => {
    const src = read('../app/digby/components/BrowserPanel.tsx');
    expect(src).not.toContain('/digby/account?tab=');
    expect(src).toContain('href="/account?tab=integrations"');
    expect(src).toContain('href="/account?tab=logins"');
  });

  it('files/page.tsx links to ?tab=files (never retired ?tab=knowledge) and projects/[id]/page.tsx honours ?tab=', () => {
    const filesSrc = read('../app/digby/files/page.tsx');
    expect(filesSrc).not.toContain('?tab=knowledge');
    expect(filesSrc).toContain('?tab=files');

    const projSrc = read('../app/digby/projects/[id]/page.tsx');
    expect(projSrc).toContain('URLSearchParams(window.location.search)');
    expect(projSrc).toContain("raw === 'knowledge'");
  });

  it('FrameworkTab, AgentTokensTab, and shared project error page avoid legacy redirects/emojis', () => {
    expect(read('../app/digby/management/FrameworkTab.tsx')).not.toContain('/digby?chatId=');
    expect(read('../app/digby/account/AgentTokensTab.tsx')).toContain('/api/digby/platform');
    expect(read('../app/digby/shared/project/[token]/page.tsx')).not.toContain('📁');
  });
});
