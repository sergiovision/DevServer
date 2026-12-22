// Feature: F-SEC-01
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isCrossSite, isForgedRequest, isStaticAsset } from './request-guard';

const h = (init: Record<string, string>) => new Headers(init);
const HOST = { host: 'localhost:3200' };

describe('isCrossSite', () => {
  const cases: [string, Record<string, string>, boolean][] = [
    ['no browser headers (curl, worker)', {}, false],
    ['same-origin fetch', { 'sec-fetch-site': 'same-origin', origin: 'http://localhost:3200' }, false],
    ['typed into the address bar', { 'sec-fetch-site': 'none' }, false],
    ['another site', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }, true],
    ['another site, no Fetch Metadata', { origin: 'https://evil.example' }, true],
    ['cross-site without Origin', { 'sec-fetch-site': 'cross-site' }, true],
    ['another port on this machine', { 'sec-fetch-site': 'same-site', origin: 'http://localhost:8080' }, true],
    ['sandboxed frame', { origin: 'null' }, true],
    ['loopback under its other name', { 'sec-fetch-site': 'cross-site', origin: 'http://127.0.0.1:3200' }, false],
    ['our host as a prefix of another', { origin: 'http://localhost:3200.evil.example' }, true],
    ['behind a proxy', { origin: 'https://dev.example', 'x-forwarded-host': 'dev.example' }, false],
  ];
  for (const [name, headers, expected] of cases) {
    it(name, () => assert.equal(isCrossSite(h({ ...HOST, ...headers })), expected));
  }

  it('accepts the origins listed in DEVSERVER_ALLOWED_ORIGINS, and only those', () => {
    const allowed = 'https://a.example, https://b.example';
    assert.equal(isCrossSite(h({ ...HOST, origin: 'https://b.example' }), allowed), false);
    assert.equal(isCrossSite(h({ ...HOST, origin: 'https://c.example' }), allowed), true);
  });
});

describe('isForgedRequest', () => {
  const evil = h({ ...HOST, origin: 'https://evil.example' });

  it('guards every state-changing API call', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      assert.equal(isForgedRequest(method, '/api/tasks', evil), true);
    }
    assert.equal(isForgedRequest('GET', '/api/tasks', evil), false);
  });

  it('leaves self-authenticating endpoints open to other systems', () => {
    for (const path of ['/api/webhooks/abc', '/api/a2a', '/api/a2a/card']) {
      assert.equal(isForgedRequest('POST', path, evil), false);
    }
    assert.equal(isForgedRequest('POST', '/api/a2a-peers', evil), true);
  });
});

it('only real asset paths skip the admin gate', () => {
  for (const path of ['/icon.png', '/devserver-logo.png', '/snowleopard/controls/close-orb.svg']) {
    assert.equal(isStaticAsset(path), true, path);
  }
  for (const path of ['/tasks/116.x', '/tasks/116.png', '/repos/1.5', '/api/tasks/1.png', '/settings']) {
    assert.equal(isStaticAsset(path), false, path);
  }
});
