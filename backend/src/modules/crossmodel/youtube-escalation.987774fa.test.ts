/**
 * TICKET 987774fa REPLAY — YouTube retrieval must auto-escalate to a real-device
 * browser, and a failed ROUTE must never be restated as "this video has no
 * transcript".
 *
 * THE MISHAP (chat 5c3f302e, 2026-11-09): the owner pasted
 * https://www.youtube.com/live/z5JRXQ8D5ng with "what deck is the winner
 * playing?". The run scraped the page (a JS-only shell / header-overflow body),
 * caption retrieval produced nothing, exact-ID search found nothing — and the
 * answer told the owner the video had no transcript, then asked him for the
 * event name. The transcript existed.
 *
 * This suite replays the mishap at the two seams where the wrong conclusion was
 * actually produced, using the REAL producers (not retyped copies):
 *
 *   A. the youtube_pipe FAILURE SURFACE the model reads — the pipe's own
 *      summary must now carry the route-vs-video clause and the escalation
 *      ladder, while keeping the receipt-anchored head byte-identical
 *      (coding/run-receipts.ts matches it to mint ok:false);
 *   B. the scrape seam — `scrape_as_markdown` aimed at a YouTube video URL must
 *      be REFUSED before any network call and answered with the ladder, so the
 *      unreadable body that misled the run is never fetched at all;
 *   C. the per-video LABEL both tool-result surfaces render — a video whose
 *      transcript was not retrieved must never be labelled "no transcript";
 *   D. the DEVICE-OFFLINE case — when the escalation reaches a device that is
 *      offline, the result must name the blocker honestly rather than fall back
 *      to a claim about the video (this is a routing/text contract: the real
 *      availability strings come from computer-agent/availability.ts and are
 *      asserted here as the text the model is told to relay).
 */

// Repo idiom (tool-executor.88915954.test.ts / serp-provider-consumers.ca805a61.test.ts):
// mock the logger + config/database chain BEFORE requiring tool-executor —
// logger imports config/env, which zod-validates process.env and exits at module
// load; the surfaces under test never need real env.
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));

jest.mock('./mcp-search', () => ({
  callMcpTool: jest.fn(),
  webToolsDegraded: jest.fn(() => false),
}));
jest.mock('../digby/coding/coding-retrieval.service', () => ({ storeFindings: jest.fn().mockResolvedValue(0) }));
jest.mock('./model-endpoints/model-roles.service', () => ({ __esModule: true, resolveRoleModel: jest.fn(async () => '') }));
jest.mock('./model-endpoints/model-endpoints.service', () => ({ __esModule: true, resolveRegistryModel: jest.fn(async () => null) }));
jest.mock('../digby/platform/loop-metrics.service', () => ({ __esModule: true, noteSeatFallback: jest.fn() }));
jest.mock('./speech', () => ({ __esModule: true, transcribeAudio: jest.fn(), textToSpeech: jest.fn(), sttConfigured: jest.fn() }));
jest.mock('axios');

import { callMcpTool } from './mcp-search';
import { ToolCache } from './tool-executor';
import { runYoutubePipe } from '../digby/coding/youtube-pipe';
import {
  YOUTUBE_ESCALATION_DISABLED_ENV,
  YOUTUBE_ESCALATION_LADDER,
  YOUTUBE_ROUTE_FAILED_LABEL,
  YOUTUBE_ROUTE_FAILURE_CLAUSE,
  youtubeRetrievalNote,
  youtubeVideoFailedLabel,
} from '../digby/coding/youtube-retrieval';

const mockMcp = callMcpTool as jest.Mock;
const INCIDENT_URL = 'https://www.youtube.com/live/z5JRXQ8D5ng';
const INCIDENT_ID = 'z5JRXQ8D5ng';

beforeEach(() => {
  jest.clearAllMocks();
  mockMcp.mockReset();
  delete process.env.STT_BASE_URL;
  delete process.env.OPENAI_API_KEY;
  delete process.env.DASHSCOPE_API_KEY;
});

