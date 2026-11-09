/**
 * YouTube RETRIEVAL ROUTING (ticket 987774fa, 2026-11-09) — the framework rule
 * that a YouTube link is resolved by a dedicated ladder, never by one markdown
 * scrape, and never by converting a failed ROUTE into a claim about the VIDEO.
 *
 * THE INCIDENT (chat 5c3f302e, 2026-11-09): the owner pasted a YouTube live URL
 * (`/live/<id>`) and asked what deck the winner was playing. Caption retrieval
 * produced nothing, `scrape_as_markdown` came back with header-overflow /
 * unreadable-page text (YouTube serves JS-only pages to datacenter egress),
 * exact-ID search found nothing — and the answer told the owner the video had
 * no transcript and asked him for the event name. The transcript existed. The
 * owner's ruling: YouTube is a retrieval class that must reach the owner's
 * real paired-device browser ON ITS OWN; it is not something he should have to
 * ask for per video.
 *
 * WHY THIS IS A MODULE AND NOT ONLY A PROMPT ROW — two structural reasons:
 *
 *   1. BUDGET. The chat playbook (`capability-doctrine.ts`) is measured at
 *      13,662 / 13,750 chars at worst case: ~88 chars of headroom. A routing
 *      paragraph worth reading cannot fit there, and shortening the existing
 *      rows to pay for it would trade a working rule for a new one. So the
 *      rule rides a TURN-SCOPED note (composed only when the turn actually
 *      carries a YouTube link — zero cost on every other turn), exactly the
 *      shape `video-capability-note.ts` established.
 *   2. DETERMINISM. Advice a model may drift from is not a routing rule. The
 *      two failures the ticket names are ALSO closed in code, where the model
 *      cannot narrate past them: `scrape_as_markdown` refuses a YouTube video
 *      URL with the ladder spelled out (tool-executor's scrape case), and
 *      `youtube_pipe`'s failure surface carries the escalation instruction and
 *      stops labelling an unretrieved transcript as "no transcript"
 *      (youtube-pipe.ts + both tool-result consumers).
 *
 * WHAT "HONEST" MEANS HERE (ask 4 of the ticket): the two propositions below
 * are DIFFERENT and must never be collapsed —
 *
 *      "this video has no transcript"      a claim about the VIDEO
 *      "this retrieval route failed"       a claim about the ROUTE
 *
 * Only a route that RAN and reported absence (the caption endpoint answering
 * "no tracks", a dataset record with no transcript field) is evidence about
 * the video; a 4xx, a timeout, a header-overflow body, a bot page or a JS-only
 * shell is evidence about the route and nothing else. The label and the
 * escalation text below say so in the words the calling model reads.
 *
 * PURE LEAF — no imports at all (same contract as machine-wake.ts /
 * video-capability-note.ts): safe to static-import from chat-agent.service.ts,
 * tool-executor.ts and coding/tools.ts without cycles, and unit-testable
 * without the service import graph. The YouTube URL matcher is deliberately
 * duplicated from youtube-pipe's `extractVideoId` rather than imported (that
 * module drags axios/child_process); a test cross-checks the two over the same
 * corpus so the copy cannot silently drift.
 */

/** Kill switch (release): =1 restores the pre-fix behaviour at ALL THREE sites
 *  it governs — the turn-scoped note (`youtubeRetrievalNote`), the
 *  `scrape_as_markdown` / `scrape_batch` YouTube intercept, and the per-video
 *  route-failed label (both tool-result consumers). Each site calls
 *  `youtubeEscalationEnabled()` itself, so the switch is honest wherever it is
 *  reachable (review F1 corrected an earlier draft whose docblock claimed this
 *  while only the note honoured it). The ladder text appended to youtube_pipe's
 *  failure summary is NOT gated: it only describes routes the pipe already
 *  tried, so it is true with or without the switch. */
export const YOUTUBE_ESCALATION_DISABLED_ENV = 'YOUTUBE_ESCALATION_DISABLED';

export function youtubeEscalationEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[YOUTUBE_ESCALATION_DISABLED_ENV] !== '1';
}

/** The pre-fix per-video label — what the consumers render when the switch is
 *  on. Exported so the consumers can fall back to it without retyping the
 *  string in two files. */
