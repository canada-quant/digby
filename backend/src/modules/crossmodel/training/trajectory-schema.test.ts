/**
 * ENG-17 — the `digby-trajectory/1` CONTRACT: every line the builder and the
 * export engine produce validates against the zod schema; malformed lines are
 * rejected with a readable path; every emitted label is catalogued; and the
 * documentation (docs/TRAINING_TRAJECTORIES.md) names the version, every label
 * and every reward weight, so the doc cannot drift from the code.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { buildTrajectory } from './trajectory-builder';
import {
  LABEL_CATALOGUE, LABEL_SOURCES, REWARD_FORMULA_VERSION, REWARD_WEIGHTS, TRAJECTORY_LINE_SCHEMA, TRAJECTORY_SCHEMA_VERSION,
  isCataloguedLabel, validateTrajectoryLine, type TrajectoryLine,
} from './trajectory-schema';
import { ALL_FIXTURES } from './__fixtures__/runs';

const OPTS = { piiRedaction: true, includeSystemPrompt: true, toolResultMaxChars: 500, textMaxChars: 1_000, argsMaxChars: 200, now: new Date('2026-11-20T00:00:00Z') };
const lines = (): TrajectoryLine[] => ALL_FIXTURES(`ghp_${crypto.randomBytes(24).toString('hex').slice(0, 36)}`)
  .map((src) => buildTrajectory(src, OPTS).line!)
  .map((l) => JSON.parse(JSON.stringify(l)));
const DOC = fs.readFileSync(path.resolve(__dirname, '../../../../../docs/TRAINING_TRAJECTORIES.md'), 'utf8');

describe('every exported line validates', () => {
  it('all fixture kinds (with tight caps so truncation markers are exercised) parse as JSONL and validate', () => {
    const all = lines();
    expect(all).toHaveLength(5);
    const jsonl = all.map((l) => JSON.stringify(l)).join('\n');
    for (const raw of jsonl.split('\n')) {
      const parsed = JSON.parse(raw);
      expect(validateTrajectoryLine(parsed)).toEqual([]);
      expect(TRAJECTORY_LINE_SCHEMA.parse(parsed).schema).toBe(TRAJECTORY_SCHEMA_VERSION);
    }
    expect(all.some((l) => l.steps.some((s) => 'truncated' in s && s.truncated))).toBe(true);
  });

  it('every emitted label is catalogued', () => {
    for (const l of lines()) for (const lb of l.labels) expect([lb.source, lb.name, isCataloguedLabel(lb.source, lb.name)]).toEqual([lb.source, lb.name, true]);
  });
});

describe('malformed lines are rejected', () => {
  const good = () => lines()[0];
  const issues = (mut: (l: any) => void) => { const l: any = good(); mut(l); return validateTrajectoryLine(l).join(' | '); };

  it('names the path of each problem', () => {
    expect(issues((l) => { l.schema = 'digby-trajectory/2'; })).toMatch(/^schema:/);
    expect(issues((l) => { l.steps[1].i = 7; })).toContain('steps.1.i');
    expect(issues((l) => { l.labels[0].stepIndex = 999; })).toContain('labels.0.stepIndex');
    expect(issues((l) => { l.labels[0].source = 'vibes'; })).toContain('labels.0.source');
    expect(issues((l) => { l.labels[0].value = 2; })).toContain('labels.0.value');
    expect(issues((l) => { l.id = 'chat:someone-else'; })).toContain('id');
    expect(issues((l) => { l.run.userHash = 'aaaaaaaa-1111-4111-8111-000000000001'; })).toContain('run.userHash');
    expect(issues((l) => { l.steps.push({ i: l.steps.length, type: 'telepathy', content: 'x' }); })).toContain('steps');
    expect(issues((l) => { l.surprise = true; })).toContain('Unrecognized key');
    expect(issues((l) => { l.reward.formula = 'mine'; })).toContain('reward.formula');
  });
});

describe('the documentation matches the code', () => {
  it('names the format and reward versions, every label source and name, and every weight', () => {
    expect(DOC).toContain(TRAJECTORY_SCHEMA_VERSION);
    expect(DOC).toContain(REWARD_FORMULA_VERSION);
    for (const source of LABEL_SOURCES) {
      expect(DOC).toContain(`\`${source}\``);
      for (const name of Object.keys(LABEL_CATALOGUE[source])) expect([source, name, DOC.includes(`\`${name}\``)]).toEqual([source, name, true]);
      expect([source, DOC.includes(`| \`${source}\` | ${REWARD_WEIGHTS[source].toFixed(2)} |`)]).toEqual([source, true]);
    }
  });

  it('the documented example line validates', () => {
    const block = /## Example line[\s\S]*?```json\n([\s\S]*?)```/.exec(DOC);
    expect(block).not.toBeNull();
    expect(validateTrajectoryLine(JSON.parse(block![1]))).toEqual([]);
  });
});
