import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  CHARS_PER_TOKEN_FLOOR,
  DEDUP_TOOL_RESULT_PREFIX,
  SPILL_POINTER_LABEL,
  UNREAD_EXCERPT_EDGE_CHARS,
  dedupIdenticalToolResults,
  effectiveContextChars,
  ensureOwnedPrivateDir,
  extractSpillPointers,
  formatHeadTailSpillPreview,
  hasSpillPointer,
  sanitizeForSpill,
  spillToolOutput,
  stripAnsi,
  unreadExcerptStub,
  writeSpillFileExclusive,
} from './tool-spillover';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w3b-spill-'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('tool-spillover — symlink-safe private dir & exclusive file writes', () => {
  it('ensureOwnedPrivateDir creates a 0o700 real directory and tightens loose permissions', () => {
    const dir = path.join(tmpRoot, 'nested', 'spill');
    const resolved = ensureOwnedPrivateDir(dir);
    expect(fs.lstatSync(resolved).isDirectory()).toBe(true);
    expect(fs.lstatSync(resolved).mode & 0o777).toBe(0o700);

    // Loosen permissions and verify ensureOwnedPrivateDir tightens them back to 0o700
    fs.chmodSync(resolved, 0o755);
    ensureOwnedPrivateDir(resolved);
    expect(fs.lstatSync(resolved).mode & 0o777).toBe(0o700);
  });

  it('ensureOwnedPrivateDir refuses a pre-planted symlink to another directory', () => {
    const realTarget = path.join(tmpRoot, 'real-target');
    fs.mkdirSync(realTarget, { mode: 0o700 });
    const linkDir = path.join(tmpRoot, 'symlink-spill');
    fs.symlinkSync(realTarget, linkDir);

    expect(() => ensureOwnedPrivateDir(linkDir)).toThrow(/not a real directory|symlink/i);
  });

  it('writeSpillFileExclusive writes 0o600 content-hashed ANSI-stripped secret-redacted files and deduplicates identical content', () => {
    const spillDir = path.join(tmpRoot, 'spills');
    const fakeGh = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'].join('');
    const raw = `\x1b[31mFAIL src/app.test.ts\x1b[0m\nAuthorization token: ${fakeGh}\nhttps://alice:s3cretPW@example.test/repo\n`;

    const first = writeSpillFileExclusive(spillDir, raw, { prefix: 'run_command' });
    expect(first.reused).toBe(false);
    expect(first.redacted).toBe(true);
    expect(path.basename(first.path)).toMatch(/^run_command-[0-9a-f]{24}\.txt$/);
    expect(fs.lstatSync(first.path).mode & 0o777).toBe(0o600);

    const onDisk = fs.readFileSync(first.path, 'utf8');
    expect(onDisk).not.toContain('\x1b[');
    expect(onDisk).not.toContain(fakeGh);
    expect(onDisk).not.toContain('s3cretPW');
    expect(onDisk).toContain('FAIL src/app.test.ts');

    // Second write of identical content reuses the verified content-addressed file
    const second = writeSpillFileExclusive(spillDir, raw, { prefix: 'run_command' });
    expect(second.reused).toBe(true);
    expect(second.path).toBe(first.path);
    expect(second.sha256).toBe(first.sha256);
  });

  it('writeSpillFileExclusive refuses a pre-planted symlink at the target filename', () => {
    const spillDir = path.join(tmpRoot, 'spills');
    ensureOwnedPrivateDir(spillDir);
    const victim = path.join(tmpRoot, 'victim.txt');
    fs.writeFileSync(victim, 'DO NOT OVERWRITE');

    const content = 'deterministic spill body\n';
    const probe = writeSpillFileExclusive(path.join(tmpRoot, 'probe'), content, { prefix: 'test' });
    const targetName = path.basename(probe.path);
    const planted = path.join(spillDir, targetName);
    fs.symlinkSync(victim, planted);

    expect(() => writeSpillFileExclusive(spillDir, content, { prefix: 'test' })).toThrow(/symlink/i);
    expect(fs.readFileSync(victim, 'utf8')).toBe('DO NOT OVERWRITE');
  });

  it('stripAnsi and sanitizeForSpill remove escape codes and NUL bytes cleanly', () => {
    expect(stripAnsi('\x1b[32mPASS\x1b[0m \x1b]0;title\x07ok')).toBe('PASS ok');
    const res = sanitizeForSpill('hello\u0000\x1b[1mworld\x1b[0m');
    expect(res.text).toBe('helloworld');
    expect(res.redacted).toBe(false);
  });
});

