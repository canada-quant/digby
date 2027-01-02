/**
 * SEC-8 i18n guard — no NEW hard-coded user-visible English in a converted file.
 *
 * Parses each fully converted file with the TypeScript compiler and flags:
 *   - JSX text containing a word (two or more letters), and
 *   - a string-literal value for a user-visible JSX attribute
 *     (title, aria-label, placeholder, alt, label, ariaLabel, …).
 * Copy belongs in lib/i18n/catalogs (docs/I18N.md "Adding a string").
 *
 * Only FULLY converted files are listed. The big partially converted ones
 * (crossmodel/page.tsx, CodeSessionView, code-transcript) mix converted shell
 * surfaces with long-tail English, so a whole-file scan there would be noise —
 * their converted regions are covered by the render tests instead
 * (i18n-render.test.tsx). Add a file here once it is fully converted.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export const CONVERTED_FILES = [
  'app/login/page.tsx',
  'app/verify-email/page.tsx',
  'app/digby/account/page.tsx',
  'app/digby/account/ProfileTab.tsx',
  'app/digby/account/UsageTab.tsx',
  'app/digby/account/BrowserNotificationsSection.tsx',
  'app/digby/account/LanguageSection.tsx',
  'app/digby/components/ChatComposer.tsx',
  'app/digby/components/FloatingChrome.tsx',
  'app/digby/components/GuestSidebar.tsx',
  'app/digby/components/rail-parts.tsx',
  'app/digby/components/ArchivedSection.tsx',
  'app/digby/components/DeepSearchDialog.tsx',
  'app/digby/components/ChatTransferMenu.tsx',
  'app/digby/agents/AgentMeetings.tsx', // SUP-4
  'app/digby/agents/MeetingView.tsx', // SUP-4
  'app/digby/agents/AgentProactive.tsx',
  'app/digby/agents/AgentPhone.tsx', // SUP-7
  'app/digby/account/PhoneTab.tsx', // SUP-7
  'app/digby/account/TelephonyAdminSection.tsx', // SUP-7
  'app/digby/phone/LineSettingsForm.tsx', // SUP-7
  'app/digby/phone/PhoneActivityList.tsx', // SUP-7
  'app/digby/notes/page.tsx', // CHAT-15
  'app/digby/notes/NotesView.tsx', // CHAT-15
  'app/digby/notes/NoteEditor.tsx', // CHAT-15
  'app/digby/notes/NoteHistory.tsx', // CHAT-15
  'app/digby/notes/AttachToChatDialog.tsx', // CHAT-15
  'app/digby/components/notes/AttachNoteButton.tsx', // CHAT-15
  'app/digby/components/notes/AttachedNotesBar.tsx', // CHAT-15
  'app/digby/components/notes/NoteEditCard.tsx', // CHAT-15
  'app/digby/components/notes/NotePreviewDialog.tsx', // CHAT-15
  'app/digby/account/ConnectorCatalogSection.tsx', // AGT-7
  'app/digby/account/AutomationBridgeDialog.tsx', // AGT-7
  'app/digby/account/LocalServerFields.tsx', // AGT-7
  // SUP-6 team agents
  'app/digby/agents/AgentTeam.tsx',
  'app/digby/agents/AgentLearnings.tsx',
  'app/digby/agents/AgentAnalytics.tsx',
  'app/digby/agents/TeamBadge.tsx',
  'app/digby/account/skills/SkillScan.tsx', // ENG-20
  'app/digby/account/skills/SkillSuggestions.tsx', // ENG-20
  'app/digby/account/skills/SkillRegistryBrowser.tsx', // ENG-20
  'app/digby/account/SkillRegistrySection.tsx', // ENG-20
  'app/digby/account/SkillsTab.tsx', // ENG-6 / ENG-20 follow-up
  'app/digby/account/McpServersSection.tsx', // AGT-7 follow-up
  'app/digby/account/WorkSyncPanel.tsx', // AGT-8
  'app/digby/account/WorkSourcesSection.tsx', // AGT-8
  // F1 chat capabilities (owner 2026-11-22, "everything is a chat")
  'app/digby/components/ChatCapabilitiesSection.tsx',
  'app/digby/components/TemplatePickerDialog.tsx',
  // Hermes-Plus P1: ready-made templates + pack import (template picker) and pinned skills + pack controls (chat Settings).
  'app/digby/components/AgentPackGallery.tsx',
  'app/digby/components/AgentPackSection.tsx',
  'components/i18n/LanguageSwitch.tsx',
  'components/ui/dialog.tsx',
  'components/ui/password-toggle.tsx',
  'components/ui/load-error-state.tsx',
  'components/ui/page-back-button.tsx',
  'app/digby/components/ClarifyingQaCard.tsx',
] as const;

/** User-visible string props. */
const TEXT_ATTRIBUTES = new Set(['title', 'aria-label', 'placeholder', 'alt', 'label', 'ariaLabel', 'showLabel', 'hideLabel', 'message', 'resizeLabel', 'collapseLabel']);

/** Text that is not translatable copy: product names, symbols, keyboard hints, codes. */
const ALLOWED = new Set(['Digby', 'Digby Code', 'Digby Kids', 'AGPL-3.0', '⌘⇧O', '⌘K']);

export function hardCodedText(file: string): string[] {
  const src = readFileSync(join(ROOT, file), 'utf8');
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const isWordy = (s: string) => /[A-Za-zÀ-ÿ]{2,}/.test(s) && !ALLOWED.has(s.trim());
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) {
      const text = node.getText(sf).replace(/\s+/g, ' ').trim();
      if (text && isWordy(text)) found.push(`text: ${text}`);
    } else if (ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)) {
      const name = node.name.getText(sf);
      const value = node.initializer.text;
      if (TEXT_ATTRIBUTES.has(name) && isWordy(value)) found.push(`${name}="${value}"`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe('SEC-8 — converted files carry no hard-coded JSX copy', () => {
  it.each(CONVERTED_FILES)('%s', (file) => {
    expect(hardCodedText(file)).toEqual([]);
  });

  it('the scanner catches what it should (self-test)', () => {
    const sf = 'app/digby/page.tsx'; // partially converted: still has long-tail English
    expect(hardCodedText(sf).length).toBeGreaterThan(0);
  });
});
