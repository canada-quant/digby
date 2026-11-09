/**
 * YouTube retrieval routing — ticket 987774fa (2026-11-09).
 *
 * THE INCIDENT this suite replays: the owner pasted
 * https://www.youtube.com/live/z5JRXQ8D5ng and asked what deck the winner was
 * playing. Caption retrieval produced nothing, `scrape_as_markdown` returned an
 * unreadable / header-overflow body (YouTube serves a JS-only shell to
 * server-side fetches), exact-ID search found nothing — and the answer told the
 * owner the video had no transcript and asked him for the event name. The
 * transcript existed; the ROUTE had failed.
 *
 * The suite pins the three things the ticket asks for that live in this leaf:
 *   1. a YouTube VIDEO url is recognised as its own retrieval class (and a
 *      non-video YouTube page is NOT — a false positive would break ordinary
 *      scrapes of channels and result pages);
 *   2. the turn-scoped ladder tells the model to start with youtube_pipe and
 *      escalate to browser_task / computer_task on its own, and
 *   3. the route-vs-video distinction is stated in the exact strings every
 *      reporting surface renders.
 *
 * PURE: the leaf has no imports, so this suite needs no service mocks.
 */

import {
  YOUTUBE_ESCALATION_DISABLED_ENV,
  YOUTUBE_ESCALATION_LADDER,
  YOUTUBE_ROUTE_FAILED_LABEL,
  YOUTUBE_ROUTE_FAILURE_CLAUSE,
  isYoutubeVideoUrl,
  messageHasYoutubeVideo,
  youtubeEscalationEnabled,
  youtubeRetrievalNote,
  youtubeScrapeInterceptMessage,
  youtubeVideoId,
  youtubeVideoIdsInText,
} from './youtube-retrieval';

/** The ticket's own failing URL. */
const INCIDENT_URL = 'https://www.youtube.com/live/z5JRXQ8D5ng';
const ID = 'dQw4w9WgXcQ';

describe('matcher — a YouTube VIDEO url is its own class', () => {
  test.each([
    ['watch', `https://www.youtube.com/watch?v=${ID}`],
    ['watch with params', `https://www.youtube.com/watch?v=${ID}&t=42s&list=PLx`],
    ['mobile watch', `https://m.youtube.com/watch?v=${ID}`],
    ['music subdomain', `https://music.youtube.com/watch?v=${ID}`],
    ['youtu.be', `https://youtu.be/${ID}?si=abc`],
    ['shorts', `https://www.youtube.com/shorts/${ID}`],
    ['embed', `https://www.youtube.com/embed/${ID}`],
    ['live (the incident shape)', INCIDENT_URL],
    ['nocookie', `https://www.youtube-nocookie.com/embed/${ID}`],
    ['http scheme', `http://www.youtube.com/watch?v=${ID}`],
  ])('%s → video id', (_d, url) => {
    expect(youtubeVideoId(url)).toBe(url === INCIDENT_URL ? 'z5JRXQ8D5ng' : ID);
    expect(isYoutubeVideoUrl(url)).toBe(true);
  });

  // A false positive here would refuse a legitimate page scrape, so the
  // non-video shapes are pinned as hard as the video ones.
  test.each([
    ['channel page', 'https://www.youtube.com/@somebody'],
    ['results page', 'https://www.youtube.com/results?search_query=lofi'],
    ['home', 'https://www.youtube.com/'],
    ['watch with no v', 'https://www.youtube.com/watch'],
    ['watch with a short v', 'https://www.youtube.com/watch?v=abc'],
    ['plain non-YouTube page', 'https://example.com/watch?v=dQw4w9WgXcQ'],
    ['lookalike host', 'https://notyoutube.com/watch?v=dQw4w9WgXcQ'],
    ['not a url', 'this is not a url'],
    ['empty', ''],
    ['javascript scheme', 'javascript:alert(1)//youtube.com/watch?v=dQw4w9WgXcQ'],
  ])('%s is NOT a video url', (_d, url) => {
    expect(youtubeVideoId(url)).toBeNull();
    expect(isYoutubeVideoUrl(url)).toBe(false);
  });

  it('agrees with the pipe\'s own extractVideoId on every accepted shape (the leaf\'s copy cannot drift)', () => {
    // The leaf duplicates the matcher rather than importing youtube-pipe (which
    // drags axios/child_process into every consumer). The drift check therefore
    // lives HERE as a source-level pin: both files must carry the same accepted
    // path shapes and the same 11-char id rule.
    const fs = require('fs');
    const path = require('path');
    const pipeSrc = fs.readFileSync(path.join(__dirname, 'youtube-pipe.ts'), 'utf8');
    const leafSrc = fs.readFileSync(path.join(__dirname, 'youtube-retrieval.ts'), 'utf8');
    for (const src of [pipeSrc, leafSrc]) {
      expect(src).toContain('(shorts|embed|live|v)');
      expect(src).toContain('/^[\\w-]{11}$/');
      expect(src).toContain("u.searchParams.get('v')");
    }
  });
});