// ── A. the pipe's failure surface ────────────────────────────────────────────
describe('A. youtube_pipe failure surface — the route/video distinction and the ladder (987774fa)', () => {
  /** Every tier fails: no captions, no STT (env unset), dataset returns a record
   *  with no transcript. This is the incident's exact retrieval shape. */
  const allRoutesFail = () => {
    mockMcp.mockImplementation(async (tool: string) =>
      tool === 'web_data_youtube_videos' ? JSON.stringify([{ title: 'Event finals', views: 12 }]) : null);
  };

  it('carries the route-vs-video clause and the escalation ladder', async () => {
    allRoutesFail();
    const r = await runYoutubePipe(null, { urls: [INCIDENT_URL] });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain(YOUTUBE_ROUTE_FAILURE_CLAUSE);
    expect(r.summary).toContain('Escalate AUTOMATICALLY');
    expect(r.summary).toContain('browser_task');
    expect(r.summary).toContain('computer_task');
  }, 30_000);

  it('NEVER converts the failed route into a claim that the video has no transcript', async () => {
    allRoutesFail();
    const r = await runYoutubePipe(null, { urls: [INCIDENT_URL] });
    // The clause legitimately QUOTES the forbidden sentence inside its
    // prohibition ("never say or imply \"this video has no transcript\""), so a
    // bare negative match would always fire on the quote. Remove the quoted
    // prohibitions, then assert the REMAINDER — what the summary actually
    // asserts — carries no claim about the video.
    const asserted = r.summary
      .split('never say or imply "this video has no transcript"').join('')
      .split('NOT evidence that the video has no captions or transcript').join('')
      .split('A failed attempt is never reported as the video lacking content').join('');
    expect(asserted).not.toMatch(/\bthis video has no transcript\b/);
    expect(asserted).not.toMatch(/\bno transcript exists\b/);
    expect(asserted).not.toMatch(/\bfailed to (?:find|get) (?:a|the) transcript\b/);
    // …and it says the opposite explicitly.
    expect(r.summary).toContain('never say or imply "this video has no transcript"');
  }, 30_000);

  it('keeps the receipt-anchored head verbatim (run-receipts still mints ok:false)', async () => {
    allRoutesFail();
    const r = await runYoutubePipe(null, { urls: [INCIDENT_URL] });
    // run-receipts.ts WEB_PROBE_NOT_EXECUTED_RES anchors on this prefix.
    expect(r.summary.startsWith('youtube_pipe could not get a transcript for any of the 1 video(s)')).toBe(true);
  }, 30_000);

  it('does not ask the user for the event name — it says the ladder runs first', async () => {
    allRoutesFail();
    const r = await runYoutubePipe(null, { urls: [INCIDENT_URL] });
    expect(r.summary).toContain('do not ask the user for the event, players or topic yet');
    expect(r.summary).toContain('Only when every route above has actually been attempted and failed');
  }, 30_000);
});

// ── B + C. the scrape seam and the per-video label ───────────────────────────
describe('B. scrape_as_markdown refuses a YouTube video url (987774fa)', () => {
  it('returns the ladder instead of fetching, and never reports the video as transcript-less', async () => {
    const te = new ToolCache('user-1', 'chat-1');
    const out = String(await te.getOrExecute('scrape_as_markdown', { url: INCIDENT_URL }));
    // No network call was made for the video page at all.
    expect(mockMcp).not.toHaveBeenCalled();
    expect(out).toContain('scrape_as_markdown does not read a YouTube video page');
    expect(out).toContain(`https://www.youtube.com/watch?v=${INCIDENT_ID}`);
    expect(out).toContain('youtube_pipe { urls:');
    expect(out).toContain('browser_task { url:');
    expect(out).toContain('computer_task on the paired device');
    expect(out).not.toMatch(/\bthis video has no transcript\b/i);
  });

  it('still scrapes a NON-video YouTube page (channel / results) — no false positive', async () => {
    mockMcp.mockResolvedValue('# Somebody — YouTube channel\nsubscribe for more');
    const te = new ToolCache('user-1', 'chat-1');
    const out = String(await te.getOrExecute('scrape_as_markdown', { url: 'https://www.youtube.com/@somebody' }));
    expect(out).toContain('subscribe for more');
    expect(out).not.toContain('does not read a YouTube video page');
  });
});

