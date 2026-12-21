/**
 * SUP-4 meeting sessions — tests.
 *
 * Two halves:
 *   1. PURE (no browser): URL parsing / redaction, the guest name, "Digby
 *      leave" and addressed-question detection, the caption merger and the
 *      chat de-duplicator (the same file backend jest covers in CI).
 *   2. FIXTURES (real Chromium through Playwright): the driver joins local
 *      HTML pages that mimic each client's DOM — Google Meet (current and
 *      classic UI), the Zoom web client and Teams on the web — served for the
 *      REAL join URLs through context.route (every other request is aborted,
 *      so nothing leaves the machine). Lobby, admission, captions, chat, the
 *      announcement, "Digby leave", left alone, removed, ended, denied,
 *      sign-in-only, lobby timeout, the HTTP API with its HMAC auth, and the
 *      gated audio fallback.
 *
 * Not in CI (browser-service tests never are). Run:
 *   cd browser-service
 *   ../backend/node_modules/.bin/tsc -p tsconfig.json --outDir <scratch> --typeRoots ../backend/node_modules/@types
 *   node --test <scratch>/meeting/meeting.test.js
 * The fixture half needs `require('playwright')` with Chromium installed; it
 * skips itself (and says so) when Playwright cannot launch.
 */

import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { after, before, describe, test } from 'node:test';
import { BrowserContextManager, createServer, type PlaywrightModule } from '../core';
import { meetingRoutes } from './http';
import { MeetingManager } from './manager';
import type { MeetingEvent, MeetingSession } from './session';
import {
  CaptionMerger, ChatDeduper, addressedQuestion, botDisplayName, detectMeetingPlatform, findMeetingLinks, isLeaveCommand,
  normalizeSpeaker, parseMeetingUrl, redactMeetingUrl, redactUrlsInText, zoomWebClientUrl,
} from './shared';

// ── 1. Pure logic ────────────────────────────────────────────────────────────

describe('shared: URLs', () => {
  test('recognises and normalises the three platforms', () => {
    assert.deepStrictEqual(parseMeetingUrl('https://meet.google.com/abc-defg-hij?authuser=1&hs=122'), {
      platform: 'meet', url: 'https://meet.google.com/abc-defg-hij', redacted: 'https://meet.google.com/abc-…-hij', meetingId: 'abc-defg-hij',
    });
    const z = parseMeetingUrl('https://us02web.zoom.us/j/81234567890?pwd=FAKEpassc0de.1&uname=x')!;
    assert.strictEqual(z.platform, 'zoom');
    assert.strictEqual(z.url, 'https://us02web.zoom.us/j/81234567890?pwd=FAKEpassc0de.1');
    assert.strictEqual(z.redacted, 'https://us02web.zoom.us/j/812…890?pwd=[redacted]');
    assert.strictEqual(zoomWebClientUrl(z), 'https://us02web.zoom.us/wc/join/81234567890?pwd=FAKEpassc0de.1');
    const t = parseMeetingUrl('https://teams.microsoft.com/l/meetup-join/19%3ameeting_FAKE%40thread.v2/0?context=%7b%22Tid%22%3a%22fake%22%7d')!;
    assert.strictEqual(t.platform, 'teams');
    assert.strictEqual(t.redacted, 'https://teams.microsoft.com/l/meetup-join/[redacted]');
    assert.strictEqual(parseMeetingUrl('https://teams.live.com/meet/9876543210123?p=FAKEp4ss')!.redacted, 'https://teams.live.com/meet/987…123?p=[redacted]');
  });

  test('rejects lookalikes, credentials in the URL and other hosts', () => {
    for (const bad of ['https://meet.google.com.evil.test/abc-defg-hij', 'https://evil.test/meet.google.com/abc-defg-hij', 'https://user:pw@meet.google.com/abc-defg-hij',
      'https://meet.google.com/not-a-code', 'javascript:alert(1)', 'https://notzoom.us.evil.test/j/81234567890', '']) {
      assert.strictEqual(parseMeetingUrl(bad), null, bad);
    }
    assert.strictEqual(detectMeetingPlatform('zoom.us/j/81234567890'), 'zoom');
  });

  test('unwraps Outlook safelinks and Google redirects', () => {
    const wrapped = `https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent('https://meet.google.com/xyz-abcd-efg')}&data=FAKE`;
    assert.strictEqual(parseMeetingUrl(wrapped)?.url, 'https://meet.google.com/xyz-abcd-efg');
  });

  test('redaction never shows a passcode, and non-meeting URLs keep only their host', () => {
    assert.strictEqual(redactMeetingUrl('https://example.test/path?token=FAKE'), 'https://example.test/[redacted]');
    const line = redactUrlsInText('joining https://zoom.us/j/81234567890?pwd=FAKEsecret now.');
    assert.ok(!line.includes('FAKEsecret') && line.includes('pwd=[redacted]'), line);
  });

  test('finds join links in calendar text', () => {
    const links = findMeetingLinks('Join: https://meet.google.com/abc-defg-hij\nor dial in. Backup https://zoom.us/j/81234567890?pwd=FAKE.');
    assert.deepStrictEqual(links.map((l) => l.platform), ['meet', 'zoom']);
  });
});

