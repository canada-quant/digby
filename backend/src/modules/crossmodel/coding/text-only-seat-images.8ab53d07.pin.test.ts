/**
 * Replay pin — ticket 8ab53d07 (log-signal family lane, 2026-11-08), 18 warn
 * rows / 24 h. ONE root cause, verified against LIVE app_error_logs rows and the
 * `provider_rejected` metric series rather than the ticket text alone:
 *
 *   coding agent turn failed: Request failed with status code 400 (HTTP 400)
 *   body: {"error":{"code":"1210","message":"messages.content.type is invalid,
 *   allowed values: ['text']"}}
 *
 * What the metric showed for the same window: `lane:"content_filter"`,
 * `outcome:"seat_fallback"`, `from:"deepseek-v4.1-flash"`, `to:"glm-5.3"`.
 * DeepSeek V4.1 Flash is the VISION seat; **glm-5.3 is text-only**
 * (`modelSupportsVision('glm-5.3') === false`, pinned in coding-model.test.ts).
 *
 * The mechanism: the agent loop builds ONE message array per run and re-sends it
 * every step. Attached images ride it as `image_url` parts (agent.ts:1891/1950).
 * A lead-failover lane then swaps `provider` to the next candidate WITHOUT
 * touching the transcript, so from that step on every turn is an illegal request
 * for the new seat. The 400 names no size and no known fingerprint, so the size
 * lane shrank a payload whose size was never the problem and the run died.
 *
 * Fix under pin: the ONE seam that knows the provider (runModelTurn) downgrades
 * image parts to honest text placeholders for a `supportsVision !== true` seat,
 * and a message left with text only collapses back to a plain string (ZAI also
 * rejects array content outright — error 1214 — so a one-element text array
 * would just trade one 400 for another).
 *
 * A/B note (honest scope, adversarial review F1 2026-11-08): the helpers this
 * file imports do not exist on the pre-fix tree, so the suite cannot even load
 * there — a whole-tree A/B is therefore not expressible for a new file. What WAS
 * replayed is the WIRING: with the `runModelTurn` gate forced off (helpers still
 * present) the downgrade test fails and the rest pass, and it passes with the
 * gate on. The regression this file really guards is the gate's polarity: the
 * production seat `glm-5.3` leaves `supportsVision` UNSET (not false), so the
 * live-seat test below pins `undefined !== true` by value.
 */
import axios from 'axios';
import { EventEmitter } from 'events';
import { runModelTurn, resolveProvider, type ProviderConfig, type StreamCallbacks } from './coding-model';
import { hasImageParts, downgradeImagePartsForTextOnly } from './chat-images';

jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
// The logger pulls in config/env.ts, whose zod schema process.exit(1)s without
// the full prod env — mocked exactly like coding-model.test.ts does.
jest.mock('../../../utils/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// runModelTurn's dynamic import of the metrics service would otherwise pull in
// config/database.ts → config/env.ts and process.exit(1) the worker.
jest.mock('../platform/loop-metrics.service', () => ({ recordLoopMetric: jest.fn(), recordLoopMetrics: jest.fn() }));

const mockPost = (axios as any).post as jest.Mock;

const IMG = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } };

/** Minimal synchronous SSE body: end() resolves the stream like a clean finish. */
class FakeStream extends EventEmitter {
  destroyed = false;
  write(s: string) { this.emit('data', Buffer.from(s)); }
  end() { this.emit('end'); this.emit('close'); }
  destroy(err?: Error) {
    if (this.destroyed) return;
    this.destroyed = true;
    if (err) this.emit('error', err);
    this.emit('close');
  }
}

const tok = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

let stream: FakeStream;

beforeEach(() => {
  jest.useRealTimers();
  mockPost.mockReset();
  stream = new FakeStream();
  mockPost.mockImplementation(async () => {
    setImmediate(() => {
      stream.write(tok('ok'));
      stream.write('data: [DONE]\n\n');
      stream.end();
    });
    return { data: stream, request: { socket: { setTimeout: jest.fn() } } };
  });
});

afterEach(() => {
  jest.useRealTimers();
});

const VISION_SEAT: ProviderConfig = {
  url: 'https://api.deepseek.test/v1/chat/completions',
  apiKey: 'k', model: 'deepseek-flash', label: 'DeepSeek direct', extra: {}, supportsVision: true,
};
const TEXT_ONLY_SEAT: ProviderConfig = {
  url: 'https://api.z.ai/v1/chat/completions',
  apiKey: 'k', model: 'glm-5.3', label: 'ZAI direct', extra: {}, supportsVision: false,
};

const transcript = () => [
  { role: 'system', content: 's' },
  { role: 'user', content: [{ type: 'text', text: 'what is wrong in this screenshot?' }, IMG] },
];

/** The messages array actually handed to the network for call #1. */
const postedMessages = (): any[] => mockPost.mock.calls[0][1].messages;

const noop: StreamCallbacks = {};

