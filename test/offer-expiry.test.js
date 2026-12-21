const assert = require('node:assert/strict');
const test = require('node:test');
const {legacyToScraped} = require('../dist/services/seedService');

test('Penny promotional offers require a current expiry from the catalog', () => {
  const item = { n: 'Bio Milch', p: '1.29', s: '1 l', sourceMethod: 'penny_jsonld', observedAt: new Date().toISOString() };
  const convert = priceExpiresAt => legacyToScraped({...item, priceExpiresAt}, 'Penny', 'penny');
  assert.equal(convert(undefined), null);
  assert.equal(convert('bad'), null);
  assert.equal(convert('2020-07-13T00:00:00+02:00'), null);
  const end = new Date(Date.now() + 86400000).toISOString();
  assert.equal(convert(end).promoValidUntil, end);
});
