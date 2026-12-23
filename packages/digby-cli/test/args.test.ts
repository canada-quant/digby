import { describe, it, expect } from 'vitest';
import { parseCommandLine, extractLocal, UsageError } from '../src/args';

describe('parseCommandLine', () => {
  it('defaults to help and parses version', () => {
    expect(parseCommandLine([]).kind).toBe('help');
    expect(parseCommandLine(['--help']).kind).toBe('help');
    expect(parseCommandLine(['help', 'code'])).toMatchObject({ kind: 'help', topic: 'code' });
    expect(parseCommandLine(['--version']).kind).toBe('version');
  });

  it('parses login flags', () => {
    expect(parseCommandLine(['login', '--url', 'digby.example.com', '--token', 'dgt_x'])).toMatchObject({ kind: 'login', url: 'digby.example.com', token: 'dgt_x' });
    expect(() => parseCommandLine(['login', 'extra'])).toThrow(UsageError);
    expect(() => parseCommandLine(['login', '--nope'])).toThrow(UsageError);
  });

  it('parses status / sessions with global flags', () => {
    expect(parseCommandLine(['status', '--json'])).toMatchObject({ kind: 'status', json: true });
    expect(parseCommandLine(['sessions'])).toMatchObject({ kind: 'sessions', limit: 20, localOnly: false });
    expect(parseCommandLine(['sessions', 'list', '--local', '--limit', '5', '--no-color'])).toMatchObject({ kind: 'sessions', limit: 5, localOnly: true, noColor: true });
    expect(() => parseCommandLine(['sessions', '--limit', '0'])).toThrow(/--limit/);
    expect(() => parseCommandLine(['sessions', 'frobnicate'])).toThrow(UsageError);
  });

  it('parses code: prompt words, mode, once, allow/deny lists', () => {
    const c = parseCommandLine(['code', 'fix', 'the', 'bug', '--mode', 'plan', '--allow', 'npm test*', '--allow', 'git *', '--deny', 'rm *', '-v']);
    expect(c).toMatchObject({ kind: 'code', prompt: 'fix the bug', mode: 'plan', allow: ['npm test*', 'git *'], deny: ['rm *'], verbose: true, once: false, local: false });
    expect(parseCommandLine(['code', '--once', 'hello'])).toMatchObject({ kind: 'code', once: true, prompt: 'hello' });
  });

  it('rejects malformed code invocations', () => {
    expect(() => parseCommandLine(['code', '--once'])).toThrow(/needs a prompt/);
    expect(() => parseCommandLine(['code', '--mode', 'yolo'])).toThrow(/--mode/);
    expect(() => parseCommandLine(['code', '--op-timeout', '9999'])).toThrow(/--op-timeout/);
    expect(() => parseCommandLine(['code', '--local', '--folder', 'f1'])).toThrow(/mutually exclusive/);
    expect(() => parseCommandLine(['code', '--resume', '../../x'])).toThrow(/--resume/);
  });

  it('--local takes an OPTIONAL path, never a prompt', () => {
    expect(parseCommandLine(['code', '--local'])).toMatchObject({ local: true });
    expect((parseCommandLine(['code', '--local']) as any).localPath).toBeUndefined();
    expect(parseCommandLine(['code', '--local', './app', 'fix it'])).toMatchObject({ local: true, localPath: './app', prompt: 'fix it' });
    expect(parseCommandLine(['code', '--local', 'fix it'])).toMatchObject({ local: true, prompt: 'fix it' });
    expect(parseCommandLine(['code', '--local=~/src/app', '--once', 'go'])).toMatchObject({ local: true, localPath: '~/src/app', once: true, prompt: 'go' });
    expect(parseCommandLine(['code', '--local', '/abs/path'])).toMatchObject({ localPath: '/abs/path' });
    expect(() => extractLocal(['--local='])).toThrow(UsageError);
  });

  it('sessions resume maps to code --resume with code flags', () => {
    expect(parseCommandLine(['sessions', 'resume', 'abcd1234', '--local', '.', 'continue'])).toMatchObject({ kind: 'code', resume: 'abcd1234', local: true, localPath: '.', prompt: 'continue' });
    expect(() => parseCommandLine(['sessions', 'resume'])).toThrow(UsageError);
  });

  it('rejects unknown commands', () => {
    expect(() => parseCommandLine(['deploy'])).toThrow(/unknown command/);
  });

  it('parses doctor [--fix], login --browser, and --profile across commands', () => {
    expect(parseCommandLine(['doctor'])).toMatchObject({ kind: 'doctor', fix: false });
    expect(parseCommandLine(['doctor', '--fix', '--profile', 'work', '--json'])).toMatchObject({ kind: 'doctor', fix: true, profile: 'work', json: true });
    expect(parseCommandLine(['login', '--browser', '--profile', 'work', '--url', 'https://d.test'])).toMatchObject({ kind: 'login', browser: true, profile: 'work', url: 'https://d.test' });
    expect(parseCommandLine(['status', '--profile', 'staging'])).toMatchObject({ kind: 'status', profile: 'staging' });
    expect(() => parseCommandLine(['doctor', '--profile', 'bad/name'])).toThrow(UsageError);
  });
});