export const YOUTUBE_LEGACY_NO_TRANSCRIPT_LABEL = '— no transcript';

/** The label a consumer renders for a video whose transcript was not obtained.
 *  ONE function so both tool-result surfaces (chat + coding) agree, and so the
 *  switch is honoured at the render site rather than only in the note. */
export function youtubeVideoFailedLabel(env: Record<string, string | undefined> = process.env): string {
  return youtubeEscalationEnabled(env) ? YOUTUBE_ROUTE_FAILED_LABEL : YOUTUBE_LEGACY_NO_TRANSCRIPT_LABEL;
}

const YOUTUBE_HOSTS = ['youtube.com', 'youtube-nocookie.com'];

/** True when this URL is even a candidate — the pipe's own protocol guard,
 *  kept identical so the two matchers cannot disagree (review F7). */
function parseUrl(raw: string): URL | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  // extractVideoId refuses anything but http(s); mirroring it here keeps a
  // `ftp://` / `file://` URL on the ordinary pre-flight path (which says "not a
  // valid URI") instead of answering it with the video ladder.
  if (!/^https?:$/.test(u.protocol)) return null;
  return u;
}

/** The 11-char id of a YouTube VIDEO page, or null.
 *
 *  Accepted shapes mirror `extractVideoId` (watch?v=, youtu.be/, /shorts/,
 *  /embed/, /live/, /v/). `/watch` with no valid `v` is NOT a video page; a
 *  channel page (`/@handle`, `/results`) is not one either — those are
 *  ordinary pages and a markdown scrape of them is fine. */