describe('ids found inside free text', () => {
  it('finds a link a user pasted mid-sentence, and strips sentence punctuation', () => {
    expect(youtubeVideoIdsInText(`what deck is the winner playing? ${INCIDENT_URL}.`)).toEqual(['z5JRXQ8D5ng']);
    expect(youtubeVideoIdsInText(`(${INCIDENT_URL}), thoughts?`)).toEqual(['z5JRXQ8D5ng']);
    expect(youtubeVideoIdsInText(`look at ${INCIDENT_URL}!`)).toEqual(['z5JRXQ8D5ng']);
  });

  it('dedupes and collects several videos', () => {
    expect(youtubeVideoIdsInText(`${INCIDENT_URL} and https://youtu.be/${ID} and again ${INCIDENT_URL}`))
      .toEqual(['z5JRXQ8D5ng', ID]);
  });

  it('is quiet on messages with no YouTube video link', () => {
    for (const msg of ['', 'no links here', 'https://example.com/x', 'https://www.youtube.com/@somebody']) {
      expect(youtubeVideoIdsInText(msg)).toEqual([]);
      expect(messageHasYoutubeVideo(msg)).toBe(false);
    }
    expect(messageHasYoutubeVideo(INCIDENT_URL)).toBe(true);
  });
});

describe('the turn-scoped retrieval note', () => {
  it('is EMPTY on a turn without a YouTube link — the doctrine stays byte-identical', () => {
    for (const msg of ['summarise this article https://example.com/a', '', 'what deck won?']) {
      expect(youtubeRetrievalNote(msg)).toBe('');
    }
  });

  it('fires on the ticket\'s own URL and names the video it will resolve', () => {
    const note = youtubeRetrievalNote(`what deck is the winner playing? ${INCIDENT_URL}`);
    expect(note).not.toBe('');
    expect(note).toContain('https://www.youtube.com/watch?v=z5JRXQ8D5ng');
    expect(note).toContain('YouTube is a RETRIEVAL CLASS');
  });

  it('tells the model to START with youtube_pipe and never to open with a page scrape', () => {
    const note = youtubeRetrievalNote(INCIDENT_URL);
    expect(note).toContain('`youtube_pipe` with the URL(s) FIRST');
    expect(note).toContain('Never open with `scrape_as_markdown`');
  });

  it('escalates AUTOMATICALLY — browser_task first, computer_task when the session must be clicked in', () => {
    const note = youtubeRetrievalNote(INCIDENT_URL);
    expect(note).toContain('escalate ON YOUR OWN');
    expect(note).toContain('`browser_task` on the URL');
    expect(note).toContain('`computer_task` when the job needs the user\'s own signed-in browser or the transcript panel has to be clicked open');
    // The owner must not have to prescribe the fallback (the ticket's headline).
    expect(note).toContain('The user does not have to ask for this fallback, and you do not ask permission first');
  });

  it('says what to do inside the session: transcript panel, then audio, then public corroboration', () => {
    const note = youtubeRetrievalNote(INCIDENT_URL);
    expect(note).toContain('open the transcript panel');
    expect(note).toContain('transcribe the audio instead of stopping');
    expect(note).toContain('Corroborate the subject');
    expect(note).toContain('never guess it');
  });

  it('states the route-vs-video distinction in words, as ask 4 requires', () => {
    const note = youtubeRetrievalNote(INCIDENT_URL);
    expect(note).toContain('A failed route is NOT "this video has no transcript"');
    expect(note).toContain('only a route that ran and reported absence can support the second');
  });

  it('tells the model NOT to ask for the event name until the ladder is exhausted (the incident\'s final wrong turn)', () => {
    const note = youtubeRetrievalNote(INCIDENT_URL);
    expect(note).toContain('Do not ask the user for the event/player/topic name until the ladder above has been exhausted');
    expect(note).toContain('name the routes that failed and the device blocker');
  });

  it('honours the device rules the real results carry (busy holder, unavailable blocker, camera-only)', () => {
    const note = youtubeRetrievalNote(INCIDENT_URL);
    expect(note).toContain('A BUSY result names the holder chat (never re-dispatch that device)');
    expect(note).toContain('an UNAVAILABLE result names the blocker');
  });

  test.each([
    ['first parameter', `${YOUTUBE_ESCALATION_DISABLED_ENV}=1`],
  ])('%s: the kill switch empties the note', (_d) => {
    expect(youtubeRetrievalNote(INCIDENT_URL, { [YOUTUBE_ESCALATION_DISABLED_ENV]: '1' })).toBe('');
    expect(youtubeEscalationEnabled({ [YOUTUBE_ESCALATION_DISABLED_ENV]: '1' })).toBe(false);
    expect(youtubeEscalationEnabled({})).toBe(true);
    expect(youtubeEscalationEnabled({ [YOUTUBE_ESCALATION_DISABLED_ENV]: '0' })).toBe(true);
  });

  // Review F2: browser_task / computer_task hard-refuse for a non-signed-in user
  // and point at the page scrape this note forbids — so a guest must never be
  // ordered onto the device ladder.
  it('a GUEST turn gets the pipe-only variant and names the real blocker', () => {
    const guest = youtubeRetrievalNote(INCIDENT_URL, {}, { hasUser: false });
    expect(guest).toContain('youtube_pipe');
    expect(guest).toContain('needs a signed-in account');
    expect(guest).not.toContain('escalate ON YOUR OWN');
    expect(guest).not.toContain('`browser_task` on the URL');
    // The honesty rule survives in every variant.
    expect(guest).toContain('A failed route is NOT "this video has no transcript"');
  });

  // Review F5: the Quick lane brief says "skip browser_task" and its enforced
  // budget refuses a second web read, so the full ladder would be a refusal.
  it('a QUICK-lane turn gets the one-search-sized variant, not the device ladder', () => {
    const quick = youtubeRetrievalNote(INCIDENT_URL, {}, { quickLane: true });
    expect(quick).toContain('youtube_pipe');
    expect(quick).toContain('QUICK lane');
    expect(quick).not.toContain('escalate ON YOUR OWN');
    expect(quick).toContain('A failed route is NOT "this video has no transcript"');
  });

  it('the default (signed-in, full lane) variant still carries the whole ladder', () => {
    const full = youtubeRetrievalNote(INCIDENT_URL, {}, { hasUser: true, quickLane: false });
    expect(full).toContain('escalate ON YOUR OWN');
    expect(full).toContain('`browser_task` on the URL');
  });

  it('names only tools this build ships, and no video vendor (prompt hygiene)', () => {
    const note = youtubeRetrievalNote(INCIDENT_URL);
    expect(note).toContain('youtube_pipe');
    expect(note).toContain('browser_task');
    expect(note).toContain('computer_task');
    expect(note).toContain('public search');
    expect(note).not.toMatch(/Kling|Veo|Hailuo|Runway|Pika|Sora/);
  });
});

