/**
 * A failed plain send must not leave a phantom bubble and an empty composer
 * (audit 2026-11-10, frontend-chat-ux #3).
 *
 * The view cleared the composer and appended the optimistic `tmp-*` echo
 * BEFORE building the stream URL. If `buildPlainStreamUrl` threw (the
 * >1500-char register failing is the common case), the catch only toasted
 * "Could not send the message." — the echo stayed in the transcript with no
 * answer and the text was gone, with no retry affordance.
 *
 * CodeSessionView is a 5,500-line component; these are source pins (the
 * repo's *wiring.test.ts idiom) on the catch region, not a render test.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const VIEW = read('./components/CodeSessionView.tsx');
const PAGE = read('./page.tsx');

function region(src: string, from: string, to: string): string {
  const a = src.indexOf(from);
  expect(a, `region anchor ${JSON.stringify(from)} missing`).toBeGreaterThanOrEqual(0);
  const b = src.indexOf(to, a + from.length);
  expect(b, `region anchor ${JSON.stringify(to)} missing after ${JSON.stringify(from)}`).toBeGreaterThan(a);
  return src.slice(a, b);
}

/** The plain send's failure handler (from its catch to the closing of the send
 *  function's plain branch). */
const CATCH = region(
  VIEW,
  '} catch (err) {\n          // The turn never started (the URL build / >1500-char register threw):',
  '      return;\n    }\n    const sendRoute = routeSend({',
);

describe('send failure — retract the echo and restore the draft', () => {
  it('removes the optimistic echo for THIS send', () => {
    expect(CATCH).toContain('const withoutEcho = messagesRef.current.filter(m => m.id !== echoId);');
    expect(CATCH).toContain('setMessages(withoutEcho);');
  });

  it('mirrors the retraction into the guest transcript store', () => {
    expect(CATCH).toContain('plainCfg.onTranscriptChange?.(withoutEcho);');
  });

  it('restores the typed text (never clobbering text typed while the send was in flight)', () => {
    expect(CATCH).toContain('const cur = composerRef.current?.getValue() ?? \'\';');
    expect(CATCH).toContain('if (message && !cur.trim()) {');
    expect(CATCH).toContain('composerRef.current.setValue(message);');
    // The view may have unmounted mid-send (chat switch) — then the draft goes
    // straight into the per-chat store, pinned to the account that typed it
    // (review B1: a write must never land in whatever bucket is current).
    expect(CATCH).toContain('writeDraft(draftKey, message, draftOwnerRef.current);');
  });

  it('also restores a failed hand-off send (home composer already cleared)', () => {
    // The text restore is NOT gated on !overrideMessage: a home-screen
    // auto-start send has already cleared the home composer, so losing it here
    // would lose a long first prompt entirely.
    expect(CATCH).toContain('if (!escalationOf) {');
    expect(CATCH).not.toContain('if (!overrideMessage && !escalationOf) {');
  });

  it('re-stages attachments the send had already consumed', () => {
    // Review M3 (2026-11-11): NOT gated on !overrideMessage — a home-composer
    // hand-off passes overrideMessage and STILL empties the bar via
    // takeAttachments, so the old gate silently dropped staged files whenever
    // the first send of a new chat failed.
    expect(CATCH).toContain('if (atts.length) plainCfg.restoreAttachments?.(atts, sid);');
    expect(CATCH).not.toContain('if (!overrideMessage && atts.length) plainCfg.restoreAttachments?.(atts');
  });

  it('the busy-queue failure path retracts its echo and restores the draft (review M3a)', () => {
    // The queue call runs AFTER the echo was appended and the composer cleared,
    // so a queue that never reached the server must undo both. Pinned on the
    // onFailed branch of the queuePlainBehindLive call.
    const queued = region(VIEW, 'void queuePlainBehindLive(', '        });\n        return;\n      }');
    expect(queued).toContain('onFailed: () => {');
    expect(queued).toContain('const withoutEcho = messagesRef.current.filter(m => m.id !== echoId);');
    expect(queued).toContain('plainCfg.onTranscriptChange?.(withoutEcho);');
    expect(queued).toContain('composerRef.current.setValue(message);');
    expect(queued).toContain('plainCfg.restoreAttachments?.(atts, sid);');
    // The producer must actually invoke it on both failure branches.
    const producer = region(VIEW, 'const queuePlainBehindLive = async', 'const send = async (');
    expect(producer).toContain("opts?.onFailed?.('Could not queue the message.');");
    expect(producer).toContain('opts?.onFailed?.(');
  });

  it('still stops the running state and shows the failure', () => {
    expect(CATCH).toContain('setLive({ parts: [], pendingApproval: null, running: false });');
    expect(CATCH).toContain('setRunning(sid, false);');
    expect(CATCH).toContain('toast.error(');
    // The old toast-only catch (no retraction, no restore) is gone.
    expect(CATCH).not.toContain('} catch {\n        toast.error(\'Could not send the message.\');');
  });

  it('does not touch the send latch (a retry is a normal new send)', () => {
    expect(CATCH).not.toContain('sendInFlightRef');
    expect(CATCH).not.toContain('sendStartedRef.current = null');
  });
});

describe('send failure — the page re-stages the chips', () => {
  it('wires restoreAttachments back into the originating per-chat attachment bucket, deduped', () => {
    expect(PAGE).toContain('restoreAttachments: (atts, targetChatId) => {');
    expect(PAGE).toContain('setAttachmentsFor(targetKey, prev => mergeRestoredAttachments(');
  });
});
