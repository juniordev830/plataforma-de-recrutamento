const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readBearerToken } = require('../bearer-auth');

test('extracts exactly one Bearer value without interpreting the JWT', () => {
  assert.equal(readBearerToken(['Accept', 'application/json', 'aUtHoRiZaTiOn', 'Bearer fixture.value']), 'fixture.value');
});

test('returns no credential for input outside the parser contract', () => {
  for (const input of [[], ['Authorization', 'Basic fixture'], ['Authorization', 'Bearer '],
    ['Authorization', 'Bearer invalid whitespace'], ['Authorization', 'Bearer ' + 'a'.repeat(8186)]]) {
    assert.equal(readBearerToken(input), null);
  }
});

test('returns no credential when the parser receives multiple values', () => {
  const fields = ['Authorization', 'Bearer fixture-one', 'authorization', 'Bearer fixture-two'];
  assert.equal(readBearerToken(fields), null);
});

test('accepts case-insensitive Bearer schemes and multiple spaces', () => {
  for (const value of ['bearer fixture.value', 'BEARER  fixture.value', 'BeArEr   fixture.value']) {
    assert.equal(readBearerToken(['Authorization', value]), 'fixture.value');
  }
  for (const value of ['Bearer\tfixture.value', 'Bearer fixture.value,other',
    'Bearer fixture.value\n', 'BearerX fixture.value']) {
    assert.equal(readBearerToken(['Authorization', value]), null);
  }
});
