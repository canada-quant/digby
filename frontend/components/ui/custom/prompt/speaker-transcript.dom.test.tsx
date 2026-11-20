// @vitest-environment jsdom
/**
 * CHAT-13 — speaker-labelled transcripts, RENDERED (jsdom, real React).
 *
 *  - SpeakerTranscript: a legend chip per speaker in its own token colour
 *    (text-speaker-N, S9+ cycling), runs of consecutive segments under one
 *    label with the start time, and in-place rename (Enter saves, Escape
 *    cancels, an empty name resets) kept in this browser per recording.
 *  - RecordingTranscript (the "Transcribe" action under an attached
 *    recording): asks for diarize with the chosen speaker count, shows the
 *    labelled transcript, or the plain transcript plus why there are no
 *    speakers, and the ghost refusal in words.
 *  - Source pins: the chat view hands its chat scope to the attachment chips;
 *    live dictation and hands-free still transcribe as one speaker.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';
import { readFileSync } from 'fs';
import path from 'path';

const api = vi.hoisted(() => ({ transcribeDetailed: vi.fn() }));
vi.mock('@/lib/api/crossmodel', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/api/crossmodel')>();
  return { ...orig, voiceApi: { ...orig.voiceApi, transcribeDetailed: api.transcribeDetailed } };
});
vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));

import {
  SpeakerTranscript,
  SPEAKER_TONES,
  speakerTone,
  formatClock,
  groupSpeakerRuns,
  loadSpeakerNames,
  speakerNamesStorageKey,
  speakersUnavailableText,
} from './speaker-transcript';
import { RecordingTranscript } from './file-link-card';
import type { SpeakerSegment } from '@/lib/api/crossmodel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom's Blob has no arrayBuffer() (every target browser does) — read it the
// FileReader way so the real transcribeRecording path runs unchanged.
if (typeof Blob.prototype.arrayBuffer !== 'function') {
  Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result as ArrayBuffer);
      fr.onerror = () => reject(fr.error);
      fr.readAsArrayBuffer(this);
    });
  };
}

const SEGMENTS: SpeakerSegment[] = [
  { speaker: 'S1', start: 0.5, end: 1.4, text: 'Hello there.' },
  { speaker: 'S1', start: 1.6, end: 2.2, text: 'Shall we start?' },
  { speaker: 'S2', start: 64, end: 66, text: 'Yes, go ahead.' },
  { speaker: 'S1', start: 3725, end: 3727, text: 'Thanks, everyone.' },
];

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  window.localStorage.clear();
  api.transcribeDetailed.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (el: ReturnType<typeof createElement>) => act(() => { root.render(el); });
const q = <T extends Element = HTMLElement>(sel: string) => container.querySelector(sel) as T | null;
const qa = (sel: string) => Array.from(container.querySelectorAll(sel)) as HTMLElement[];
const byLabel = (label: string) => q<HTMLElement>(`[aria-label="${label}"]`);
const runLabels = () => qa('[data-speaker-run]').map((r) => r.querySelector('[data-speaker-name]')!.textContent);
const click = (el: Element | null) => act(() => { (el as HTMLElement).click(); });
function type(input: HTMLInputElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const key = (el: Element, k: string) => act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });

describe('pure helpers', () => {
  it('speakerTone: S<n> → tone n-1, cycling after eight; other labels by position', () => {
    expect(speakerTone('S1')).toBe(SPEAKER_TONES[0]);
    expect(speakerTone('S2')).toBe(SPEAKER_TONES[1]);
    expect(speakerTone('S9')).toBe(SPEAKER_TONES[0]);
    expect(speakerTone('Guest', ['Host', 'Guest'])).toBe(SPEAKER_TONES[1]);
    expect(new Set(SPEAKER_TONES.map((t) => t.text)).size).toBe(8);
    for (const t of SPEAKER_TONES) expect(t.text).toMatch(/^text-speaker-[1-8]$/); // token utilities, no raw colours
  });

  it('formatClock / groupSpeakerRuns', () => {
    expect([formatClock(0), formatClock(64.9), formatClock(3725)]).toEqual(['0:00', '1:04', '1:02:05']);
    const runs = groupSpeakerRuns(SEGMENTS);
    expect(runs.map((r) => [r.speaker, r.segments.length, r.start])).toEqual([['S1', 2, 0.5], ['S2', 1, 64], ['S1', 1, 3725]]);
  });

  it('speakersUnavailableText explains each reason', () => {
    expect(speakersUnavailableText('hosted_provider')).toMatch(/hosted speech-to-text/);
    expect(speakersUnavailableText('seat_unsupported')).toMatch(/does not support it/);
    expect(speakersUnavailableText('diarization_failed')).toMatch(/plain transcript/);
  });

  it('loadSpeakerNames ignores junk', () => {
    window.localStorage.setItem('k1', '[1,2]');
    window.localStorage.setItem('k2', '{"S1":"Ann","S2":3,"S3":"  "}');
    expect(loadSpeakerNames('k1')).toEqual({});
    expect(loadSpeakerNames('k2')).toEqual({ S1: 'Ann' });
    expect(loadSpeakerNames(undefined)).toEqual({});
  });
});

describe('SpeakerTranscript', () => {
  it('renders a legend with distinct token colours and runs labelled by speaker with times', () => {
    render(createElement(SpeakerTranscript, { segments: SEGMENTS, speakers: ['S1', 'S2'] }));
    const chips = qa('[data-speaker-chip]');
    expect(chips.map((c) => c.dataset.speakerChip)).toEqual(['S1', 'S2']);
    expect(chips[0].innerHTML).toContain('text-speaker-1');
    expect(chips[1].innerHTML).toContain('text-speaker-2');
    expect(container.textContent).toContain('2 speakers');
    expect(runLabels()).toEqual(['S1', 'S2', 'S1']);
    const runs = qa('[data-speaker-run]');
    expect(runs[0].textContent).toContain('0:00');
    expect(runs[0].textContent).toContain('Hello there. Shall we start?');
    expect(runs[1].textContent).toContain('1:04');
    expect(runs[2].textContent).toContain('1:02:05');
    expect(runs[1].className).toContain('border-speaker-2/40');
  });

  it('a speaker named only in the segments still gets a legend chip', () => {
    render(createElement(SpeakerTranscript, { segments: [...SEGMENTS, { speaker: 'S3', start: 9, end: 10, text: 'Me too.' }], speakers: ['S1', 'S2'] }));
    expect(qa('[data-speaker-chip]').map((c) => c.dataset.speakerChip)).toEqual(['S1', 'S2', 'S3']);
  });

  it('rename: Enter saves (legend + every run), it is kept for this recording, and an empty name resets', () => {
    const storageKey = speakerNamesStorageKey('file-1');
    render(createElement(SpeakerTranscript, { segments: SEGMENTS, speakers: ['S1', 'S2'], storageKey }));
    click(byLabel('Rename S1'));
    const input = byLabel('Name for S1') as HTMLInputElement;
    expect(input).toBeTruthy();
    type(input, 'Priya');
    key(input, 'Enter');
    expect(runLabels()).toEqual(['Priya', 'S2', 'Priya']);
    expect(q('[data-speaker-chip="S1"]')!.textContent).toContain('Priya');
    expect(q('[data-speaker-chip="S1"]')!.textContent).toContain('(S1)');
    expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toEqual({ S1: 'Priya' });

    // A fresh view of the same recording reads the name back.
    act(() => root.unmount());
    root = createRoot(container);
    render(createElement(SpeakerTranscript, { segments: SEGMENTS, speakers: ['S1', 'S2'], storageKey }));
    expect(runLabels()).toEqual(['Priya', 'S2', 'Priya']);

    // Clearing the name goes back to the label and forgets it.
    click(byLabel('Rename Priya'));
    const again = byLabel('Name for S1') as HTMLInputElement;
    type(again, '   ');
    key(again, 'Enter');
    expect(runLabels()).toEqual(['S1', 'S2', 'S1']);
    expect(window.localStorage.getItem(storageKey)).toBeNull();
  });

  it('rename: Escape cancels; names stay per recording', () => {
    render(createElement(SpeakerTranscript, { segments: SEGMENTS, speakers: ['S1', 'S2'], storageKey: speakerNamesStorageKey('file-2') }));
    click(byLabel('Rename S2'));
    const input = byLabel('Name for S2') as HTMLInputElement;
    type(input, 'Not saved');
    key(input, 'Escape');
    expect(runLabels()).toEqual(['S1', 'S2', 'S1']);
    expect(window.localStorage.getItem(speakerNamesStorageKey('file-2'))).toBeNull();
    expect(window.localStorage.getItem(speakerNamesStorageKey('file-1'))).toBeNull();
  });
});

describe('RecordingTranscript — the Transcribe action under an attached recording', () => {
  const blob = new Blob(['meeting-audio'], { type: 'audio/mpeg' });
  const mount = (scope = { chatId: 'chat-1' }) => render(createElement(RecordingTranscript, { fileId: 'file-9', filename: 'standup.mp3', scope, getBlob: () => blob }));
  const transcribeButton = () => qa('button').find((b) => /Transcribe/.test(b.textContent || ''))!;
  const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  // The Transcribe chain (recording read → API → state) can take more than one
  // macrotask on a slow CI runner, so wait for the expected UI rather than a
  // fixed number of ticks.
  const until = async (pred: () => unknown, timeoutMs = 3000) => {
    const t0 = Date.now();
    while (!pred()) {
      if (Date.now() - t0 > timeoutMs) throw new Error('timed out waiting for the transcript UI');
      await flush();
    }
  };

  it('nothing is sent until Transcribe is pressed; then diarize with the chosen speaker count and the chat scope', async () => {
    api.transcribeDetailed.mockResolvedValue({ text: 'Hello there. Yes, go ahead.', speakers: ['S1', 'S2'], segments: SEGMENTS.slice(0, 3), turns: [], speakersReason: null });
    mount();
    expect(api.transcribeDetailed).not.toHaveBeenCalled();
    const select = byLabel('How many people speak in this recording') as HTMLSelectElement;
    act(() => { select.value = '2'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    click(transcribeButton());
    await until(() => runLabels().length > 0);
    expect(api.transcribeDetailed).toHaveBeenCalledTimes(1);
    const [audio, mime, filename, scope, hints] = api.transcribeDetailed.mock.calls[0];
    expect(typeof audio).toBe('string');
    expect([mime, filename, scope, hints]).toEqual(['audio/mpeg', 'standup.mp3', { chatId: 'chat-1' }, { numSpeakers: 2 }]);
    expect(runLabels()).toEqual(['S1', 'S2']);
  });

  it('Auto sends no count', async () => {
    api.transcribeDetailed.mockResolvedValue({ text: 'x', speakers: ['S1'], segments: [SEGMENTS[0]], turns: [], speakersReason: null });
    mount();
    click(transcribeButton());
    await until(() => api.transcribeDetailed.mock.calls.length > 0);
    expect(api.transcribeDetailed.mock.calls[0][4]).toEqual({});
  });

  it('no speakers from this seat → the plain transcript and the reason', async () => {
    api.transcribeDetailed.mockResolvedValue({ text: 'Everyone talking at once.', speakers: null, segments: null, turns: null, speakersReason: 'hosted_provider' });
    mount();
    click(transcribeButton());
    await until(() => q('[data-recording-transcript="plain"]'));
    const plain = q('[data-recording-transcript="plain"]')!;
    expect(plain.textContent).toContain('Everyone talking at once.');
    expect(plain.textContent).toMatch(/hosted speech-to-text/);
    expect(q('[data-speaker-transcript]')).toBeNull();
  });

  it('a ghost refusal is explained, not a generic failure', async () => {
    api.transcribeDetailed.mockRejectedValue({ response: { status: 409, data: { code: 'GHOST_SPEECH_REFUSED' } } });
    mount({ chatId: 'ghost-chat', ghost: true } as never);
    click(transcribeButton());
    await until(() => q('[role="alert"]'));
    expect(q('[role="alert"]')!.textContent).toMatch(/off in ghost mode/);
  });
});

describe('source pins', () => {
  const read = (rel: string) => readFileSync(path.resolve(__dirname, rel), 'utf8');

  it('the chat view hands its chat scope to both attachment chip rows', () => {
    const view = read('../../../../app/crossmodel/components/CodeSessionView.tsx');
    expect(view).toMatch(/const attachmentSpeechScope = useMemo\(/);
    expect(view.match(/speechScope=\{attachmentSpeechScope\}/g)).toHaveLength(2);
    expect(read('./transcript-attachment-chips.tsx')).toContain('speechScope={speechScope}');
  });

  it('live dictation and hands-free stay single-speaker (no diarize on their transcribe calls)', () => {
    const handsFree = read('../../../../app/crossmodel/components/use-hands-free.ts');
    const composer = read('../../../../app/crossmodel/components/use-voice-composer.ts');
    expect(handsFree).toMatch(/transcribeRecording\(seg\.blob, seg\.mimeType, recordingFilename\(seg\.mimeType\), \{ chatId: [^}]*\}\)/);
    expect(handsFree).not.toMatch(/diarize/);
    expect(composer).toMatch(/await transcribeRecording\(blob, mimeType, undefined, \{ chatId: scope\.chatId, ghost: ghostAtStart \|\| scope\.ghost \}\)/);
  });
});