describe('C. the per-video label never asserts absence about the video (987774fa)', () => {
  it('the shared label says NOT retrieved and names the escalation', () => {
    expect(YOUTUBE_ROUTE_FAILED_LABEL).toContain('transcript NOT retrieved');
    expect(YOUTUBE_ROUTE_FAILED_LABEL).toContain('this says nothing about whether the video has captions');
    expect(YOUTUBE_ROUTE_FAILED_LABEL).toContain('browser_task');
    expect(YOUTUBE_ROUTE_FAILED_LABEL).not.toContain('— no transcript');
  });

  it('both tool-result consumers render THAT label through ONE switch-aware helper (no drift)', () => {
    const fs = require('fs');
    const path = require('path');
    for (const file of ['../digby/coding/tools.ts', 'tool-executor.ts']) {
      const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
      // Both surfaces must call the helper, not retype a string.
      expect(src).toContain('youtubeVideoFailedLabel(');
      // The pre-fix literal must be gone from every VIDEOS row. (Review F8: the
      // earlier assertion pinned a leading space that coding/tools.ts never had,
      // so it was vacuous — match the bare substring on BOTH surfaces.)
      expect(src).not.toContain('— no transcript');
    }
  });

  it('the switch restores the pre-fix label at the render site (review F1 — it must not be note-only)', () => {
    expect(youtubeVideoFailedLabel({})).toBe(YOUTUBE_ROUTE_FAILED_LABEL);
    expect(youtubeVideoFailedLabel({ [YOUTUBE_ESCALATION_DISABLED_ENV]: '1' })).toBe('— no transcript');
  });
});

// ── D. device-offline degradation ────────────────────────────────────────────
describe('D. a device-blocked escalation degrades honestly (987774fa)', () => {
  it('the ladder tells the model to relay the UNAVAILABLE blocker, not to invent a video claim', async () => {
    mockMcp.mockResolvedValue(null);
    const r = await runYoutubePipe(null, { urls: [INCIDENT_URL] });
    expect(r.summary).toContain('an UNAVAILABLE result names the device blocker');
    expect(r.summary).toContain('report exactly which routes failed and any device blocker named in a result');
  }, 30_000);

  it('the offline string the paired-device result actually carries is the one the model is told to relay', () => {
    // computer-agent/availability.ts computerAgentStatus() emits this shape; the
    // ladder's instruction ("names the blocker") is only honest if the model is
    // told to quote it rather than substitute its own conclusion.
    const fs = require('fs');
    const path = require('path');
    const availability = fs.readFileSync(path.join(__dirname, 'computer-agent', 'availability.ts'), 'utf8');
    expect(availability).toContain('offline — your paired Mac is');
    const ladderSrc = fs.readFileSync(path.join(__dirname, '..', 'digby', 'coding', 'youtube-retrieval.ts'), 'utf8');
    expect(ladderSrc).toContain('an UNAVAILABLE result names the device blocker');
    expect(ladderSrc).toContain('a BUSY banner names the holder');
  });
});