describe('the honest route-failed label (replaces "— no transcript")', () => {
  it('does not assert anything about the video', () => {
    // The pre-fix label was the bug: it stated absence about the VIDEO on
    // evidence that only ever spoke about the ROUTE.
    expect(YOUTUBE_ROUTE_FAILED_LABEL).not.toContain('— no transcript');
    expect(YOUTUBE_ROUTE_FAILED_LABEL).toContain('transcript NOT retrieved');
    expect(YOUTUBE_ROUTE_FAILED_LABEL).toContain('this says nothing about whether the video has captions');
  });

  it('names the escalation so the label itself carries the next step', () => {
    expect(YOUTUBE_ROUTE_FAILED_LABEL).toContain('browser_task');
  });

  it('the clause says route, not video, and forbids the collapse', () => {
    expect(YOUTUBE_ROUTE_FAILURE_CLAUSE).toContain('ROUTE failure');
    expect(YOUTUBE_ROUTE_FAILURE_CLAUSE).toContain('never say or imply "this video has no transcript"');
  });

  it('the ladder walks every route the ticket names, in order', () => {
    expect(YOUTUBE_ESCALATION_LADDER).toContain('Escalate AUTOMATICALLY');
    expect(YOUTUBE_ESCALATION_LADDER).toContain('1. browser_task');
    expect(YOUTUBE_ESCALATION_LADDER).toContain('2. If the transcript panel is absent');
    expect(YOUTUBE_ESCALATION_LADDER).toContain('3. If no transcript control exists at all, transcribe the audio');
    expect(YOUTUBE_ESCALATION_LADDER).toContain('4. In parallel, corroborate');
    expect(YOUTUBE_ESCALATION_LADDER).toContain('report exactly which routes failed and any device blocker');
  });
});

describe('the scrape intercept (ask 1 + 4, enforced in code not advice)', () => {
  it('normalizes the /live/ shape to the watch url the pipe takes', () => {
    const msg = youtubeScrapeInterceptMessage(INCIDENT_URL);
    expect(msg).toContain('https://www.youtube.com/watch?v=z5JRXQ8D5ng');
    expect(msg).toContain('scrape_as_markdown does not read a YouTube video page');
  });

  it('says the unreadable body proves NOTHING about the transcript', () => {
    const msg = youtubeScrapeInterceptMessage(INCIDENT_URL);
    expect(msg).toContain('says NOTHING about whether the video has a transcript');
  });

  it('hands back the ladder, not a dead end', () => {
    const msg = youtubeScrapeInterceptMessage(INCIDENT_URL);
    expect(msg).toContain('youtube_pipe { urls: ["https://www.youtube.com/watch?v=z5JRXQ8D5ng"] }');
    expect(msg).toContain('browser_task { url: "https://www.youtube.com/watch?v=z5JRXQ8D5ng"');
    expect(msg).toContain('computer_task on the paired device');
    expect(msg).toContain('never that the video has no transcript');
  });
});