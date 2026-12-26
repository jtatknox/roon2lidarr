'use strict';

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { requestJson } = require('../src/http');

const realFetch = globalThis.fetch;
let server;
let base;
let handler;

before(async () => {
  server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function reply(status, body = '', headers = {}) {
  handler = (req, res) => res.writeHead(status, headers).end(body);
}

const failure = (url, options) => requestJson(url, options).then(
  () => assert.fail('expected an error'),
  (error) => error,
);

test('sends and receives JSON', async () => {
  let seen;
  handler = (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen = { method: req.method, type: req.headers['content-type'], body };
      res.writeHead(201).end('{"id":5}');
    });
  };
  const response = await requestJson(`${base}/a`, { method: 'POST', body: { x: 1 } });
  assert.equal(response.status, 201);
  assert.deepEqual(response.data, { id: 5 });
  assert.deepEqual(seen, { method: 'POST', type: 'application/json', body: '{"x":1}' });
});

test('an empty 2xx body gives null', async () => {
  reply(202);
  assert.equal((await requestJson(base)).data, null);
});

test('503 with Retry-After in seconds', async () => {
  reply(503, '{"error":"busy"}', { 'Retry-After': '1' });
  const error = await failure(`${base}/ws/2/x?query=secretquery`);
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'HTTP_STATUS');
  assert.equal(error.status, 503);
  assert.equal(error.retryAfterMs, 1000);
  assert.equal(error.retryable, true);
  assert.deepEqual(error.data, { error: 'busy' });
  assert.match(error.message, /^GET 127\.0\.0\.1:\d+\/ws\/2\/x: HTTP 503: \{"error":"busy"\}$/);
});

test('Retry-After as a date, missing and unreadable', async () => {
  reply(503, '', { 'Retry-After': new Date(Date.now() + 60000).toUTCString() });
  const wait = (await failure(base)).retryAfterMs;
  assert.ok(wait > 50000 && wait <= 60000);
  reply(503);
  assert.equal((await failure(base)).retryAfterMs, null);
  reply(503, '', { 'Retry-After': 'soon' });
  assert.equal((await failure(base)).retryAfterMs, null);
});

test('which statuses are retryable', async () => {
  for (const [status, retryable] of [[400, false], [401, false], [404, false], [408, true], [429, true], [500, true]]) {
    reply(status);
    assert.equal((await failure(base)).retryable, retryable, String(status));
  }
});

test('an HTML error page is HTTP_STATUS, cut to 200 characters', async () => {
  reply(502, `<html>${'x'.repeat(1000)}</html>`);
  const error = await failure(base);
  assert.equal(error.code, 'HTTP_STATUS');
  assert.equal(error.data, null);
  assert.equal(error.message.split('HTTP 502: ')[1].length, 200);
});

test('invalid JSON on 2xx is BAD_JSON and retryable', async () => {
  reply(200, '<html>login</html>');
  const error = await failure(base);
  assert.equal(error.code, 'BAD_JSON');
  assert.equal(error.status, 200);
  assert.equal(error.retryable, true);
});

test('timeout', async () => {
  handler = () => {};
  const error = await failure(base, { timeoutMs: 20 });
  assert.equal(error.code, 'TIMEOUT');
  assert.equal(error.retryable, true);
});

test('timeout while the body is read', async () => {
  handler = (req, res) => res.writeHead(200).write('{');
  assert.equal((await failure(base, { timeoutMs: 50 })).code, 'TIMEOUT');
});

test('network failure', async () => {
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); };
  const error = await failure(base);
  assert.equal(error.code, 'NETWORK');
  assert.equal(error.retryable, true);
  assert.match(error.message, /ECONNREFUSED/);
});

test('a redirected POST is not followed', async () => {
  reply(302, '', { Location: '/elsewhere' });
  assert.equal((await failure(base, { method: 'POST', body: {} })).status, 302);
});

test('secret headers never appear in errors', async () => {
  const headers = { 'X-Api-Key': 'topsecret' };
  reply(500, '{"echo":"topsecret"}');
  const echoed = await failure(base, { headers });
  assert.doesNotMatch(echoed.message + JSON.stringify(echoed.data), /topsecret/);
  const invalid = await failure(base, { headers: { 'X-Api-Key': 'topsecret\nmore' } });
  assert.doesNotMatch(`${invalid.message}${invalid.cause}`, /topsecret/);
});
