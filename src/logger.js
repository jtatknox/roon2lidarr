'use strict';

const LEVELS = ['debug', 'info', 'warn', 'error'];

function createLogger(level = 'info', sink = console) {
  const threshold = LEVELS.indexOf(level);
  if (threshold === -1) {
    const err = new Error(`Unknown log level; use one of ${LEVELS.join(', ')}`);
    err.code = 'CONFIG';
    err.retryable = false;
    throw err;
  }

  const logger = {};
  LEVELS.forEach((name, index) => {
    logger[name] = (message) => {
      if (index < threshold) return;
      sink[name](`${new Date().toISOString()} ${name.toUpperCase()} ${message}`);
    };
  });
  return logger;
}

module.exports = { createLogger };
