/**
 * AGT-4 test kit — fake drivers and capture helpers shared by the glm-loop
 * AGT-4 suites. Not a test file itself (no jest.mock here: mocks must be
 * hoisted inside each suite).
 */

/** Obviously fake test values — never realistic secrets. */
export const TEST_EMAIL = 'jo.test@example.test';
export const TEST_PASSWORD = 'hunter2-test';
export const TEST_OTP = '424242';
export const LOGIN_URL = 'https://login.example.test/signin';
export const LOGIN_ORIGIN = 'https://login.example.test';

export const toolTurn = (id: string, name: string, args: any, content = '') => ({
  content,
  tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
});

export interface FakeDriverOpts {
  kind: 'cloud' | 'local' | 'hosted';
  /** Content returned by get_content / navigate, by call order (last one repeats). */
  pages?: string[];
  url?: string;
  takeover?: boolean;
  credentials?: boolean;
  liveView?: boolean;
  /** Shared sequence log ("exec:<action>" entries). */
  seq?: string[];
}

export function mkDriver(o: FakeDriverOpts) {
  const pages = o.pages && o.pages.length ? o.pages : ['A page.'];
  let pageIdx = 0;
  const typed: Array<{ selector?: string; text?: string }> = [];
  const clicked: string[] = [];
  const driver: any = {
    kind: o.kind,
    isAvailable: jest.fn(async () => true),
    execute: jest.fn(async (a: any) => {
      o.seq?.push(`exec:${a.name}`);
      if (a.name === 'type') typed.push({ selector: a.selector, text: a.text });
      if (a.name === 'click') clicked.push(a.selector);
      const content = a.name === 'get_content' || a.name === 'navigate' || a.name === 'extract'
        ? pages[Math.min(pageIdx++, pages.length - 1)]
        : undefined;
      return { ok: true, driver: o.kind, action: a.name, url: o.url ?? LOGIN_URL, ...(content !== undefined ? { content } : {}) };
    }),
    close: jest.fn(async () => {}),
  };
  if (o.liveView !== false) driver.liveView = jest.fn(async () => ({ screenshotBase64: 'AAAA', mime: 'image/png', url: o.url ?? LOGIN_URL }));
  if (o.takeover) driver.takeoverCapable = () => true;
  if (o.credentials) driver.credentialFillCapable = () => true;
  if (o.kind === 'hosted') driver.interactionCapability = () => 'cdp';
  return { driver, typed, clicked };
}

export interface Captured {
  events: Array<{ t: string; d: any }>;
  seq: string[];
}

export function capture(): Captured & { sendEvent: (t: string, d: any) => void } {
  const events: Array<{ t: string; d: any }> = [];
  const seq: string[] = [];
  return {
    events,
    seq,
    sendEvent: (t: string, d: any) => {
      events.push({ t, d });
      seq.push(`event:${t}:${d?.action ?? ''}`);
    },
  };
}

/** Everything a value could leak through, as one string. */
export function leakSurface(parts: unknown[]): string {
  return parts.map((p) => {
    try { return typeof p === 'string' ? p : JSON.stringify(p); } catch { return String(p); }
  }).join('\n');
}

/** A fake, reversible stand-in for the stored-API-key helper (the real one needs config/database). */
export const fakeEncrypt = (s: string) => `ENC:${Buffer.from(s, 'utf8').toString('base64').split('').reverse().join('')}`;
export const fakeDecrypt = (c: string) => Buffer.from(c.slice(4).split('').reverse().join(''), 'base64').toString('utf8');

/** A minimal Express-ish response double. */
export function mkRes() {
  const res: any = { statusCode: 200, body: undefined as any };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
}