describe('tool-spillover — 40% head / 60% tail preview, dedup, unread excerpt & token floor', () => {
  it('formatHeadTailSpillPreview retains 40% head and 60% tail with exact spillPath pointer', () => {
    const headChunk = 'H'.repeat(4_000);
    const midChunk = 'M'.repeat(6_000);
    const tailChunk = 'T'.repeat(4_000) + 'FINAL_STDERR_FAILURE_LINE';
    const full = headChunk + midChunk + tailChunk;
    const spillPath = '/tmp/spill/run-1234.txt';

    const preview = formatHeadTailSpillPreview(full, 2_000, spillPath);
    expect(preview.length).toBeLessThanOrEqual(2_000);
    expect(preview).toContain(`${SPILL_POINTER_LABEL} ${spillPath}`);
    expect(preview).toContain('read_file');
    expect(preview.endsWith('FINAL_STDERR_FAILURE_LINE')).toBe(true);
    expect(hasSpillPointer(preview)).toBe(true);

    const [beforeMarker, afterMarker] = preview.split('... [TOOL OUTPUT TRUNCATED');
    const tailPart = afterMarker.split('] ...\n\n')[1];
    // Strictly more tail than head (~40% head / ~60% tail)
    const ratio = beforeMarker.trim().length / (beforeMarker.trim().length + tailPart.length);
    expect(ratio).toBeGreaterThan(0.37);
    expect(ratio).toBeLessThan(0.43);

    expect(extractSpillPointers([preview])).toEqual([spillPath]);
  });

  it('formatHeadTailSpillPreview returns short text unchanged and respects UTF-16 surrogate pairs', () => {
    expect(formatHeadTailSpillPreview('short text', 500, '/tmp/a.txt')).toBe('short text');
    const emojis = '🚀'.repeat(1_500);
    const preview = formatHeadTailSpillPreview(emojis, 600, '/tmp/emoji.txt');
    // Must not produce lone surrogates
    for (let i = 0; i < preview.length; i++) {
      const code = preview.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = preview.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i++;
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
      }
    }
  });

  it('spillToolOutput writes to disk and returns a 40/60 preview pointing to the written file', () => {
    const spillDir = path.join(tmpRoot, 'out');
    const big = `START\n${'line\n'.repeat(1_200)}END_ERROR: exit code 1`;
    const res = spillToolOutput(big, { spillDir, maxInlineChars: 900, prefix: 'pytest' });
    expect(res.spilled).toBe(true);
    expect(res.spillPath).toBeDefined();
    expect(fs.existsSync(res.spillPath!)).toBe(true);
    expect(res.content).toContain(res.spillPath!);
    expect(res.content).toContain('END_ERROR: exit code 1');
    expect(fs.readFileSync(res.spillPath!, 'utf8')).toContain('END_ERROR: exit code 1');
  });

  it('dedupIdenticalToolResults keeps the newest copy verbatim and replaces older exact duplicates losslessly', () => {
    const dupBody = 'IDENTICAL_OUTPUT '.repeat(40); // 680 chars
    const uniqueBody = 'UNIQUE_OUTPUT '.repeat(40);
    const msgs = [
      { role: 'system', content: 'sys' },
      { role: 'tool', tool_call_id: 'c1', content: dupBody },
      { role: 'tool', tool_call_id: 'c2', content: uniqueBody },
      { role: 'tool', tool_call_id: 'c3', content: dupBody },
      { role: 'tool', tool_call_id: 'c4', content: dupBody },
    ];
    const res = dedupIdenticalToolResults(msgs);
    expect(res.deduplicated).toBe(2);
    expect(res.deduplicatedIds).toEqual(['c1', 'c3']);
    expect(res.freedChars).toBeGreaterThan(1_000);
    // Newest copy stays verbatim; older duplicates point at c4
    expect(res.messages[4].content).toBe(dupBody);
    expect(res.messages[2].content).toBe(uniqueBody);
    expect(String(res.messages[1].content).startsWith(DEDUP_TOOL_RESULT_PREFIX)).toBe(true);
    expect(String(res.messages[1].content)).toContain('c4');
    expect(String(res.messages[3].content)).toContain('c4');
    // Original input array untouched
    expect(msgs[1].content).toBe(dupBody);
    // Idempotent on second pass
    expect(dedupIdenticalToolResults(res.messages).deduplicated).toBe(0);
  });

  it('unreadExcerptStub keeps 600-char head + 600-char tail + spill pointer', () => {
    const head = 'A'.repeat(UNREAD_EXCERPT_EDGE_CHARS);
    const mid = 'B'.repeat(2_000);
    const tail = 'C'.repeat(UNREAD_EXCERPT_EDGE_CHARS);
    const stub = unreadExcerptStub(head + mid + tail, '/tmp/spill/u1.txt', { toolName: 'run_command' });
    expect(stub).toContain('[run_command]');
    expect(stub).toContain(head);
    expect(stub).toContain(tail);
    expect(stub).not.toContain('B'.repeat(50));
    expect(stub).toContain(`${SPILL_POINTER_LABEL} /tmp/spill/u1.txt`);
    expect(unreadExcerptStub('small body', '/tmp/spill/u2.txt')).toBe('small body');
  });

  it('effectiveContextChars floors rough char estimates at lastRealPromptTokens * 4 (protects CJK/code drift)', () => {
    // CJK text: 10,000 chars can bill ~12,000 tokens -> 48,000 effective chars
    expect(effectiveContextChars(10_000, 12_000)).toBe(12_000 * CHARS_PER_TOKEN_FLOOR);
    // Normal ASCII where char estimate is already higher
    expect(effectiveContextChars(80_000, 15_000)).toBe(80_000);
    // Missing/invalid token readings fall back to charEstimate
    expect(effectiveContextChars(25_000, null)).toBe(25_000);
    expect(effectiveContextChars(25_000, undefined)).toBe(25_000);
    expect(effectiveContextChars(25_000, 0)).toBe(25_000);
    expect(effectiveContextChars(-10, -5)).toBe(0);
  });
});
