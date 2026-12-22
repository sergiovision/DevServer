// Feature: F-SEC-02
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveWsUrl } from './ws-url';

it('follows the page host unless a non-loopback URL is configured', () => {
  const lan = { protocol: 'http:', host: 'box.lan:3200' };
  const tls = { protocol: 'https:', host: 'dev.example' };
  assert.equal(resolveWsUrl(undefined, lan), 'ws://box.lan:3200/api/ws');
  assert.equal(resolveWsUrl('ws://localhost:3200/api/ws', tls), 'wss://dev.example/api/ws');
  assert.equal(resolveWsUrl('wss://ws.example/api/ws', tls), 'wss://ws.example/api/ws');
  assert.equal(resolveWsUrl('ws://localhost.example/api/ws', lan), 'ws://localhost.example/api/ws');
});
