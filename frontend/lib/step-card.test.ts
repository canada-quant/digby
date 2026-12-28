/**
 * Step card detection (ticket 9f94d009) — lib/step-card.ts.
 * Behavioural: a numbered list that sends the user out of the chat becomes a
 * card; an ordinary numbered explanation does not.
 */

import { describe, expect, it } from 'vitest';
import { detectSteps, stepCardDisplayTitle, stepCardTitle } from './step-card';

const INSTRUCTIONS = [
  'Go to **Account → Integrations** and do the following:',
  '## Connect your tools',
  '',
  '1. Open [the integrations page](https://digby.ai/account?tab=integrations).',
  '2. Choose **Slack** and paste the token.',
  '3. Go back to Settings.',
  '4. Return here and tell me it is done.',
].join('\n');

describe('detectSteps', () => {
  it('detects a 4-step "Account → Integrations" list and strips links and bold', () => {
    const steps = detectSteps(INSTRUCTIONS);
    expect(steps).toHaveLength(4);
    expect(steps!.map((s) => s.text)).toEqual([
      'Open the integrations page.',
      'Choose Slack and paste the token.',
      'Go back to Settings.',
      'Return here and tell me it is done.',
    ]);
    expect(steps!.every((s) => s.done === false)).toBe(true);
  });

  it('returns null for a plain 3-step cooking list with no cue', () => {
    const md = 'Sauté an onion:\n\n1. Slice the onion.\n2. Heat the butter.\n3. Cook until golden.';
    expect(detectSteps(md)).toBeNull();
  });

  it('a bare mention of "account" or "settings" with no path arrow is NOT a cue', () => {
    const md = 'Check your bank account before you start. Then:\n\n1. Call the bank\n2. Ask about the settings fee\n3. Wait';
    expect(detectSteps(md)).toBeNull();
  });
  it('still returns null for a cue elsewhere when the list is not contiguous or has fewer than 2 items', () => {
    expect(detectSteps('Open the settings. Then:\n1. One.\n3. Three.')).toBeNull();
    expect(detectSteps('See https://example.com.\n\n1. Only one step.')).toBeNull();
    expect(detectSteps('')).toBeNull();
  });

  it('a bare URL is a cue; "open the browser" is a cue', () => {
    expect(detectSteps('Docs: https://example.com/x\n1. A.\n2. B.')).toHaveLength(2);
    expect(detectSteps('Open the browser tab.\n1. A.\n2. B.')).toHaveLength(2);
  });
});

describe('detectSteps — whole-list parsing (reviewer round 3)', () => {
  it('a sub-bullet under an item is a detail: all 3 steps are kept', () => {
    const md = 'Open **Account → Integrations** and do the following:\n1. Open settings\n2. Choose Slack\n   - Pick workspace\n3. Return here';
    expect(detectSteps(md)!.map((s) => s.text)).toEqual(['Open settings', 'Choose Slack', 'Return here']);
  });

  it('an indented numbered line is a detail of the item above, never a new top-level step', () => {
    const md = 'Open the settings, then:\n1. Open settings\n  2. Nested detail\n2. Choose Slack\n3. Return here';
    expect(detectSteps(md)!.map((s) => s.text)).toEqual(['Open settings', 'Choose Slack', 'Return here']);
  });

  it('a loose list (blank lines between items, an indented detail paragraph) is detected whole', () => {
    const md = 'Docs: https://example.com\n\n1. Open settings\n\n   the gear icon\n\n2. Choose Slack\n\n3. Return here\n\nDone.';
    expect(detectSteps(md)!.map((s) => s.text)).toEqual(['Open settings', 'Choose Slack', 'Return here']);
  });

  it('stops at a later top-level number out of sequence (a new list never becomes steps)', () => {
    const md = 'Open the settings. Then:\n1. One\n2. Two\n\nSomething else:\n\n1. Again\n2. Other';
    expect(detectSteps(md)!.map((s) => s.text)).toEqual(['One', 'Two']);
    expect(detectSteps('Open the settings. Then:\n1. One\n3. Three')).toBeNull();
  });

  it('`1)` syntax stays unsupported', () => {
    expect(detectSteps('Open the settings. Then:\n1) One\n2) Two')).toBeNull();
  });

  it('ignores code fences and inline code: a fenced numbered example after a URL is not a card', () => {
    const md = 'See https://example.com/docs.\n\n```md\n1. Not an instruction\n2. Example only\n```\n\nThat is all.';
    expect(detectSteps(md)).toBeNull();
    expect(detectSteps('Open the settings. `1. inline one` then `2. inline two`.')).toBeNull();
    // The cue must live in prose too: a URL only inside the fence does not qualify the list.
    expect(detectSteps('Look at this:\n\n```\nhttps://example.com\n```\n\n1. A\n2. B')).toBeNull();
  });
});