// ── E. the three regressions a peer lane observed on the REAL video ───────────
// Fresh evidence from chat 5c3f302e (2026-11-09) against z5JRXQ8D5ng itself:
// (1) a LOCAL browser_task that CONNECTED (Mac agent, 5 steps) but returned only
//     a planned get_content call and no findings; (2) a computer_task that ran
//     OBSERVE-ONLY because the owner had typed 72 s earlier, counters all zero,
//     no input permitted; (3) a LOCAL browser_task on a second device that failed
//     HTTP 524 with "DO NOT retry" in the result. Each must be a ROUTE outcome.
describe('E. peer-observed device outcomes are route facts, never video facts (987774fa)', () => {
  const ladder = YOUTUBE_ESCALATION_LADDER;

  it('(1) an EMPTY/INCOMPLETE sub-agent result is RETRIEVAL INCOMPLETE — not success, not "no transcript"', () => {
    expect(ladder).toContain('EMPTY or INCOMPLETE');
    expect(ladder).toContain('RETRIEVAL INCOMPLETE — not success, and never "no transcript"');
    expect(ladder).toContain('Try the next route');
  });

  it('(2) an OBSERVE-ONLY / camera-only result names "owner active; device camera-only" as the exact blocker', () => {
    expect(ladder).toContain('an OBSERVE-ONLY / camera-only result means the owner was active');
    expect(ladder).toContain('report that exact blocker ("owner active; the device was camera-only")');
    expect(ladder).toContain('you may try ANOTHER suitable paired device');
  });

  it('(3) a "DO NOT retry" result is never retried on that same device — no same-device loop', () => {
    expect(ladder).toContain('DO NOT retry');
    expect(ladder).toContain('must not be retried on that same device');
    expect(ladder).toContain('Never re-dispatch the device a result refused');
  });

  it('the whole ladder section frames every one of them as a route outcome', () => {
    expect(ladder).toContain('each of these is a ROUTE outcome, never a fact about the video');
  });

  it('the turn note repeats the no-retry rule so the lead does not loop a refused device', () => {
    const note = youtubeRetrievalNote(INCIDENT_URL);
    expect(note).toContain('A BUSY result names the holder chat (never re-dispatch that device)');
    expect(note).toContain('an UNAVAILABLE result names the blocker');
    // And the honest-unresolved ending the peer asked for.
    expect(note).toContain('If everything fails, name the routes that failed and the device blocker, then ask');
  });
});

// ── Kill switch ──────────────────────────────────────────────────────────────
describe('the release switch restores the pre-fix routing', () => {
  // Review F1/F8: the earlier version of this block was a source-grep that
  // passed on pre-fix code. These assert BEHAVIOUR at each of the three sites
  // the switch claims, so a note-only switch fails here.
  it('note: switch ON ⇒ empty', () => {
    expect(youtubeRetrievalNote(INCIDENT_URL, { [YOUTUBE_ESCALATION_DISABLED_ENV]: '1' })).toBe('');
  });

  it('label: switch ON ⇒ the pre-fix "— no transcript"', () => {
    expect(youtubeVideoFailedLabel({ [YOUTUBE_ESCALATION_DISABLED_ENV]: '1' })).toBe('— no transcript');
  });

  it('intercept: switch ON ⇒ scrape_as_markdown reaches the network again', async () => {
    process.env[YOUTUBE_ESCALATION_DISABLED_ENV] = '1';
    try {
      mockMcp.mockResolvedValue('# some page body');
      const te = new ToolCache('user-1', 'chat-1');
      const out = String(await te.getOrExecute('scrape_as_markdown', { url: INCIDENT_URL }));
      expect(out).toContain('some page body');
      expect(out).not.toContain('does not read a YouTube video page');
    } finally {
      delete process.env[YOUTUBE_ESCALATION_DISABLED_ENV];
    }
  });

  it('intercept: switch OFF (default) ⇒ refused before any network call', async () => {
    const te = new ToolCache('user-1', 'chat-1');
    const out = String(await te.getOrExecute('scrape_as_markdown', { url: INCIDENT_URL }));
    expect(mockMcp).not.toHaveBeenCalled();
    expect(out).toContain('does not read a YouTube video page');
  });
});