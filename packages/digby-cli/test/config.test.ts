import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  configDir, configPath, loadConfig, saveConfig, configMode, modeTooOpen, resolveCredentials, normalizeUrl, maskToken,
  resolveProfileConfig, withProfileUpdate, removeProfileToken, listProfiles, validateProfileName,
} from '../src/config';

const posix = process.platform !== 'win32';
let tmp: string;
beforeEach(async () => { tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'digby-cli-config-')); });
afterEach(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });

describe('config location', () => {
  it('uses XDG_CONFIG_HOME, else ~/.config, else %APPDATA% on Windows, DIGBY_CONFIG_DIR wins', () => {
    expect(configPath({ env: {}, platform: 'linux', home: '/home/a' })).toBe(path.join('/home/a', '.config', 'digby', 'config.json'));
    expect(configDir({ env: { XDG_CONFIG_HOME: '/x/cfg' }, platform: 'darwin', home: '/Users/a' })).toBe(path.join('/x/cfg', 'digby'));
    expect(configDir({ env: { XDG_CONFIG_HOME: 'relative' }, platform: 'linux', home: '/home/a' })).toBe(path.join('/home/a', '.config', 'digby'));
    expect(configDir({ env: { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, platform: 'win32', home: 'C:\\Users\\a' })).toBe(path.join('C:\\Users\\a\\AppData\\Roaming', 'digby'));
    expect(configDir({ env: { DIGBY_CONFIG_DIR: '/opt/digby' }, platform: 'linux', home: '/home/a' })).toBe(path.resolve('/opt/digby'));
  });
});

describe('saveConfig / loadConfig', () => {
  it.runIf(posix)('writes the file 0600 inside a 0700 directory, even under a permissive umask', async () => {
    const file = path.join(tmp, 'nested', 'digby', 'config.json');
    const old = process.umask(0o000);
    try {
      await saveConfig({ url: 'https://d.example', token: 'dgt_secret' }, file);
    } finally {
      process.umask(old);
    }
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fsp.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect(await configMode(file)).toBe(0o600);
    expect(modeTooOpen(await configMode(file))).toBe(false);
  });

  it.runIf(posix)('re-tightens a file that was left world-readable', async () => {
    const file = path.join(tmp, 'config.json');
    await fsp.writeFile(file, '{}', { mode: 0o644 });
    await fsp.chmod(file, 0o644);
    expect(modeTooOpen(await configMode(file))).toBe(true);
    await saveConfig({ token: 'dgt_x' }, file);
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
  });

  it('round-trips, leaves no temp files, and treats a missing file as empty', async () => {
    const file = path.join(tmp, 'config.json');
    expect(await loadConfig(file)).toEqual({});
    await saveConfig({ url: 'https://d.example', token: 'dgt_t', local: { deny: ['rm *'], opTimeoutSec: 60 } }, file);
    expect(await loadConfig(file)).toEqual({ url: 'https://d.example', token: 'dgt_t', local: { deny: ['rm *'], opTimeoutSec: 60 } });
    expect((await fsp.readdir(tmp)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('rejects a corrupt file with an actionable message', async () => {
    const file = path.join(tmp, 'config.json');
    await fsp.writeFile(file, '{nope');
    await expect(loadConfig(file)).rejects.toThrow(/not valid JSON/);
  });
});

describe('credentials', () => {
  it('DIGBY_URL / DIGBY_TOKEN override the file', () => {
    const c = resolveCredentials({ url: 'https://file', token: 'dgt_file' }, { DIGBY_URL: 'https://env', DIGBY_TOKEN: 'dgt_env' });
    expect(c).toEqual({ url: 'https://env', token: 'dgt_env', urlSource: 'env', tokenSource: 'env' });
    expect(resolveCredentials({ url: 'https://file' }, {})).toEqual({ url: 'https://file', token: null, urlSource: 'config', tokenSource: 'none' });
  });

  it('normalizes instance URLs and masks tokens', () => {
    expect(normalizeUrl('digby.example.com')).toBe('https://digby.example.com');
    expect(normalizeUrl('http://localhost:4000/')).toBe('http://localhost:4000');
    expect(normalizeUrl('https://d.example/api/digby/platform/code')).toBe('https://d.example');
    expect(normalizeUrl('https://d.example/sub/path/')).toBe('https://d.example/sub/path');
    expect(() => normalizeUrl('  ')).toThrow();
    expect(maskToken('dgt_abcdefghijklmnopqrstuvwxyz')).toBe('dgt_abcd…wxyz');
    expect(maskToken(null)).toBe('(none)');
  });

  it('supports isolated named profiles with default fallback and DIGBY_PROFILE env selection', async () => {
    const file = path.join(tmp, 'profiles.json');
    const defaultTok = ['dgt', 'def', '1111'].join('_');
    const workTok = ['dgt', 'work', '2222'].join('_');
    const stageTok = ['dgt', 'stage', '3333'].join('_');
    let cfg = withProfileUpdate({ url: 'https://default.test', token: defaultTok }, 'work', {
      url: 'https://work.test',
      token: workTok,
    });
    cfg = withProfileUpdate(cfg, 'staging', { url: 'https://staging.test', token: stageTok });
    await saveConfig(cfg, file);
    const loaded = await loadConfig(file);

    expect(resolveCredentials(loaded, {})).toEqual({
      url: 'https://default.test', token: defaultTok, urlSource: 'config', tokenSource: 'config',
    });
    expect(resolveCredentials(loaded, {}, 'work')).toEqual({
      url: 'https://work.test', token: workTok, urlSource: 'config', tokenSource: 'config', profile: 'work',
    });
    expect(resolveCredentials(loaded, { DIGBY_PROFILE: 'staging' })).toEqual({
      url: 'https://staging.test', token: stageTok, urlSource: 'config', tokenSource: 'config', profile: 'staging',
    });
    // Missing explicit named profile never leaks default token
    expect(resolveCredentials(loaded, {}, 'missing')).toEqual({
      url: null, token: null, urlSource: 'none', tokenSource: 'none', profile: 'missing',
    });
    expect(listProfiles(loaded).map((p) => p.name)).toEqual(['default', 'work', 'staging']);
    expect(resolveProfileConfig(loaded, 'work').url).toBe('https://work.test');
    const { next, removed } = removeProfileToken(loaded, 'work');
    expect(removed).toBe(true);
    expect(next.profiles?.work?.token).toBeUndefined();
    expect(next.token).toBe(defaultTok);
    expect(() => validateProfileName('../evil')).toThrow(/invalid profile name/);
  });
});
