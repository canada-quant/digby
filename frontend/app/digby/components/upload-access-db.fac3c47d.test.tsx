/**
 * Regression pin: Microsoft Access databases (.accdb/.mdb) must be attachable
 * from every chat composer, and generic/empty browser MIMEs resolve to
 * application/msaccess before the upload POST.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { resolveAttachmentMime } from './attachments';

const PAGE = readFileSync(
  fileURLToPath(new URL('../page.tsx', import.meta.url)),
  'utf8',
);
const SUPERVISOR_TAB = readFileSync(
  fileURLToPath(new URL('../management/SupervisorChatTab.tsx', import.meta.url)),
  'utf8',
);
const CODE_SESSION_VIEW = readFileSync(
  fileURLToPath(new URL('./CodeSessionView.tsx', import.meta.url)),
  'utf8',
);

describe('chat composer pickers offer .accdb/.mdb', () => {
  it('page.tsx accept= lists .accdb/.mdb and application/msaccess', () => {
    const accept = PAGE.match(/accept="(image\/\*[^"]*)"/)?.[1] ?? '';
    expect(accept).toContain('.accdb');
    expect(accept).toContain('.mdb');
    expect(accept).toContain('application/msaccess');
  });

  it('SupervisorChatTab accept= lists .accdb/.mdb and application/msaccess', () => {
    const accept = SUPERVISOR_TAB.match(/accept="(image\/\*[^"]*)"/)?.[1] ?? '';
    expect(accept).toContain('.accdb');
    expect(accept).toContain('.mdb');
    expect(accept).toContain('application/msaccess');
  });

  it('CodeSessionView accept= lists .accdb/.mdb and its document routing sets admit them', () => {
    const accept = CODE_SESSION_VIEW.match(/accept="([^"]*)"/)?.[1] ?? '';
    expect(accept).toContain('.accdb');
    expect(accept).toContain('.mdb');
    expect(accept).toContain('application/msaccess');
    const docExts = CODE_SESSION_VIEW.match(/CODE_ATTACH_DOC_EXTS = new Set\(\[([^\]]*)\]\)/)?.[1] ?? '';
    expect(docExts).toContain("'accdb'");
    expect(docExts).toContain("'mdb'");
    const docMimes = CODE_SESSION_VIEW.match(/CODE_ATTACH_DOC_MIMES = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? '';
    expect(docMimes).toContain('application/msaccess');
    expect(docMimes).toContain('application/vnd.ms-access');
  });
});

describe('resolveAttachmentMime maps Access extensions to a concrete mime', () => {
  it('.accdb / .mdb with an empty or generic declared mime -> application/msaccess', () => {
    expect(resolveAttachmentMime('SheetDatabase.accdb', '')).toBe('application/msaccess');
    expect(resolveAttachmentMime('legacy.mdb', 'application/octet-stream')).toBe('application/msaccess');
    expect(resolveAttachmentMime('LEGACY.MDB', 'application/octet-stream')).toBe('application/msaccess');
  });

  it('a concrete declared Access mime wins over the extension map', () => {
    expect(resolveAttachmentMime('legacy.mdb', 'application/vnd.ms-access')).toBe('application/vnd.ms-access');
    expect(resolveAttachmentMime('db.accdb', 'application/x-msaccess')).toBe('application/x-msaccess');
  });
});
