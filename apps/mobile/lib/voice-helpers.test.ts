import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendTranscript,
  audioExtForMime,
  createOrderedChunkQueue,
  createVadState,
  evaluateVadSample,
  meteringDbToLevel,
  recordingMetaForUri,
  replySpeechSignature,
  stripMarkdownForSpeech,
} from './voice-helpers';

describe('voice-helpers', () => {
  it('evaluateVadSample stays listening in silence, transitions to hearing on speech, and commits after pause', () => {
    let state = createVadState(1000);
    // Quiet room calibration + idle
    let res = evaluateVadSample(state, -55, 1500);
    assert.equal(res.decision, 'listening');
    state = res.next;

    // User starts speaking
    res = evaluateVadSample(state, -20, 2000);
    assert.equal(res.decision, 'hearing');
    assert.equal(res.next.heardSpeech, true);
    state = res.next;

    // Still speaking 600ms later
    res = evaluateVadSample(state, -18, 2600);
    assert.equal(res.decision, 'hearing');
    state = res.next;

    // User pauses — not yet long enough to commit
    res = evaluateVadSample(state, -52, 2900);
    assert.equal(res.decision, 'hearing');
    state = res.next;

    // Continuous silence past commit threshold commits the utterance
    res = evaluateVadSample(state, -54, 4400);
    assert.equal(res.decision, 'commit');
  });

  it('adaptive VAD calibrates to a noisy room (~-32 dB) instead of false-triggering on ambient hum', () => {
    let state = createVadState(0);
    // Feed calibration samples in a noisy café (~-32 dB)
    for (let t = 80; t <= 560; t += 80) {
      const r = evaluateVadSample(state, -32, t);
      assert.equal(r.decision, 'listening');
      state = r.next;
    }
    assert.equal(state.calibrated, true);
    assert.ok(state.noiseFloorDb >= -34 && state.noiseFloorDb <= -30);

    // Continued -30 dB café hum does NOT trigger speech (old hardcoded -34 dB broke here!)
    const hum = evaluateVadSample(state, -30, 800);
    assert.equal(hum.decision, 'listening');
    state = hum.next;

    // Clear speech well above floor (-16 dB) triggers hearing
    const spoke = evaluateVadSample(state, -16, 1000);
    assert.equal(spoke.decision, 'hearing');
    state = spoke.next;
    state = evaluateVadSample(state, -15, 1400).next;

    // Dropping back to room floor (-32 dB) starts silence timer and commits cleanly
    state = evaluateVadSample(state, -32, 1500).next;
    const committed = evaluateVadSample(state, -32, 2700);
    assert.equal(committed.decision, 'commit');
  });

  it('adaptive VAD hears quiet/AirPods speech (~-42 dB) in a quiet room (~-58 dB)', () => {
    let state = createVadState(0);
    for (let t = 80; t <= 560; t += 80) {
      state = evaluateVadSample(state, -58, t).next;
    }
    // Soft speech at -42 dB (old hardcoded -34 dB missed this forever!)
    const heard = evaluateVadSample(state, -42, 800);
    assert.equal(heard.decision, 'hearing');
    state = heard.next;
    state = evaluateVadSample(state, -41, 1200).next;
    state = evaluateVadSample(state, -58, 1300).next;
    const committed = evaluateVadSample(state, -58, 2500);
    assert.equal(committed.decision, 'commit');
  });

  it('adaptive VAD resets transient brief clicks (< minSpeechMs) back to listening', () => {
    let state = createVadState(0);
    for (let t = 80; t <= 560; t += 80) {
      state = evaluateVadSample(state, -56, t).next;
    }
    // Single 80ms tap/click at -25 dB
    state = evaluateVadSample(state, -25, 700).next;
    assert.equal(state.heardSpeech, true);
    state = evaluateVadSample(state, -56, 780).next;
    // After 700ms silence, short transient resets cleanly rather than committing noise
    const reset = evaluateVadSample(state, -56, 1500);
    assert.equal(reset.decision, 'listening');
    assert.equal(reset.next.heardSpeech, false);
  });

  it('evaluateVadSample rolls over after maxTurnMs if nobody spoke', () => {
    const state = createVadState(0);
    const res = evaluateVadSample(state, -60, 46_000);
    assert.equal(res.decision, 'rollover');
  });

  it('createOrderedChunkQueue delivers out-of-order streaming TTS chunks in strict index order', () => {
    const q = createOrderedChunkQueue<string>();
    // Chunk 1 arrives first — must buffer until chunk 0 arrives
    assert.deepEqual(q.push(1, 'chunk-1'), []);
    assert.equal(q.hasPending(), true);
    assert.equal(q.isComplete(), false);

    // Chunk 0 arrives — both 0 and 1 drain immediately in order!
    assert.deepEqual(q.push(0, 'chunk-0'), ['chunk-0', 'chunk-1']);
    assert.equal(q.hasPending(), false);

    // Chunk 3 arrives with gap at 2; when stream ends, remaining chunk flushes cleanly
    assert.deepEqual(q.push(3, 'chunk-3'), []);
    assert.deepEqual(q.markStreamEnded(), ['chunk-3']);
    assert.equal(q.isComplete(), true);
  });

  it('meteringDbToLevel and replySpeechSignature behave deterministically', () => {
    assert.equal(meteringDbToLevel(undefined), 0);
    assert.equal(meteringDbToLevel(-160), 0);
    assert.equal(meteringDbToLevel(-56, -56), 0);
    assert.ok(meteringDbToLevel(-25, -56) > 0.5 && meteringDbToLevel(-25, -56) < 0.85);
    assert.equal(meteringDbToLevel(0, -56), 1);

    // Same reply text produces the same signature regardless of live->DB key change
    const s1 = replySpeechSignature('**Hello!** Check [this](https://example.com).');
    const s2 = replySpeechSignature('Hello! Check this.');
    assert.equal(s1, s2);
    assert.notEqual(s1, '');
  });

  it('recordingMetaForUri and audioExtForMime map formats accurately', () => {
    assert.deepEqual(recordingMetaForUri('file:///tmp/rec.m4a'), { mimeType: 'audio/mp4', filename: 'recording.m4a' });
    assert.deepEqual(recordingMetaForUri('file:///tmp/rec.wav?v=1'), { mimeType: 'audio/wav', filename: 'recording.wav' });
    assert.equal(audioExtForMime('audio/mpeg'), 'mp3');
    assert.equal(audioExtForMime('audio/wav'), 'wav');
    assert.equal(audioExtForMime('audio/mp4'), 'm4a');
  });

  it('appendTranscript joins spoken dictation cleanly onto existing drafts', () => {
    assert.equal(appendTranscript('', 'Hello Digby'), 'Hello Digby');
    assert.equal(appendTranscript('Check this:', 'revenue numbers'), 'Check this: revenue numbers');
    assert.equal(appendTranscript('Already spaced ', 'next'), 'Already spaced next');
    assert.equal(appendTranscript('Keep me', '   '), 'Keep me');
  });

  it('stripMarkdownForSpeech removes code blocks, links, tags, and formatting', () => {
    const md = '## Summary\n\nSee [the report](https://digby.ai/r) with **bold** and `inline()`.\n\n```ts\nconst x = 1;\n```\n\nLine 1<br/>Line 2.';
    assert.equal(stripMarkdownForSpeech(md), 'Summary See the report with bold and inline(). Line 1 Line 2.');
  });
});
