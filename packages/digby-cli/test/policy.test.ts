import { describe, it, expect } from 'vitest';
import {
  checkCommand,
  checkHardlineCommand,
  DEFAULT_DENY,
  expandAnsiCQuotes,
  hasAllowlistShellOperator,
  maskQuotedProse,
  peelCommandWrappers,
  stripInvisibleUnicode,
} from '../src/local/policy';

describe('digby-cli policy hardline & obfuscation guard', () => {
  it('blocks hardline catastrophic commands even with empty deny list and broad allowlist', () => {
    const wideOpen = { allow: ['*'], deny: [] };
    for (const cmd of [
      'rm -rf /',
      'rm -rf /etc',
      'rm -rf /usr/*',
      'rm -rf ~',
      'rm -rf ~root',
      'rm -rf ~root/*',
      'rm -rf ~alice',
      'rm -rf ~root/.',
      'rm -rf ~root/..',
      'rm -rf ~root/.*',
      'rm -rf ~/..',
      'rm -rf $HOME/.',
      'rm -rf $HOME',
      "$'\\x72\\x6d' -rf /",
      'r\\m -rf /var',
      'r\u200bm -rf /boot',
      'sudo -u root rm -rf /lib',
      'busybox rm -rf /',
      'timeout 5 nohup shutdown -h now',
      "sh -c 'mkfs.ext4 /dev/sda1'",
      "bash -c 'dd if=/dev/zero of=/dev/nvme0n1'",
      "env -S 'rm -rf /usr'",
      'cat /dev/zero > /dev/sda',
      ':(){ :|:& };:',
      'kill -1',
      'kill -9 -1',
      'echo pw | sudo -S id',
      'sudo --stdin whoami',
      'echo \u202ehi',
    ]) {
      const verdict = checkCommand(cmd, wideOpen);
      expect(verdict.ok, cmd).toBe(false);
      expect(checkHardlineCommand(cmd).blocked, cmd).toBe(true);
    }
  });

  it('allows benign commands, quoted prose, and workspace deletions', () => {
    const policy = { allow: [], deny: [...DEFAULT_DENY] };
    for (const cmd of [
      'git status',
      'npm test',
      'rm -rf ./dist',
      'rm -rf ~root/tmpfile',
      'rm -f ~/file',
      'echo "rm -rf / and > /dev/sda"',
      'git commit -m "avoid :(){ :|:& };: fork bombs"',
      'kill -1 12345',
      'command -v reboot',
    ]) {
      expect(checkCommand(cmd, policy), cmd).toEqual({ ok: true });
    }
  });

  it('blocks obfuscated deny-list bypasses (ANSI-C, backslash, wrapper, sh -c)', () => {
    const policy = { allow: [], deny: [...DEFAULT_DENY, 'rm *'] };
    expect(checkCommand("r\\m -rf src", policy).ok).toBe(false);
    expect(checkCommand("$'\\x72\\x6d' -rf src", policy).ok).toBe(false);
    expect(checkCommand("sh -c 'rm -rf src'", policy).ok).toBe(false);
    expect(checkCommand('env FOO=1 sudo ls', policy).ok).toBe(false);
  });

  it('blocks compound operators and bash array-subscript re-expansion against allowlists', () => {
    const policy = { allow: ['git *', 'test *', 'printf *'], deny: [...DEFAULT_DENY] };
    expect(checkCommand('git status', policy)).toEqual({ ok: true });
    expect(checkCommand('git status $(id)', policy).ok).toBe(false);
    expect(checkCommand('git status `id`', policy).ok).toBe(false);
    expect(checkCommand("test -v 'a[$(id)]'", policy).ok).toBe(false);
    expect(checkCommand("printf -v 'a[$(id)]' 1", policy).ok).toBe(false);
    expect(hasAllowlistShellOperator("grep -E 'a|b' file.txt")).toBe(false);
  });

  it('exports normalizer primitives cleanly with zero runtime dependencies', () => {
    expect(expandAnsiCQuotes("$'\\x6c\\x73'")).toBe("'ls'");
    expect(stripInvisibleUnicode('g\u200bit')).toBe('git');
    expect(peelCommandWrappers('timeout 10 env A=1 git status')).toEqual(['git', 'status']);
    expect(maskQuotedProse('echo "hi > /dev/sda"')).toBe('echo "             "');
  });
});