describe('detectSteps — diagnostic framing is not a checklist (ticket 9c9de74c)', () => {
  const SPOTLIGHT_REPLY = [
    'The indexer itself is fine on the Mini — so this is a Spotlight UI problem.',
    '',
    'Most likely causes, in order:',
    '',
    '1. **The shortcut got unbound or reassigned.** System Settings → Keyboard → Keyboard Shortcuts → Spotlight — check "Show Spotlight search" is still ticked with ⌘Space.',
    '2. **The SpotlightAgent process is wedged** while the indexer behind it runs fine. Quit it from Activity Monitor or run `killall Spotlight` in Terminal.',
    '3. **A restart** clears it if the above don\'t.',
    '',
    'I didn\'t change anything on the Mini — it was a read-only look.',
  ].join('\n');

  it('rejects a numbered list of "Most likely causes" even though an item names Settings → Keyboard', () => {
    expect(detectSteps(SPOTLIGHT_REPLY)).toBeNull();
  });

  it('still detects a real instruction list that names the same Settings path', () => {
    const md = [
      'To bring the search bar back, do this:',
      '1. Open System Settings → Keyboard → Keyboard Shortcuts and tick Show Spotlight search.',
      '2. Return here and tell me if the field appears.',
    ].join('\n');
    expect(detectSteps(md)?.map((s) => s.text)).toEqual([
      'Open System Settings → Keyboard → Keyboard Shortcuts and tick Show Spotlight search.',
      'Return here and tell me if the field appears.',
    ]);
  });
});

describe('stripCode', () => {
  it('strips tilde fences too, so a fenced numbered example is never a card', () => {
    const md = 'See https://example.com. Then:\n\n~~~\n1. fake\n2. fake\n~~~\n\n1. Open Account → Integrations\n2. Click Connect';
    expect(detectSteps(md)?.map((s) => s.text)).toEqual(['Open Account → Integrations', 'Click Connect']);
  });
});

describe('stepCardTitle', () => {
  it('prefers the heading immediately before the list', () => {
    expect(stepCardTitle(INSTRUCTIONS)).toBe('Connect your tools');
    expect(stepCardTitle('Intro.\n\n**Set up Slack**\n1. A.\n2. B.')).toBe('Set up Slack');
  });

  it('falls back to the first sentence, then to "Steps"; caps at 60 chars', () => {
    expect(stepCardTitle('To connect Slack, do this now.\n\n1. A.\n2. B.')).toBe('To connect Slack, do this now.');
    expect(stepCardTitle('1. A.\n2. B.')).toBe('Steps');
    expect(stepCardTitle('')).toBe('Steps');
    const long = `${'word '.repeat(30)}.`;
    const title = stepCardTitle(`${long}\n1. A.\n2. B.`);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title.endsWith('…')).toBe(true);
  });

  it('never leaves raw "## " heading markers in a prose-fallback title (ticket c87e9d37)', () => {
    expect(stepCardTitle('## Current Status\nTwo things happen\n1. A\n2. B')).toBe('Current Status Two things happen');
    expect(stepCardTitle('Intro\n## Current Status\nTwo things happen\n1. A\n2. B')).toBe('Intro Current Status Two things happen');
  });
});

describe('stepCardDisplayTitle', () => {
  it('strips heading markers, emphasis and links from a stored title and clamps it', () => {
    expect(stepCardDisplayTitle('## Current Status Two things happen')).toBe('Current Status Two things happen');
    expect(stepCardDisplayTitle('**Set up** [Slack](https://x.y)')).toBe('Set up Slack');
    expect(stepCardDisplayTitle(`${'word '.repeat(30)}.`).length).toBeLessThanOrEqual(60);
    expect(stepCardDisplayTitle('')).toBe('Steps');
  });
});
