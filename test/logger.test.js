'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLogger } = require('../src/logger');

function capture() {
  const lines = [];
  const sink = {};
  for (const name of ['debug', 'info', 'warn', 'error']) sink[name] = (line) => lines.push([name, line]);
  return { sink, lines };
}

test('messages below the level are dropped', () => {
  const { sink, lines } = capture();
  const logger = createLogger('warn', sink);
  logger.debug('a');
  logger.info('b');
  logger.warn('c');
  logger.error('d');
  assert.deepEqual(lines.map(([name]) => name), ['warn', 'error']);
  assert.match(lines[0][1], /^\d{4}-\d\d-\d\dT[\d:.]+Z WARN c$/);
});

test('default level is info', () => {
  const { sink, lines } = capture();
  const logger = createLogger(undefined, sink);
  logger.debug('a');
  logger.info('b');
  assert.equal(lines.length, 1);
});

test('unknown level is an error', () => {
  assert.throws(() => createLogger('loud'), { code: 'CONFIG', retryable: false });
});
