/**
 * exit-marker.ts — the run_command exit verdict and the stamping helpers.
 * The backend and run_command suites exercise these end to end; this pins the
 * parsing table itself.
 */

import {
  runCommandExitVerdict, backgroundExitVerdict, execErrorExitMarker, shellFailureReason,
  TIMED_OUT_EXIT_MARKER,
} from './exit-marker';

describe('runCommandExitVerdict', () => {
  it('reads the TAIL marker, never an earlier one the command printed', () => {
    expect(runCommandExitVerdict('[exit: 0]\nboom\n[exit: 3]')).toEqual({ failed: true, exitCode: '3', marker: '3' });
    expect(runCommandExitVerdict('[exit: 7]\nlater\n[exit: 0]')).toEqual({ failed: false, exitCode: '0', marker: '0' });
  });

  it('a timed-out marker is FAILED with its numeric code', () => {
    expect(runCommandExitVerdict(`partial\n${TIMED_OUT_EXIT_MARKER}`)).toEqual({ failed: true, exitCode: '124', marker: '124 — timed out' });
  });

  it('a non-numeric marker is FAILED with no code (the code was lost)', () => {
    for (const m of ['[exit: error]', '[exit: error — timed out]', '[exit: ERR_CHILD_PROCESS_STDIO_MAXBUFFER]', '[exit: exec] spawn failed']) {
      expect(runCommandExitVerdict(`x\n${m}`)).toMatchObject({ failed: true, exitCode: null });
    }
  });

  it('a marker buried under an appended advisory: the LAST line-start marker decides', () => {
    expect(runCommandExitVerdict('[exit: 0]\nfail\n[exit: 2]\n[coding container: advisory]')).toMatchObject({ failed: true, exitCode: '2' });
    // a mid-line quote is not a marker
    expect(runCommandExitVerdict('see [exit: 0] in the log\n[coding container: advisory]')).toEqual({ failed: false, exitCode: null, marker: null });
  });

  it('an unclosed or over-long line-start marker, or one after the last closed marker, is FAILED', () => {
    expect(runCommandExitVerdict(`x\n[exit: ${'z'.repeat(300)}]`)).toEqual({ failed: true, exitCode: null, marker: null });
    expect(runCommandExitVerdict('[exit: 0]\nmore\n[exit: never closed\ntrailing')).toEqual({ failed: true, exitCode: null, marker: null });
  });

  it('no marker at all is the exit-0 contract (backends stamp only on failure)', () => {
    expect(runCommandExitVerdict('')).toEqual({ failed: false, exitCode: null, marker: null });
    expect(runCommandExitVerdict('npm WARN deprecated x')).toEqual({ failed: false, exitCode: null, marker: null });
  });
});

describe('backgroundExitVerdict', () => {
  it("only '0' is OK; a null or empty code is a lost verdict", () => {
    expect(backgroundExitVerdict('0')).toEqual({ failed: false, shown: '0' });
    expect(backgroundExitVerdict('2')).toEqual({ failed: true, shown: '2' });
    expect(backgroundExitVerdict(null)).toEqual({ failed: true, shown: 'error' });
    expect(backgroundExitVerdict('')).toEqual({ failed: true, shown: 'error' });
    expect(backgroundExitVerdict(undefined)).toEqual({ failed: true, shown: 'error' });
  });
});

describe('execErrorExitMarker', () => {
  it('a timeout kill (no code) is stamped 124; a real code or a string code is kept', () => {
    expect(execErrorExitMarker({ killed: true, code: null })).toBe('[exit: 124 — timed out]');
    expect(execErrorExitMarker({ code: 3 })).toBe('[exit: 3]');
    expect(execErrorExitMarker({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })).toBe('[exit: ERR_CHILD_PROCESS_STDIO_MAXBUFFER]');
    expect(execErrorExitMarker({})).toBe('[exit: error]');
  });
});

describe('shellFailureReason', () => {
  it('quotes the marker, except a never-ran 126 whose reason is the refusal line', () => {
    expect(shellFailureReason('noise\n[exit: 124 — timed out]', 'none')).toBe('[exit: 124 — timed out]');
    expect(shellFailureReason('Isolated execution is unavailable: target down.\n[exit: 126]', 'none')).toBe('Isolated execution is unavailable: target down.');
    expect(shellFailureReason('[exit: 126]', 'none')).toBe('[exit: 126]');
    expect(shellFailureReason('', 'none')).toBe('none');
  });
});
