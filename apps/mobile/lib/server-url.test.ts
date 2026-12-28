/// <reference types="node" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SERVER_URL, displayHost, isDefaultServer, isDigbyCloudServer, normalizeServerUrl } from './server-url';

const prod = { dev: false };
const dev = { dev: true };

test('https origins are accepted and normalized', () => {
  assert.deepEqual(normalizeServerUrl('https://digby.example.com/', prod), { ok: true, url: 'https://digby.example.com', host: 'digby.example.com' });
  assert.deepEqual(normalizeServerUrl('  HTTPS://Digby.Example.com:8443  ', prod), { ok: true, url: 'https://digby.example.com:8443', host: 'digby.example.com:8443' });
  // A bare host means https; the default port is dropped; a trailing /api is the client's job.
  assert.deepEqual(normalizeServerUrl('digby.example.com:443/api/', prod), { ok: true, url: 'https://digby.example.com', host: 'digby.example.com' });
  // A sub-path deployment keeps its prefix.
  assert.equal((normalizeServerUrl('https://example.com/digby/', prod) as any).url, 'https://example.com/digby');
});

test('plain http is refused for anything but loopback', () => {
  assert.deepEqual(normalizeServerUrl('http://digby.example.com', prod), { ok: false, error: 'https_only' });
  assert.deepEqual(normalizeServerUrl('http://digby.example.com', dev), { ok: false, error: 'https_only' });
  assert.deepEqual(normalizeServerUrl('http://192.168.1.20:4000', dev), { ok: false, error: 'https_only' });
  assert.deepEqual(normalizeServerUrl('ftp://digby.example.com', prod), { ok: false, error: 'https_only' });
});

test('http://localhost works only in a development build', () => {
  for (const host of ['localhost:4000', '127.0.0.1:4000', '10.0.2.2:4000', '[::1]:4000']) {
    assert.equal(normalizeServerUrl(`http://${host}`, dev).ok, true, host);
    assert.deepEqual(normalizeServerUrl(`http://${host}`, prod), { ok: false, error: 'localhost_dev_only' }, host);
  }
});

test('credentials, queries, fragments and junk are refused', () => {
  assert.deepEqual(normalizeServerUrl('https://user:pw@digby.example.com', prod), { ok: false, error: 'credentials' });
  assert.deepEqual(normalizeServerUrl('https://digby.example.com/?next=evil', prod), { ok: false, error: 'invalid' });
  assert.deepEqual(normalizeServerUrl('https://digby.example.com/#x', prod), { ok: false, error: 'invalid' });
  assert.deepEqual(normalizeServerUrl('', prod), { ok: false, error: 'invalid' });
  assert.deepEqual(normalizeServerUrl('https://', prod), { ok: false, error: 'invalid' });
  assert.deepEqual(normalizeServerUrl('https://exa mple.com', prod), { ok: false, error: 'invalid' });
  assert.deepEqual(normalizeServerUrl('https://-bad-.com', prod), { ok: false, error: 'invalid' });
  assert.deepEqual(normalizeServerUrl('https://example.com:99999', prod), { ok: false, error: 'invalid' });
  assert.deepEqual(normalizeServerUrl('javascript:alert(1)', prod), { ok: false, error: 'invalid' });
});

test('display helpers', () => {
  assert.equal(displayHost('https://digby.example.com:8443/digby'), 'digby.example.com:8443');
  assert.equal(isDefaultServer(DEFAULT_SERVER_URL), true);
  assert.equal(isDefaultServer('https://digby.ai/'), true);
  assert.equal(isDefaultServer('https://digby.example.com'), false);
});

test('isDigbyCloudServer identifies digby.ai and subdomains and fails closed on invalid input', () => {
  assert.equal(isDigbyCloudServer('https://digby.ai'), true);
  assert.equal(isDigbyCloudServer('https://DIGBY.AI/'), true);
  assert.equal(isDigbyCloudServer('https://api.digby.ai'), true);
  assert.equal(isDigbyCloudServer('https://digby.example.com'), false);
  assert.equal(isDigbyCloudServer('https://notdigby.ai'), false);
  assert.equal(isDigbyCloudServer('http://localhost:4000'), false);
  assert.equal(isDigbyCloudServer('not-a-url'), true);
});