describe('shared: names and commands', () => {
  test('the guest name uses the owner first name only', () => {
    assert.strictEqual(botDisplayName('Ana María Lima'), 'Digby (notes for Ana)');
    assert.strictEqual(botDisplayName('  '), 'Digby (notes)');
    assert.strictEqual(botDisplayName('<script>'), 'Digby (notes for script)');
  });

  test('"Digby leave" — typed at the start of a chat message, or spoken anywhere', () => {
    for (const yes of ['Digby leave', 'digby, leave', '@Digby leave please', 'Digby (notes for Ana) leave', 'Hey Digby: leave']) assert.ok(isLeaveCommand(yes), yes);
    for (const no of ["don't make Digby leave yet", 'Digby leaves at 5', 'Digby, what was the deadline?', 'leave it, Digby']) assert.ok(!isLeaveCommand(no), no);
    assert.ok(isLeaveCommand('ok thanks everyone. Digby, leave.', { spoken: true }));
    assert.ok(!isLeaveCommand('Digby is leaving soon', { spoken: true }));
  });

  test('addressed questions', () => {
    assert.strictEqual(addressedQuestion('Digby, what did we decide about pricing?'), 'what did we decide about pricing?');
    assert.strictEqual(addressedQuestion('@Digby summarize the last 5 minutes'), 'summarize the last 5 minutes');
    assert.strictEqual(addressedQuestion('Digby what is the deadline'), 'what is the deadline');
    assert.strictEqual(addressedQuestion('Digby is great'), null);
    assert.strictEqual(addressedQuestion('Digby can you recap'), 'can you recap');
    assert.strictEqual(addressedQuestion('Digby can be wrong'), null);
    assert.strictEqual(addressedQuestion('Digby leave'), null);
    assert.strictEqual(addressedQuestion('I asked Digby, yesterday'), null);
  });

  test('speaker names are cleaned; a missing name continues the previous speaker', () => {
    assert.strictEqual(normalizeSpeaker('Ana Lima (Guest)'), 'Ana Lima');
    assert.strictEqual(normalizeSpeaker('', 'Ana'), 'Ana');
    assert.strictEqual(normalizeSpeaker(null), 'Unknown speaker');
  });
});