export function youtubeVideoId(url: string): string | null {
  const u = parseUrl(url);
  if (!u) return null;
  const host = u.hostname.toLowerCase().replace(/^(www\.|m\.)/, '');
  let id: string | null = null;
  if (host === 'youtu.be') {
    id = u.pathname.split('/').filter(Boolean)[0] || null;
  } else if (YOUTUBE_HOSTS.some(h => host === h || host.endsWith(`.${h}`))) {
    if (u.pathname === '/watch') {
      id = u.searchParams.get('v');
    } else {
      const m = u.pathname.match(/^\/(shorts|embed|live|v)\/([^/?&#]+)/);
      if (m) id = m[2];
    }
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

/** True for a URL that addresses ONE YouTube video (the class that needs the
 *  ladder). A plain YouTube page (channel, search, home) is deliberately false
 *  — it scrapes fine and blocking it would be a false positive. */
export function isYoutubeVideoUrl(url: string): boolean {
  return youtubeVideoId(url) !== null;
}

/** Every distinct YouTube video id mentioned anywhere in a message (links are
 *  matched inside free text, since a user pastes them mid-sentence). */
export function youtubeVideoIdsInText(text: string): string[] {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const seen = new Set<string>();
  // A YouTube URL tolerates no whitespace; the class below is the URL-shaped
  // run around each host, trimmed of trailing punctuation a sentence adds.
  const re = /https?:\/\/[^\s<>"')]+/gi;
  for (const m of raw.matchAll(re)) {
    const candidate = m[0].replace(/[.,;:!?]+$/, '');
    const id = youtubeVideoId(candidate);
    if (id) seen.add(id);
  }
  return [...seen];
}

/** True when a turn's message carries at least one YouTube video link. */
export function messageHasYoutubeVideo(text: string): boolean {
  return youtubeVideoIdsInText(text).length > 0;
}

/**
 * The per-video LABEL for a video whose transcript was not obtained.
 *
 * This replaces the pre-fix `— no transcript`, which asserted absence about
 * the VIDEO on evidence that only ever spoke about the ROUTE. It is the one
 * string both tool-result surfaces render, so the distinction cannot be lost
 * on one of them.
 */
export const YOUTUBE_ROUTE_FAILED_LABEL =
  '— transcript NOT retrieved: every automated route failed (this says nothing about whether the video has captions — open it with browser_task)';

/**
 * The distinction, stated once for every surface that reports a failed route
 * (the ticket's ask 4). Kept as its own constant because the pipe's failure
 * summary and the turn note both need exactly this sentence, and a wording
 * drift between them is the defect class this file exists to close.
 */
export const YOUTUBE_ROUTE_FAILURE_CLAUSE =
  'That is a ROUTE failure, NOT evidence that the video has no captions or transcript — never say or imply "this video has no transcript", and do not ask the user for the event, players or topic yet.';

/**
 * The ladder appended AFTER a youtube_pipe failure summary (and reused by the
 * turn note). Written as an instruction to the calling model because that is
 * the seam where the incident's wrong turn happened: the pipe had reported a
 * route failure and the answer restated it as a fact about the video. Every
 * step maps to one acceptance ask of the ticket (escalate automatically; read
 * the transcript panel; transcribe when there is no panel; corroborate with
 * public sources; name the failed routes and device blocker; do not ask the
 * user for facts the ladder can still find).
 *
 * Names only tools this build ships, and no vendor/product names (prompt
 * hygiene: no model or vendor guesses in a generic prompt block).
 */
export const YOUTUBE_ESCALATION_LADDER = [
  'Escalate AUTOMATICALLY, without waiting to be told:',
  '1. browser_task with this exact URL (signed-in runs; destination chosen automatically — CLOUD, or LOCAL on the user\'s paired computer when it is online). Ask it to open the video page, open the transcript panel ("Show transcript") if the player offers one, and read the transcript text.',
  '2. If the transcript panel is absent or the task needs the user\'s own signed-in browser session, use computer_task on the paired device instead: play/open the video, open the transcript panel, and read it. Honour the device rules in its result — a BUSY banner names the holder (never re-dispatch that device), an UNAVAILABLE result names the device blocker, and an OBSERVE-ONLY / camera-only session may look but not click.',
  '3. If no transcript control exists at all, transcribe the audio (youtube_pipe with stt enabled, or read the transcript the browser session exposes) rather than stopping.',
  '4. In parallel, corroborate the video\'s subject from public sources (search_engine / web_pipe on the event, tournament, bracket or decklist the video is about) — never guess an event, winner or deck.',
  'Reading the device results honestly (each of these is a ROUTE outcome, never a fact about the video):',
  '- a result that connects but comes back EMPTY or INCOMPLETE (no page content, no transcript text, a plan with no findings) is RETRIEVAL INCOMPLETE — not success, and never "no transcript". Try the next route.',
  '- an OBSERVE-ONLY / camera-only result means the owner was active, so no input or navigation was permitted: report that exact blocker ("owner active; the device was camera-only") and you may try ANOTHER suitable paired device.',
  '- a result that tells you DO NOT retry (a gateway timeout such as HTTP 524, a device at a hard limit) must not be retried on that same device — move to a different route or device instead. Never re-dispatch the device a result refused.',
  'Only when every route above has actually been attempted and failed: report exactly which routes failed and any device blocker named in a result, then ask the user for the one detail only they can supply. A failed attempt is never reported as the video lacking content.',
].join('\n');

/**
 * The turn-scoped brief. Composed ONLY when the turn's message carries a
 * YouTube video link (see messageHasYoutubeVideo): on every other turn it
 * returns '' and the prompt stays byte-identical.
 *
 * THREE VARIANTS, because the same ladder is not honest everywhere (adversarial
 * review F2/F5, 2026-11-09):
 *   - signed-in, full lane (default): the whole ladder.
 *   - `hasUser: false` (a GUEST turn): browser_task and computer_task hard-refuse
 *     for a signed-in user only ("The browser agent is only available for
 *     signed-in users. Use search_engine or scrape_as_markdown instead"), so
 *     ordering a guest onto them — while the same note forbids the page scrape
 *     that refusal recommends — is a guaranteed contradiction. Guests get the
 *     pipe + public corroboration, and the real blocker named.
 *   - `quickLane: true`: the Quick lane's own brief says "Skip web_pipe,
 *     delegate, browser_task" and its harness budget refuses a second web call,
 *     so the full escalation would be ordered straight into a refusal. The Quick
 *     lane gets a ONE-search-sized version that still keeps the honesty rule.
 */
export function youtubeRetrievalNote(
  message: string,
  env: Record<string, string | undefined> = process.env,
  opts: { hasUser?: boolean; quickLane?: boolean } = {},
): string {
  if (!youtubeEscalationEnabled(env)) return '';
  const ids = youtubeVideoIdsInText(message);
  if (!ids.length) return '';
  const hasUser = opts.hasUser !== false;
  const target = ids.length === 1 ? `https://www.youtube.com/watch?v=${ids[0]}` : `${ids.length} YouTube videos`;

  // Guests and the Quick lane never get the device ladder — one for a hard
  // capability refusal, the other for a harness budget refusal.
  if (!hasUser || opts.quickLane) {
    const why = !hasUser
      ? 'Browser and computer escalation needs a signed-in account (both tools refuse for a guest — do not send a guest to the page scrape instead either, it cannot read a YouTube video page).'
      : 'This is the QUICK lane: the one-search budget applies, so do not chain a browser session here.';
    return [
      '## This turn carries a YouTube link (read this before your first tool call)',
      `The user gave ${target}. YouTube is a RETRIEVAL CLASS; a plain page scrape returns a JS-only shell that proves nothing.`,
      '1. `youtube_pipe` with the URL FIRST — it is the only route available here (captions, then audio transcription, then the proxied dataset).',
      `2. ${why}`,
      '3. A failed route is NOT "this video has no transcript": say which route failed (or that the fuller device ladder needs an account / a deeper look) rather than asserting the video has no transcript. Answer from whatever public search returns about the event, and offer the deeper look.',
    ].join('\n');
  }

  return [
    '## This turn carries a YouTube link — read this before your first tool call',
    `The user gave ${target}. YouTube is a RETRIEVAL CLASS with its own ladder; do not treat it as one more page to scrape.`,
    '1. `youtube_pipe` with the URL(s) FIRST (the cheap, deterministic route: captions, then audio transcription, then the proxied dataset). Never open with `scrape_as_markdown` — YouTube serves a JS-only shell to server-side fetches, which is exactly the unreadable/header-overflow body this rule exists to stop.',
    '2. The moment that route fails — no captions, a bot/anti-automation page, a malformed or empty scrape, or an ambiguous result — escalate ON YOUR OWN to a real device: `browser_task` on the URL (it picks the hosted or the paired-device browser), or `computer_task` when the job needs the user\'s own signed-in browser or the transcript panel has to be clicked open. The user does not have to ask for this fallback, and you do not ask permission first.',
    '3. In the browser session, open the transcript panel where the player offers one and read the transcript. If there is no transcript control at all, transcribe the audio instead of stopping. Corroborate the subject (event, winner, deck, product, claim) with public search — never guess it.',
    '4. A failed route is NOT "this video has no transcript". Those are different statements: one is about the route, the other is about the video, and only a route that ran and reported absence can support the second. Read every device result as a ROUTE outcome: a CONNECTED-but-empty or incomplete result is retrieval INCOMPLETE (try the next route, never "no transcript"); an OBSERVE-ONLY / camera-only result means the owner was active, so report that blocker and you may try another suitable paired device; and a result that says DO NOT retry is never re-dispatched to that same device. A BUSY result names the holder chat (never re-dispatch that device), an UNAVAILABLE result names the blocker.',
    '5. Do not ask the user for the event/player/topic name until the ladder above has been exhausted. If everything fails, name the routes that failed and the device blocker, then ask.',
  ].join('\n');
}

/**
 * The deterministic answer `scrape_as_markdown` gives when it is aimed at a
 * YouTube VIDEO url: the scrape is not attempted, and the ladder is spelled
 * out. Returned INSTEAD of a markdown body, so the failure mode of the
 * incident (a header-overflow page read as "the video has no transcript")
 * cannot be reached through this tool at all.
 */
export function youtubeScrapeInterceptMessage(url: string): string {
  const id = youtubeVideoId(url);
  const watch = id ? `https://www.youtube.com/watch?v=${id}` : url;
  return [
    `scrape_as_markdown does not read a YouTube video page — a server-side fetch of ${watch} returns a JS-only shell (or an unreadable/header-overflow body), which says NOTHING about whether the video has a transcript.`,
    'Use the video ladder instead:',
    `1. youtube_pipe { urls: ["${watch}"] } — captions, then audio transcription, then the proxied dataset.`,
    `2. If that returns no transcript, browser_task { url: "${watch}", task: "open the video page, open the transcript panel (Show transcript) if present, and read the transcript" }. In a session that must use the user's own signed-in browser or click the player, use computer_task on the paired device.`,
    '3. If every route fails, report which routes failed and any device blocker — never that the video has no transcript.',
  ].join('\n');
}