describe('ticket 8ab53d07 — a text-only seat must never receive image parts', () => {
  it('downgrades image parts to honest text placeholders on a text-only seat (the mid-run failover case)', async () => {
    await runModelTurn(TEXT_ONLY_SEAT, transcript(), undefined, noop, 5000);
    const sent = postedMessages();
    expect(JSON.stringify(sent)).not.toContain('image_url'); // the 400 shape is gone
    expect(hasImageParts(sent)).toBe(false);
    // The model is TOLD it could not see it — never silently dropped, never
    // handed a payload it would invent contents for.
    const user = sent.find((m: any) => m.role === 'user');
    expect(String(user.content)).toContain('text-only');
    expect(String(user.content)).toContain('never guess');
    // ZAI also rejects ARRAY content (error 1214): text-only parts collapse back
    // to a plain string, so we do not trade a 1210 for a 1214.
    expect(typeof user.content).toBe('string');
  });

  it('leaves a VISION seat byte-identical (never speculative)', async () => {
    await runModelTurn(VISION_SEAT, transcript(), undefined, noop, 5000);
    const sent = postedMessages();
    expect(hasImageParts(sent)).toBe(true); // the image still rides to the model that can see
    expect(JSON.stringify(sent)).toContain('iVBORw0KGgo=');
  });

  /**
   * Review finding F1 (2026-11-08): the two fixtures above STAMP the flag
   * explicitly, but the seat that actually produced these 18 rows does not —
   * `resolveProvider('glm-5.3')` deliberately OMITS `supportsVision` ("GLM-5.3
   * flagship is TEXT-ONLY — supportsVision deliberately unset", coding-model.ts).
   * So production hits the `undefined !== true` arm, which no stamped fixture
   * exercises. Pin the real seat, by value, so a future rewrite of the predicate
   * to `=== false` (which would silently restore the ticket) cannot pass.
   */
  it('handles the REAL seat: resolveProvider("glm-5.3") carries no supportsVision at all', async () => {
    const real = resolveProvider('glm-5.3');
    expect(real.supportsVision).toBeUndefined(); // the production shape, not false
    await runModelTurn(real, transcript(), undefined, noop, 5000);
    const sent = postedMessages();
    expect(hasImageParts(sent)).toBe(false); // the 400 shape is gone on the real seat
    const user = sent.find((m: any) => m.role === 'user');
    expect(typeof user.content).toBe('string'); // collapsed — no 1214 trade
    expect(String(user.content)).toContain('text-only');
  });

  it('TEXT_ONLY_IMAGE_DOWNGRADE_DISABLED=1 restores the pre-fix shape byte-for-byte', async () => {
    const prev = process.env.TEXT_ONLY_IMAGE_DOWNGRADE_DISABLED;
    process.env.TEXT_ONLY_IMAGE_DOWNGRADE_DISABLED = '1';
    try {
      await runModelTurn(TEXT_ONLY_SEAT, transcript(), undefined, noop, 5000);
      expect(hasImageParts(postedMessages())).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.TEXT_ONLY_IMAGE_DOWNGRADE_DISABLED;
      else process.env.TEXT_ONLY_IMAGE_DOWNGRADE_DISABLED = prev;
    }
  });

  it('does not touch a text-only transcript (no image parts = no rewrite)', async () => {
    const plain = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'no images here' },
    ];
    await runModelTurn(TEXT_ONLY_SEAT, plain, undefined, noop, 5000);
    expect(postedMessages().find((m: any) => m.role === 'user').content).toBe('no images here');
  });
});

describe('downgradeImagePartsForTextOnly — pure shape', () => {
  it('reports what it changed and leaves untouched arrays identical by reference', () => {
    const clean = [{ role: 'user', content: 'hi' }];
    const out = downgradeImagePartsForTextOnly(clean, { model: 'glm-5.3' });
    expect(out.downgraded).toBe(0);
    expect(out.messages).toBe(clean); // identity — vision traffic stays byte-identical

    const dirty = [{ role: 'user', content: [{ type: 'text', text: 'q' }, IMG] }];
    const fixed = downgradeImagePartsForTextOnly(dirty, { model: 'glm-5.3' });
    expect(fixed.downgraded).toBe(1);
    expect(fixed.messages[0].content).toContain('q');
    expect(fixed.messages[0].content).toContain('glm-5.3');
    expect(hasImageParts(fixed.messages)).toBe(false);
  });

  it('keeps the array shape when a non-text part still remains', () => {
    const mixed = [{ role: 'user', content: [IMG, { type: 'other_future_part' }] }];
    const out = downgradeImagePartsForTextOnly(mixed, { model: 'glm-5.3' });
    expect(Array.isArray(out.messages[0].content)).toBe(true);
    expect(out.messages[0].content[0].type).toBe('text');
  });

  it('never slices the base64 blob into the placeholder', () => {
    const out = downgradeImagePartsForTextOnly(
      [{ role: 'user', content: [IMG] }],
      { model: 'glm-5.3' },
    );
    expect(String(out.messages[0].content)).not.toContain('iVBORw0KGgo=');
    expect(String(out.messages[0].content)).toContain('image/png'); // media type only
  });
});