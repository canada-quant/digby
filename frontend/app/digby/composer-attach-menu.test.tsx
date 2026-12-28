/**
 * Composer attach menu (owner report 2026-12-25, ticket 441c71f6).
 *
 * THE REPORT: "we didn't want a new folder icon just the ability to upload
 * folders now it's more congested you were suppose to be simplifying things".
 * An earlier consolidation pass had added a standalone folder-upload icon
 * beside the attach button in every composer toolbar (home/plain chat,
 * coding/plain-mode session view, supervisor chat). Folder upload now lives
 * INSIDE the one attach control as an accessible menu ("Upload files" ·
 * "Upload folder"); drag-and-drop folder/ZIP uploads are unchanged.
 *
 * Idioms: react-dom/server render pins (node environment, no jsdom) + source
 * pins on the three ChatComposer hosts (same pattern as
 * ghost-composer-toggle.test.tsx and composer-attach-inflight-send.*.test.tsx).
 */

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import ComposerAttachMenu from './components/ComposerAttachMenu';

const readSrc = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const PAGE = readSrc('./page.tsx');
const VIEW = readSrc('./components/CodeSessionView.tsx');
const SUPERVISOR = readSrc('./management/SupervisorChatTab.tsx');
const COMPONENT = readSrc('./components/ComposerAttachMenu.tsx');
const EN = readSrc('../../lib/i18n/catalogs/en-CA/composer.ts');
const FR = readSrc('../../lib/i18n/catalogs/fr-CA/composer.ts');

const render = (props: Parameters<typeof ComposerAttachMenu>[0]) =>
  renderToStaticMarkup(createElement(ComposerAttachMenu, props));
const noop = () => {};

describe('ComposerAttachMenu — ONE top-level attach button', () => {
  it('renders exactly one toolbar trigger; folder upload is a menu item, not a second icon button', () => {
    const html = render({ onPickFiles: noop, onPickFolder: noop });
    // ONE trigger: the only aria-haspopup="menu" control, and no bare folder button.
    expect(html.match(/aria-haspopup="menu"/g)?.length).toBe(1);
    expect(html).toContain('data-composer-attach-menu');
    // The menu is closed (hidden) until the trigger is pressed.
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/role="menu"[^>]*hidden=""/);
    // Folder upload remains reachable as a menuitem of that one control.
    expect(html).toMatch(/data-attach-option="files"[^>]*role="menuitem"|role="menuitem"[^>]*data-attach-option="files"/);
    expect(html).toMatch(/role="menuitem"[^>]*data-attach-option="folder"/);
    expect(html).toContain('Upload files');
    expect(html).toContain('Upload folder');
    // Labels/roles are wired for assistive tech.
    expect(html).toContain('aria-label="Attach files or folder"');
    expect((html.match(/role="menuitem"/g) || []).length).toBe(2);
  });

  it('menu items are 44px targets and the trigger is the single attach circle', () => {
    const html = render({ onPickFiles: noop, onPickFolder: noop });
    expect((html.match(/min-h-11/g) || []).length).toBe(2);
    // The default trigger keeps the shared 34px circle (+5px hit-area pseudo-element = 44px).
    expect(html).toContain('relative flex size-[34px]');
    expect(html).toContain('before:absolute before:-inset-[5px]');
  });

  it('the trigger carries the menu-button aria wiring', () => {
    const html = render({ onPickFiles: noop, onPickFolder: noop });
    expect(html).toMatch(/aria-haspopup="menu"[^>]*aria-expanded="false"[^>]*aria-controls="[^"]+"/);
    expect(html).toMatch(/<div id="[^"]+" role="menu" aria-label="Attach files or folder"/);
  });

  it('the trigger glyph switches between plus (chat/code) and paperclip (supervisor)', () => {
    expect(render({ onPickFiles: noop, onPickFolder: noop })).toContain('lucide-plus');
    expect(render({ onPickFiles: noop, onPickFolder: noop, icon: 'paperclip' })).toContain('lucide-paperclip');
  });

  it('busy shows a spinner inside the same single trigger (never a second folder icon)', () => {
    const html = render({ onPickFiles: noop, onPickFolder: noop, busy: true });
    // The trigger (the aria-haspopup button) swaps its glyph for the spinner.
    const trigger = html.match(/<button[^>]*aria-haspopup="menu"[\s\S]*?<\/button>/)?.[0] || '';
    expect(trigger).toContain('animate-spin');
    expect(trigger).not.toContain('lucide-plus');
    // Still exactly ONE trigger; folder upload stays a menu item.
    expect(html.match(/aria-haspopup="menu"/g)?.length).toBe(1);
    expect(html).toContain('data-attach-option="folder"');
  });

  it('a host-supplied triggerClassName replaces the default circle (supervisor 44px coarse-pointer style)', () => {
    const html = render({
      onPickFiles: noop,
      onPickFolder: noop,
      icon: 'paperclip',
      triggerClassName: 'size-8 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11',
    });
    expect(html).toContain('size-8 [@media(pointer:coarse)]:min-h-11');
    expect(html).not.toContain('relative flex size-[34px]');
  });
});