describe('shared: caption merger', () => {
  test('a growing block becomes ONE line once stable', () => {
    const m = new CaptionMerger({ stableMs: 1000 });
    assert.deepStrictEqual(m.push([{ speaker: 'Ana', text: 'we should' }], 0), []);
    assert.deepStrictEqual(m.push([{ speaker: 'Ana', text: 'We should ship' }], 300), []);
    assert.deepStrictEqual(m.push([{ speaker: 'Ana', text: 'We should ship on Friday.' }], 600), []);
    const out = m.push([{ speaker: 'Ana', text: 'We should ship on Friday.' }], 1700);
    assert.deepStrictEqual(out.map((l) => [l.speaker, l.text]), [['Ana', 'We should ship on Friday.']]);
    // still on screen: never emitted twice
    assert.deepStrictEqual(m.push([{ speaker: 'Ana', text: 'We should ship on Friday.' }], 4000), []);
  });

  test('a front-trimmed block appends only the new words', () => {
    const m = new CaptionMerger({ stableMs: 1000 });
    m.push([{ speaker: 'Bo', text: 'the budget for the next quarter is' }], 0);
    m.push([{ speaker: 'Bo', text: 'for the next quarter is about forty thousand' }], 200);
    const out = m.flush(300);
    assert.strictEqual(out[0].text, 'the budget for the next quarter is about forty thousand');
  });

  test('a continuation after a finished line emits only its new words', () => {
    const m = new CaptionMerger({ stableMs: 500 });
    m.push([{ speaker: 'Ana', text: 'hello everyone' }], 0);
    assert.deepStrictEqual(m.push([{ speaker: 'Ana', text: 'hello everyone' }], 600).map((l) => l.text), ['hello everyone']);
    m.push([{ speaker: 'Ana', text: 'hello everyone thanks for coming' }], 700);
    assert.deepStrictEqual(m.flush(800).map((l) => l.text), ['thanks for coming']);
  });

  test('two speakers and a revision', () => {
    const m = new CaptionMerger({ stableMs: 1000 });
    m.push([{ speaker: 'Ana', text: 'I think we should ship on friday' }, { speaker: 'Bo', text: 'agreed' }], 0);
    m.push([{ speaker: 'Ana', text: 'I think we should ship it on Friday' }, { speaker: 'Bo', text: 'agreed, Friday works' }], 200);
    const out = m.flush(300).map((l) => `${l.speaker}: ${l.text}`);
    assert.deepStrictEqual(out, ['Ana: I think we should ship it on Friday', 'Bo: agreed, Friday works']);
  });

  test('a block with no name continues the block above it', () => {
    const m = new CaptionMerger({ stableMs: 1000 });
    const out = [...m.push([{ speaker: 'Ana', text: 'first we review the numbers' }, { speaker: null, text: 'then we pick a date' }], 0), ...m.flush(100)];
    assert.deepStrictEqual(out.map((l) => `${l.speaker}: ${l.text}`), ['Ana: first we review the numbers', 'Ana: then we pick a date']);
  });

  test('chat de-duplication counts repeats once each', () => {
    const d = new ChatDeduper();
    assert.strictEqual(d.push([{ sender: 'Ana', text: 'ok' }]).length, 1);
    assert.strictEqual(d.push([{ sender: 'Ana', text: 'ok' }]).length, 0);
    assert.strictEqual(d.push([{ sender: 'Ana', text: 'ok' }, { sender: 'Ana', text: 'ok' }]).length, 1);
  });
});

// ── 2. Fixtures in real Chromium ─────────────────────────────────────────────

let playwright: PlaywrightModule | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  playwright = require('playwright') as PlaywrightModule;
} catch {
  playwright = null;
}

function fixturesDir(): string {
  const candidates = [
    process.env.MEETING_FIXTURES_DIR || '',
    path.join(__dirname, '__fixtures__'),
    path.resolve(process.cwd(), 'src/meeting/__fixtures__'),
    path.resolve(process.cwd(), 'services/browser/src/meeting/__fixtures__'),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(path.join(c, 'meet.html'))) return c;
  throw new Error(`meeting fixtures not found (tried ${candidates.join(', ')}); set MEETING_FIXTURES_DIR`);
}

const SECRET = 'meeting-test-secret';
const TIMINGS = { tickMs: 100, prejoinTimeoutMs: 8_000, captionAttempts: 6, chatAttempts: 4, captionStableMs: 400, missedAdmittedTicks: 3 };

