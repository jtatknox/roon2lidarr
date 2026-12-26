'use strict';

const SECRET_HEADERS = new Set(['x-api-key', 'authorization']);
const SNIPPET_LENGTH = 200;

function retryAfterMs(value) {
  if (value === null) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

// A proxy or a debug page can echo the request headers back, so secrets are
// removed from the body before it can reach an error message or err.data.
function redact(text, headers) {
  return Object.entries(headers).reduce((result, [name, value]) => {
    if (!SECRET_HEADERS.has(name.toLowerCase()) || !value) return result;
    return result.split(String(value)).join('***');
  }, text);
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

async function requestJson(url, { method = 'GET', headers = {}, body, timeoutMs = 30000 } = {}) {
  const { host, pathname } = new URL(url);
  const target = `${method} ${host}${pathname}`;

  const fail = (code, detail, { status = null, wait = null, data = null, retryable = true } = {}) => {
    const error = new Error(`${target}: ${detail}`);
    Object.assign(error, { code, status, retryAfterMs: wait, data, retryable });
    return error;
  };
  // The original error is not attached: fetch quotes invalid header values in its messages.
  const transportError = (cause, status) => {
    if (cause.name === 'TimeoutError') return fail('TIMEOUT', `no answer within ${timeoutMs} ms`, { status });
    const reason = cause.cause?.code;
    return fail('NETWORK', `request failed${reason ? ` (${reason})` : ''}`, { status });
  };

  let response;
  try {
    response = await globalThis.fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A followed 301/302 turns a POST into a GET, which would look like a successful write.
      redirect: method === 'GET' ? 'follow' : 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    throw transportError(cause, null);
  }

  const { status } = response;
  let text = '';
  try {
    text = await response.text();
  } catch (cause) {
    // For an error status, the status says more than the broken body.
    if (response.ok) throw transportError(cause, status);
  }

  if (response.ok && text.trim() === '') return { status, headers: response.headers, data: null };
  const parsed = parseJson(text);
  if (response.ok && parsed.ok) return { status, headers: response.headers, data: parsed.value };

  const safe = redact(text, headers);
  const snippet = safe.replace(/\s+/g, ' ').trim().slice(0, SNIPPET_LENGTH);
  const detail = `HTTP ${status}${snippet ? `: ${snippet}` : ''}`;
  if (response.ok) throw fail('BAD_JSON', `invalid JSON, ${detail}`, { status });
  throw fail('HTTP_STATUS', detail, {
    status,
    wait: retryAfterMs(response.headers.get('retry-after')),
    data: parseJson(safe).value,
    retryable: status === 408 || status === 429 || status >= 500,
  });
}

module.exports = { requestJson };
