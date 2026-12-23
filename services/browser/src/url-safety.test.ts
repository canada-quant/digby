import * as assert from 'assert';
import { test } from 'node:test';
import {
  assertSafeBrowserUrl,
  checkBrowserUrlSync,
  checkUrlParserDifferential,
  expandIpv6Groups,
  formatExpandedIpv6,
  isBlockedIpAddress,
  UnsafeBrowserUrlError,
  type DnsResolver,
} from './url-safety';

test('rejects WHATWG parser differentials (backslash in authority, C0 controls, IDNA dots, userinfo, percent-encoded host)', () => {
  for (const bad of [
    'http://127.0.0.1\\@example.com/',
    'https://example.com\\@169.254.169.254/',
    'http://example.com\t/path',
    'http://exam\r\nple.com/',
    'http://example.com/\x00null',
    'http://169.254.169.254\u3002/',
    'http://localhost\uFF0E/',
    'http://example\uFF61com/',
    'http://user:pass@example.com/',
    'http://127.0.0.%31/',
    'http:///example.com/',
    'http:example.com',
    'javascript:alert(1)',
    'file:///etc/passwd',
  ]) {
    assert.ok(checkUrlParserDifferential(bad), `expected differential block: ${JSON.stringify(bad)}`);
    assert.ok(checkBrowserUrlSync(bad), `expected sync block: ${JSON.stringify(bad)}`);
  }
});

test('expands full 8-group IPv6 addresses including embedded IPv4 tails', () => {
  const loop = expandIpv6Groups('::1');
  assert.ok(loop);
  assert.strictEqual(formatExpandedIpv6(loop), '0000:0000:0000:0000:0000:0000:0000:0001');

  const mapped = expandIpv6Groups('[::ffff:169.254.169.254]');
  assert.ok(mapped);
  assert.strictEqual(formatExpandedIpv6(mapped), '0000:0000:0000:0000:0000:ffff:a9fe:a9fe');

  const nat64 = expandIpv6Groups('64:ff9b::127.0.0.1');
  assert.ok(nat64);
  assert.strictEqual(formatExpandedIpv6(nat64), '0064:ff9b:0000:0000:0000:0000:7f00:0001');

  assert.strictEqual(expandIpv6Groups('1::2::3'), null);
  assert.strictEqual(expandIpv6Groups('not-an-ip'), null);
});

test('blocks loopback, RFC1918, CGNAT, link-local, IMDS, NAT64, 6to4, Teredo, ULA, and multicast IPv4/IPv6', () => {
  for (const badIp of [
    '0.0.0.0',
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '100.64.0.1',
    '100.100.100.200',
    '100.127.255.255',
    '169.254.169.254',
    '169.254.170.2',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:0:10.0.0.1',
    '::169.254.169.254',
    '64:ff9b::169.254.169.254',
    '64:ff9b:1::10.0.0.1',
    '2002:7f00:0001::',
    '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'fec0::1',
    'ff02::1',
  ]) {
    assert.ok(isBlockedIpAddress(badIp), `expected blocked IP: ${badIp}`);
  }

  for (const goodIp of [
    '93.184.216.34',
    '1.1.1.1',
    '8.8.8.8',
    '2606:2800:220:1:248:1893:25c8:1946',
    '2001:4860:4860::8888',
  ]) {
    assert.strictEqual(isBlockedIpAddress(goodIp), null, `expected public IP allowed: ${goodIp}`);
  }

  // Also check literal URL forms (incl. decimal/hex IPv4 canonicalized by WHATWG URL)
  assert.ok(checkBrowserUrlSync('http://2130706433/')); // 127.0.0.1
  assert.ok(checkBrowserUrlSync('http://0x7f000001/')); // 127.0.0.1
  assert.ok(checkBrowserUrlSync('http://[fd00:ec2::254]/latest/meta-data/'));
  assert.ok(checkBrowserUrlSync('http://[64:ff9b::169.254.169.254]/'));
  assert.ok(checkBrowserUrlSync('http://[2002:a9fe:a9fe::1]/'));
  assert.ok(checkBrowserUrlSync('http://[2001::1]/'));
  assert.strictEqual(checkBrowserUrlSync('https://93.184.216.34/'), null);
  assert.strictEqual(checkBrowserUrlSync('https://[2606:2800:220:1:248:1893:25c8:1946]/'), null);
});

test('assertSafeBrowserUrl verifies all resolved A/AAAA DNS records are public and fails closed on private/mixed/error', async () => {
  const publicResolver: DnsResolver = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ];
  const ok = await assertSafeBrowserUrl('https://example.com/docs', { resolver: publicResolver });
  assert.strictEqual(ok.hostname, 'example.com');
  assert.deepStrictEqual(ok.resolvedAddresses, ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']);

  // Mixed public + private A/AAAA must fail closed (DNS rebinding / dual-homed host)
  const mixedResolver: DnsResolver = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '10.0.0.5', family: 4 },
  ];
  await assert.rejects(
    () => assertSafeBrowserUrl('https://rebind.example/', { resolver: mixedResolver }),
    (err: unknown) => err instanceof UnsafeBrowserUrlError && /10\.0\.0\.5/.test(err.reason),
  );

  // Private IPv6 IMDS answer must fail closed
  const imdsV6Resolver: DnsResolver = async () => [{ address: 'fd00:ec2::254', family: 6 }];
  await assert.rejects(
    () => assertSafeBrowserUrl('https://rebind-v6.example/', { resolver: imdsV6Resolver }),
    (err: unknown) => err instanceof UnsafeBrowserUrlError && /fd00:ec2::254/.test(err.reason),
  );

  // DNS lookup error must fail closed
  const failResolver: DnsResolver = async () => {
    const e: any = new Error('getaddrinfo ENOTFOUND');
    e.code = 'ENOTFOUND';
    throw e;
  };
  await assert.rejects(
    () => assertSafeBrowserUrl('https://nonexistent.example/', { resolver: failResolver }),
    (err: unknown) => err instanceof UnsafeBrowserUrlError && /DNS resolution failed/.test(err.reason),
  );

  // Empty DNS answer must fail closed
  await assert.rejects(
    () => assertSafeBrowserUrl('https://empty.example/', { resolver: async () => [] }),
    (err: unknown) => err instanceof UnsafeBrowserUrlError && /no addresses/.test(err.reason),
  );
});

test('checkBrowserUrlSync blocks single-label Docker/K8s service names and compose hosts', () => {
  for (const internalUrl of [
    'http://backend:4001/api/health',
    'http://frontend:3000/',
    'http://caddy:8080/',
    'http://relay:4002/',
    'http://worker:4001/',
    'http://migrate/',
    'http://intranet/admin',
    'https://custom-svc:8443/secret',
  ]) {
    const reason = checkBrowserUrlSync(internalUrl);
    assert.ok(reason, `expected single-label host to be blocked: ${internalUrl}`);
  }
  assert.strictEqual(checkBrowserUrlSync('https://example.com/path'), null);
  assert.strictEqual(checkBrowserUrlSync('https://[2606:2800:220:1:248:1893:25c8:1946]/'), null);
  assert.strictEqual(checkBrowserUrlSync('https://93.184.216.34/'), null);
});