const MEET_URL = 'https://meet.google.com/abc-defg-hij';
const ZOOM_URL = 'https://us02web.zoom.us/j/81234567890?pwd=FAKEpasscode';
const TEAMS_URL = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_FAKE%40thread.v2/0?context=%7b%7d';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('meeting sessions against client fixtures (real Chromium)', { skip: !playwright ? 'playwright is not installed' : false }, () => {
  let mgr: BrowserContextManager;
  let meetings: MeetingManager;
  let dataDir: string;
  let fixtures: string;
  let launchError: string | null = null;
  let n = 0;

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsvc-meet-'));
    try {
      fixtures = fixturesDir();
    } catch (e) {
      // The image deletes src/ after building, so the fixtures are not there: skip, saying why.
      launchError = e instanceof Error ? e.message : String(e);
    }
    mgr = new BrowserContextManager({ port: 0, secret: SECRET, dataDir, contextsMax: 8, idleMs: 60_000, playwright: playwright as PlaywrightModule });
    meetings = new MeetingManager(mgr, { maxMeetings: 3, retainEndedMs: 60_000, timings: TIMINGS });
    try {
      await mgr.ensureContext('warmup');
      await mgr.closeContext('warmup');
    } catch (e) {
      launchError = e instanceof Error ? e.message : String(e);
    }
  });

  after(async () => {
    await meetings?.closeAll();
    await mgr?.closeAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  /** Serve the fixture for the platform's real hosts; abort everything else. */
  async function routeFixtures(key: string, file: string, config: Record<string, unknown> = {}) {
    const live = await mgr.ensureContext(key);
    const ctx = live.context as any;
    const controller = fs.readFileSync(path.join(fixtures, 'fixture-controller.js'), 'utf8');
    const html = fs.readFileSync(path.join(fixtures, file), 'utf8').replace('<head>', `<head><script>window.__FX_CONFIG = ${JSON.stringify(config)};</script>`);
    await ctx.route('**/*', (route: any) => route.abort());
    await ctx.route(/^https:\/\/(meet\.google\.com|([a-z0-9-]+\.)?zoom\.us|teams\.microsoft\.com|teams\.live\.com)\//, (route: any) => {
      const u = new URL(route.request().url());
      if (u.pathname.endsWith('/__fixture-controller.js')) return route.fulfill({ status: 200, contentType: 'application/javascript', body: controller });
      return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    });
  }

  /** Poll the session like the backend does, accumulating every event. */
  function collector(session: MeetingSession) {
    const events: MeetingEvent[] = [];
    let cursor = 0;
    const drain = () => {
      const snap = session.snapshot(cursor);
      events.push(...snap.events);
      cursor = snap.nextSeq;
      return snap;
    };
    const waitFor = async (pred: (evs: MeetingEvent[]) => boolean, ms = 8000, what = 'condition') => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        drain();
        if (pred(events)) return;
        await sleep(50);
      }
      drain();
      throw new Error(`timed out waiting for ${what}; events: ${JSON.stringify(events.map((e) => ({ ...e, ...(e.type === 'audio' ? { dataBase64: '…' } : {}) })))}`);
    };
    return { events, drain, waitFor };
  }

  const ended = (evs: MeetingEvent[]) => evs.find((e) => e.type === 'ended') as Extract<MeetingEvent, { type: 'ended' }> | undefined;
  const fx = async (key: string, js: string) => (await mgr.pageFor(key)).evaluate<any>(js);

  async function startMeeting(platform: 'meet' | 'zoom' | 'teams', url: string, file: string, config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
    if (launchError) return null;
    n += 1;
    const key = `meeting:test-${n}`;
    await routeFixtures(key, file, config);
    const r = meetings.start({ sessionId: key, platform, url, botName: 'Digby (notes for Ana)', announce: 'Digby is taking notes for Ana. Say "Digby leave" to remove me.', ...extra });
    assert.ok(r.ok, JSON.stringify(r));
    const session = meetings.get(key)!;
    return { key, session, c: collector(session) };
  }

  test('Google Meet: guest join, lobby, captions, chat, announcement, "Digby leave"', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const m = (await startMeeting('meet', MEET_URL, 'meet.html', { admit: 'manual' }))!;
    await m.c.waitFor((e) => e.some((x) => x.type === 'state' && x.state === 'lobby'), 8000, 'lobby');
    const log1: string[] = await fx(m.key, '__fx.log');
    assert.ok(log1.includes('dismissed'), 'dismissed the no-mic/no-camera prompt');
    assert.ok(log1.includes('mic_off') && log1.includes('camera_off'), `mic and camera off: ${log1}`);
    assert.ok(log1.includes('join:Digby (notes for Ana)'), `joined with the guest name: ${log1}`);
    await fx(m.key, '__fx.admit()');
    await m.c.waitFor((e) => e.some((x) => x.type === 'notice' && x.code === 'announced'), 8000, 'announcement');
    assert.ok(m.c.events.some((x) => x.type === 'notice' && x.code === 'selector_set' && x.detail === 'meet/2026-11'));
    assert.ok(m.c.events.some((x) => x.type === 'notice' && x.code === 'captions_on'));
    const sent: string[] = await fx(m.key, '__fx.sent');
    assert.deepStrictEqual(sent, ['Digby is taking notes for Ana. Say "Digby leave" to remove me.']);

    // Captions: a growing block, then a second speaker.
    await fx(m.key, "__fx.caption('Ana Lima', 'so the plan')");
    await sleep(150);
    await fx(m.key, "__fx.caption('Ana Lima', 'So the plan is to ship on Friday.')");
    await fx(m.key, "__fx.caption('Bo Chen', 'Sounds good to me')");
    await m.c.waitFor((e) => e.filter((x) => x.type === 'caption').length >= 2, 6000, 'two caption lines');
    const caps = m.c.events.filter((x) => x.type === 'caption').map((x: any) => `${x.speaker}: ${x.text}`);
    assert.deepStrictEqual(caps, ['Ana Lima: So the plan is to ship on Friday.', 'Bo Chen: Sounds good to me']);

    // Chat: the announcement reads back as our own; a question is a normal message.
    await fx(m.key, "__fx.chat('Bo Chen', 'Digby, what did we decide?')");
    await m.c.waitFor((e) => e.some((x) => x.type === 'chat' && !x.self), 4000, 'chat message');
    const chats = m.c.events.filter((x) => x.type === 'chat') as any[];
    assert.ok(chats.some((x) => x.self && x.text.startsWith('Digby is taking notes')), 'own announcement flagged self');
    assert.ok(chats.some((x) => !x.self && x.sender === 'Bo Chen' && x.text === 'Digby, what did we decide?'));

    // Posting through the session (what the backend's answer does).
    assert.deepStrictEqual(await m.session.postChat('We decided to ship on Friday.'), { ok: true });
    assert.ok((await fx(m.key, '__fx.sent')).includes('We decided to ship on Friday.'));

    // "Digby leave" — leaves at once, with no round trip.
    await fx(m.key, "__fx.chat('Bo Chen', 'Digby leave')");
    await m.c.waitFor((e) => !!ended(e), 4000, 'ended');
    assert.strictEqual(ended(m.c.events)!.reason, 'leave_command');
    assert.ok(m.c.events.some((x) => x.type === 'notice' && x.code === 'left_by_button'), 'pressed Leave call');
    assert.strictEqual(m.session.state, 'ended');
  });

  test('Google Meet: left alone → leaves', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const m = (await startMeeting('meet', MEET_URL, 'meet.html', { admit: 'auto', count: 3 }, { aloneTimeoutMs: 1000 }))!;
    await m.c.waitFor((e) => e.some((x) => x.type === 'state' && x.state === 'joined'), 8000, 'joined');
    await m.c.waitFor((e) => e.some((x) => x.type === 'participants' && x.count === 3), 4000, 'participants 3');
    const page = await mgr.pageFor(m.key);
    await page.evaluate('__fx.setCount(1)');
    await m.c.waitFor((e) => !!ended(e), 6000, 'ended alone');
    assert.strictEqual(ended(m.c.events)!.reason, 'alone');
  });

  test('Google Meet: removed, and ended by the host', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const a = (await startMeeting('meet', MEET_URL, 'meet.html', { admit: 'auto' }))!;
    await a.c.waitFor((e) => e.some((x) => x.type === 'state' && x.state === 'joined'), 8000, 'joined');
    await fx(a.key, '__fx.remove()');
    await a.c.waitFor((e) => !!ended(e), 4000, 'removed');
    assert.strictEqual(ended(a.c.events)!.reason, 'removed');

    const b = (await startMeeting('meet', MEET_URL, 'meet.html', { admit: 'auto' }))!;
    await b.c.waitFor((e) => e.some((x) => x.type === 'state' && x.state === 'joined'), 8000, 'joined');
    await fx(b.key, "__fx.caption('Ana', 'last words before the end')");
    await sleep(150);
    await fx(b.key, '__fx.end()');
    await b.c.waitFor((e) => !!ended(e), 4000, 'ended');
    assert.strictEqual(ended(b.c.events)!.reason, 'ended');
    // The open caption line is flushed before the end event.
    const lastCaption = b.c.events.filter((x) => x.type === 'caption').pop() as any;
    assert.strictEqual(lastCaption?.text, 'last words before the end');
  });

  test('Google Meet: denied, sign-in only, lobby timeout', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const d = (await startMeeting('meet', MEET_URL, 'meet.html', { admit: 'deny' }))!;
    await d.c.waitFor((e) => !!ended(e), 8000, 'denied');
    assert.strictEqual(ended(d.c.events)!.reason, 'denied');

    const s = (await startMeeting('meet', MEET_URL, 'meet.html', { signIn: true }))!;
    await s.c.waitFor((e) => !!ended(e), 8000, 'sign-in');
    assert.strictEqual(ended(s.c.events)!.reason, 'sign_in_required');

    const l = (await startMeeting('meet', MEET_URL, 'meet.html', { admit: 'manual' }, { lobbyTimeoutMs: 1200 }))!;
    await l.c.waitFor((e) => !!ended(e), 8000, 'lobby timeout');
    assert.strictEqual(ended(l.c.events)!.reason, 'lobby_timeout');
    assert.ok(l.c.events.some((x) => x.type === 'state' && x.state === 'lobby'));
  });

  test('Google Meet classic UI: the versioned selector set is picked and works', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const m = (await startMeeting('meet', MEET_URL, 'meet-legacy.html', { admit: 'auto' }))!;
    await m.c.waitFor((e) => e.some((x) => x.type === 'notice' && x.code === 'captions_on'), 8000, 'captions on');
    assert.ok(m.c.events.some((x) => x.type === 'notice' && x.code === 'selector_set' && x.detail === 'meet/2024-classic'));
    assert.ok(!m.c.events.some((x) => x.type === 'notice' && x.code === 'selector_set' && x.detail === 'meet/2026-11'));
    const log: string[] = await fx(m.key, '__fx.log');
    assert.ok(log.includes('mic_off') && log.includes('camera_off'), `classic toggles: ${log}`);
    await fx(m.key, "__fx.caption('Cy', 'classic captions still read')");
    await m.c.waitFor((e) => e.some((x) => x.type === 'caption'), 4000, 'caption');
    meetings.leave(m.key);
    await m.c.waitFor((e) => !!ended(e), 4000, 'left');
    assert.strictEqual(ended(m.c.events)!.reason, 'requested');
    assert.ok(m.c.events.some((x) => x.type === 'notice' && x.code === 'left_by_button'));
  });

  test('Zoom web client: cookie banner, waiting room, captions menu, active-speaker names, contenteditable chat, leave with confirm', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const m = (await startMeeting('zoom', ZOOM_URL, 'zoom.html', { admit: 'manual' }))!;
    await m.c.waitFor((e) => e.some((x) => x.type === 'state' && x.state === 'lobby'), 8000, 'waiting room');
    const page = await mgr.pageFor(m.key);
    assert.ok(page.url().startsWith('https://us02web.zoom.us/wc/join/81234567890?pwd='), `opened the web client: ${page.url()}`);
    const log: string[] = await page.evaluate('__fx.log');
    assert.deepStrictEqual(log.filter((x) => ['dismissed', 'mic_off', 'camera_off'].includes(x)).sort(), ['camera_off', 'dismissed', 'mic_off']);
    assert.ok(log.includes('join:Digby (notes for Ana)'));
    await page.evaluate('__fx.admit()');
    await m.c.waitFor((e) => e.some((x) => x.type === 'notice' && x.code === 'captions_on'), 8000, 'captions on (menu)');
    await m.c.waitFor((e) => e.some((x) => x.type === 'notice' && x.code === 'announced'), 8000, 'announced');
    await page.evaluate("__fx.caption('Dee Park', 'the launch moved to March')");
    await m.c.waitFor((e) => e.some((x) => x.type === 'caption'), 4000, 'caption');
    const cap = m.c.events.find((x) => x.type === 'caption') as any;
    assert.deepStrictEqual([cap.speaker, cap.text], ['Dee Park', 'the launch moved to March']);
    assert.deepStrictEqual(await m.session.postChat('Noted: launch in March.'), { ok: true });
    assert.ok((await page.evaluate<string[]>('__fx.sent')).includes('Noted: launch in March.'));
    meetings.leave(m.key);
    await m.c.waitFor((e) => !!ended(e), 4000, 'left');
    assert.ok(m.c.events.some((x) => x.type === 'notice' && x.code === 'left_by_button' && x.detail === 'confirmed'), 'Leave, then Leave Meeting');
  });

  test('Teams on the web: launcher, pre-join, captions behind More, spoken "Digby leave"', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const m = (await startMeeting('teams', TEAMS_URL, 'teams.html', { launcher: true, admit: 'auto' }))!;
    await m.c.waitFor((e) => e.some((x) => x.type === 'notice' && x.code === 'captions_on'), 10_000, 'captions on (More menu)');
    const page = await mgr.pageFor(m.key);
    const log: string[] = await page.evaluate('__fx.log');
    assert.ok(log[0] === 'continue_in_browser', `launcher first: ${log}`);
    assert.ok(log.includes('mic_off') && log.includes('camera_off') && log.includes('join:Digby (notes for Ana)'));
    assert.ok(log.includes('more') && log.includes('more_item'), `captions via the menu: ${log}`);
    await m.c.waitFor((e) => e.some((x) => x.type === 'notice' && x.code === 'announced'), 8000, 'announced');
    await page.evaluate("__fx.chat('Eve Ross', 'hello all')");
    await m.c.waitFor((e) => e.some((x) => x.type === 'chat' && x.sender === 'Eve Ross'), 4000, 'chat');
    await page.evaluate("__fx.caption('Eve Ross', 'okay I think we are done here. Digby, leave.')");
    await m.c.waitFor((e) => !!ended(e), 4000, 'spoken leave');
    assert.deepStrictEqual([ended(m.c.events)!.reason, ended(m.c.events)!.detail], ['leave_command', 'spoken']);
  });

  test('audio fallback (gated): no captions → remote audio is captured in segments', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const m = (await startMeeting('meet', MEET_URL, 'meet.html', { admit: 'auto', noCaptions: true }, { audioFallback: true, audioSegmentMs: 3000 }))!;
    await m.c.waitFor((e) => e.some((x) => x.type === 'state' && x.state === 'joined'), 8000, 'joined');
    await fx(m.key, '__fx.startLoopback()');
    await m.c.waitFor((e) => e.some((x) => x.type === 'notice' && (x.code === 'audio_capture_started' || x.code === 'audio_unavailable')), 8000, 'audio decision');
    const decision = m.c.events.find((x) => x.type === 'notice' && x.code.startsWith('audio_')) as any;
    assert.ok(m.c.events.some((x) => x.type === 'notice' && x.code === 'captions_unavailable'));
    if (decision.code === 'audio_unavailable') return t.skip(`no remote audio track was captured here: ${decision.detail}`);
    await m.c.waitFor((e) => e.some((x) => x.type === 'audio'), 12_000, 'an audio segment');
    const seg = m.c.events.find((x) => x.type === 'audio') as any;
    assert.strictEqual(seg.mime, 'audio/webm');
    const bytes = Buffer.from(seg.dataBase64, 'base64');
    assert.ok(bytes.length > 400, `segment has audio (${bytes.length} bytes)`);
    assert.strictEqual(bytes.subarray(0, 4).toString('hex'), '1a45dfa3', 'a standalone WebM file (EBML header)');
    meetings.leave(m.key);
    await m.c.waitFor((e) => !!ended(e), 6000, 'left');
  });

  test('audio fallback stays OFF unless asked: no capture script, no audio events', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const m = (await startMeeting('meet', MEET_URL, 'meet.html', { admit: 'auto', noCaptions: true }))!;
    await m.c.waitFor((e) => e.some((x) => x.type === 'notice' && x.code === 'captions_unavailable'), 8000, 'captions unavailable');
    assert.strictEqual(await fx(m.key, 'typeof window.__digbyAudio'), 'undefined');
    assert.ok(!m.c.events.some((x) => x.type === 'audio' || (x.type === 'notice' && x.code.startsWith('audio_'))));
    meetings.leave(m.key);
    await m.c.waitFor((e) => !!ended(e), 4000, 'left');
  });

  test('HTTP API: HMAC auth, start / events / chat / leave, the /v1/action fence, validation', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const server = createServer(mgr, { routes: [meetingRoutes(mgr, meetings)] });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port as number;
    const token = (key: string) => crypto.createHmac('sha256', SECRET).update(`ctx:${key}`).digest('hex');
    const call = (p: string, body: Record<string, unknown>, tok?: string) => new Promise<{ status: number; json: any }>((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', ...(tok !== undefined ? { authorization: `Bearer ${tok}` } : {}) } }, (res) => {
        let buf = '';
        res.on('data', (c) => { buf += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: buf ? JSON.parse(buf) : null }));
      });
      req.on('error', reject);
      req.end(data);
    });
    try {
      n += 1;
      const key = `meeting:http-${n}`;
      await routeFixtures(key, 'meet.html', { admit: 'auto' });
      assert.strictEqual((await call('/v1/meeting/start', { sessionId: key, platform: 'meet', url: MEET_URL })).status, 401, 'no token');
      assert.strictEqual((await call('/v1/meeting/start', { sessionId: key, platform: 'meet', url: MEET_URL }, token('meeting:other'))).status, 401, 'another key');
      assert.strictEqual((await call('/v1/meeting/start', { sessionId: key, platform: 'zoom', url: MEET_URL }, token(key))).status, 400, 'url/platform mismatch');
      assert.strictEqual((await call('/v1/meeting/start', { sessionId: 'plain-key', platform: 'meet', url: MEET_URL }, token('plain-key'))).status, 400, 'not a meeting key');
      const started = await call('/v1/meeting/start', { sessionId: key, platform: 'meet', url: MEET_URL, botName: 'Digby (notes for Ana)', announce: null }, token(key));
      assert.strictEqual(started.status, 200, JSON.stringify(started.json));
      const again = await call('/v1/meeting/start', { sessionId: key, platform: 'meet', url: MEET_URL }, token(key));
      assert.strictEqual(again.json.existing, true, 'idempotent start');
      assert.strictEqual((await call('/v1/action', { sessionId: key, action: { name: 'navigate', url: 'https://example.test/' } }, token(key))).status, 409, 'generic actions refused on a meeting key');
      let cursor = 0;
      let joined = false;
      for (let i = 0; i < 100 && !joined; i += 1) {
        const ev = await call('/v1/meeting/events', { sessionId: key, after: cursor }, token(key));
        assert.strictEqual(ev.status, 200);
        cursor = ev.json.nextSeq;
        joined = ev.json.state === 'joined';
        if (!joined) await sleep(100);
      }
      assert.ok(joined, 'joined over HTTP');
      const chat = await call('/v1/meeting/chat', { sessionId: key, text: 'hello from the API' }, token(key));
      assert.deepStrictEqual([chat.status, chat.json.ok], [200, true]);
      assert.strictEqual((await call('/v1/meeting/leave', { sessionId: key, message: 'Summary: nothing much.' }, token(key))).status, 200);
      let done = false;
      for (let i = 0; i < 60 && !done; i += 1) {
        const ev = await call('/v1/meeting/events', { sessionId: key, after: cursor }, token(key));
        cursor = ev.json.nextSeq;
        done = ev.json.ended;
        if (done) assert.strictEqual(ev.json.endReason, 'requested');
        else await sleep(100);
      }
      assert.ok(done, 'ended over HTTP');
      assert.strictEqual((await call('/v1/meeting/chat', { sessionId: key, text: 'too late' }, token(key))).status, 409);
      assert.strictEqual((await call('/v1/meeting/events', { sessionId: 'meeting:nope', after: 0 }, token('meeting:nope'))).status, 404);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test('capacity: no more than maxMeetings at once', async (t) => {
    if (launchError) return t.skip(`chromium did not launch: ${launchError}`);
    const small = new MeetingManager(mgr, { maxMeetings: 1, retainEndedMs: 1000, timings: TIMINGS });
    n += 1;
    const a = `meeting:cap-${n}`;
    await routeFixtures(a, 'meet.html', { admit: 'manual' });
    assert.ok(small.start({ sessionId: a, platform: 'meet', url: MEET_URL, botName: 'Digby (notes)' }).ok);
    const r = small.start({ sessionId: `meeting:cap-${n}-b`, platform: 'meet', url: MEET_URL, botName: 'Digby (notes)' });
    assert.deepStrictEqual([r.ok, (r as any).status], [false, 503]);
    await small.closeAll();
  });
});