describe('ComposerAttachMenu — keyboard + dismissal wiring (source pins)', () => {
  it('Escape closes back to the trigger; outside pointerdown and Tab close the menu', () => {
    expect(COMPONENT).toContain("document.addEventListener('pointerdown', onPointerDown)");
    expect(COMPONENT).toMatch(/const closeToTrigger = useCallback\(\(\) => \{\s*setOpen\(false\);\s*triggerRef\.current\?\.focus\(\);\s*\}, \[\]\);/);
    expect(COMPONENT).toMatch(/case 'Escape':\s*e\.preventDefault\(\);\s*closeToTrigger\(\);/);
    expect(COMPONENT).toMatch(/case 'Tab':[\s\S]*setOpen\(false\)/);
  });

  it('ArrowDown/ArrowUp/Home/End move focus among the menu items; ArrowDown on the trigger opens the menu', () => {
    expect(COMPONENT).toMatch(/case 'ArrowDown':[\s\S]*items\[\(current \+ 1 \+ items\.length\) % items\.length\]\?\.focus\(\)/);
    expect(COMPONENT).toMatch(/case 'ArrowUp':[\s\S]*items\[\(current - 1 \+ items\.length\) % items\.length\]\?\.focus\(\)/);
    expect(COMPONENT).toContain("case 'Home':");
    expect(COMPONENT).toContain("case 'End':");
    expect(COMPONENT).toMatch(/onTriggerKeyDown[\s\S]*e\.key === 'ArrowDown' \|\| e\.key === 'ArrowUp'[\s\S]*setOpen\(true\)/);
  });

  it('choosing an item calls the picker synchronously inside the click gesture', () => {
    expect(COMPONENT).toMatch(/const choose = useCallback\(\(which: 'files' \| 'folder'\) => \{\s*setOpen\(false\);/);
    expect(COMPONENT).toMatch(/if \(which === 'files'\) onPickFiles\(\);\s*else onPickFolder\(\);/);
  });
});

describe('every composer host uses the ONE attach control (source pins)', () => {
  for (const [name, src] of [['page.tsx', PAGE], ['CodeSessionView.tsx', VIEW], ['SupervisorChatTab.tsx', SUPERVISOR]] as const) {
    it(`${name}: one ComposerAttachMenu wired to BOTH hidden inputs, no standalone folder icon`, () => {
      expect((src.match(/<ComposerAttachMenu/g) || []).length).toBe(1);
      expect(src).toContain('onPickFiles={() => fileInputRef.current?.click()}');
      expect(src).toContain('onPickFolder={() => folderInputRef.current?.click()}');
      // No leftover standalone folder-upload icon anywhere in the host.
      expect(src).not.toContain('FolderUp');
      expect(src).not.toContain("tComposer('addFolder')");
      expect(src).not.toContain("tComposer('attachFolder')");
      expect(src).not.toContain('Attach folder');
    });

    it(`${name}: folder + ZIP upload paths are preserved (hidden webkitdirectory input, drag-and-drop resolver)`, () => {
      expect(src).toContain("webkitdirectory: ''");
      expect(src).toContain('folderInputRef');
      expect(src).toContain('resolveDroppedFilesAndFolders');
    });
  }

  it('the shared control localizes its own trigger + menu labels from the composer catalog (supervisor included)', () => {
    expect(COMPONENT).toContain("const t = useT('composer');");
    expect(COMPONENT).toContain("aria-label={t('attachMenu')}");
    expect(COMPONENT).toContain("title={filesTitle ?? t('attachMenu')}");
    // Supervisor chat no longer hardcodes the old standalone labels.
    expect(SUPERVISOR).not.toContain('title="Attach files"');
    expect(SUPERVISOR).not.toContain('aria-label="Attach files"');
  });
});

describe('composer catalog carries the attach-menu labels in both locales', () => {
  it('en-CA + fr-CA define attachMenu / attachMenuFiles / attachMenuFolder', () => {
    for (const cat of [EN, FR]) {
      expect(cat).toMatch(/attachMenu:\s*'[^']+'/);
      expect(cat).toMatch(/attachMenuFiles:\s*'[^']+'/);
      expect(cat).toMatch(/attachMenuFolder:\s*'[^']+'/);
    }
    expect(EN).toContain("attachMenuFiles: 'Upload files'");
    expect(EN).toContain("attachMenuFolder: 'Upload folder'");
    expect(FR).toContain("attachMenuFolder: 'Téléverser un dossier'");
  });

  it('the retired standalone-folder labels are gone from both catalogs', () => {
    for (const cat of [EN, FR]) {
      expect(cat).not.toMatch(/\baddFolder:/);
      expect(cat).not.toMatch(/\battachFolder:/);
    }
  });
});
