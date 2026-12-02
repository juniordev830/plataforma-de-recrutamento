const { test } = require('node:test');
const assert = require('node:assert/strict');
const { requireSecureTransport } = require('../transport-security');

function invokeMiddleware({ mode, path = '/api/private', secure = false }) {
  const previousMode = process.env.NODE_ENV;
  process.env.NODE_ENV = mode;
  const headers = {};
  const response = {
    statusCode: 200,
    body: undefined,
    set(name, value) { headers[name.toLowerCase()] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let nextCalled = false;
  try {
    requireSecureTransport({ path, secure }, response, () => { nextCalled = true; });
    return { response, headers, nextCalled };
  } finally {
    if (previousMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousMode;
  }
}

test('production rejects requests that do not arrive over HTTPS', () => {
  const { response, nextCalled } = invokeMiddleware({ mode: 'production' });
  assert.equal(response.statusCode, 403);
  assert.equal(response.body.message, 'Conexões HTTPS são obrigatórias em produção.');
  assert.equal(nextCalled, false);
});

test('production accepts HTTPS from a trusted TLS-terminating proxy and sets HSTS', () => {
  const { response, headers, nextCalled } = invokeMiddleware({ mode: 'production', secure: true });
  assert.equal(response.statusCode, 200);
  assert.equal(headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
  assert.equal(nextCalled, true);
});

test('local development and the health probe remain available over loopback HTTP', () => {
  const development = invokeMiddleware({ mode: 'development' });
  assert.equal(development.nextCalled, true);
  const health = invokeMiddleware({ mode: 'production', path: '/api/health' });
  assert.equal(health.nextCalled, true);
});
