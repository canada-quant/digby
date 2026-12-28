import { EpisodeLogGate } from './episode-log-gate';

describe('EpisodeLogGate', () => {
  it('emits once per distinct message per episode and silences repeats', () => {
    const gate = new EpisodeLogGate();
    expect(gate.shouldEmit('connect ECONNREFUSED 127.0.0.1:6379')).toBe(true);
    expect(gate.shouldEmit('connect ECONNREFUSED 127.0.0.1:6379')).toBe(false);
    expect(gate.shouldEmit('connect ECONNREFUSED 127.0.0.1:6379')).toBe(false);
    // Distinct failure class announces itself immediately.
    expect(gate.shouldEmit('LOADING Redis is loading the dataset in memory')).toBe(true);
    expect(gate.shouldEmit('LOADING Redis is loading the dataset in memory')).toBe(false);
  });

  it('re-arms after a successful recovery so a fresh outage announces itself', () => {
    const gate = new EpisodeLogGate();
    expect(gate.shouldEmit('Socket closed unexpectedly')).toBe(true);
    expect(gate.shouldEmit('Socket closed unexpectedly')).toBe(false);
    gate.rearm();
    expect(gate.shouldEmit('Socket closed unexpectedly')).toBe(true);
    expect(gate.shouldEmit('Socket closed unexpectedly')).toBe(false);
  });

  it('bounds memory when distinct message cardinality exceeds maxKeys', () => {
    const gate = new EpisodeLogGate(3);
    expect(gate.shouldEmit('m1')).toBe(true);
    expect(gate.shouldEmit('m2')).toBe(true);
    expect(gate.shouldEmit('m3')).toBe(true);
    expect(gate.shouldEmit('m1')).toBe(false);
    // Fourth unique key pushes size past maxKeys (3) and clears the set.
    expect(gate.shouldEmit('m4')).toBe(true);
    expect(gate.shouldEmit('m1')).toBe(true);
  });
});
