const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { catalogCors } = require('../dist/middleware/catalogCors');

test('only public GETs from this site’s numbered preview are admitted', async t => {
  const production = 'https://www.compears.shop';
  const preview = 'https://deploy-preview-121--compear.netlify.app';
  const app = express();
  app.use(catalogCors([production]), (_, res) => res.sendStatus(200));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const call = (path, method = 'GET', origin = preview, extra = {}) =>
    fetch('http://127.0.0.1:' + server.address().port + path,
      { method, headers: { ...(origin && {Origin: origin}), ...extra } });
  for (const path of ['/products?country=nl&search=melk', '/stores', '/products/slug/milk',
    '/compare/milk', '/deals/digest', '/shopping/guides', '/insights/history/product']) {
    const reply = await call(path);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get('access-control-allow-origin'), preview);
    assert.equal(reply.headers.get('access-control-allow-credentials'), null);
  }
  const options = await call('/products', 'OPTIONS', preview, {'Access-Control-Request-Method': 'GET'});
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-methods'), 'GET');
  assert.equal(options.headers.get('access-control-allow-headers'), 'Content-Type');
  for (const path of ['/lists', '/receipts', '/health/metrics', '/insights/alerts', '/scrape', '/products/x/private']) {
    assert.equal((await call(path)).status, 403);
  }
  assert.equal((await call('/products', 'POST')).status, 403);
  assert.equal((await call('/products', 'OPTIONS', preview, {'Access-Control-Request-Method':'POST'})).status, 403);
  for (const origin of [preview + '.invalid', 'https://other.netlify.app', 'null', preview.replace('https:', 'http:')]) {
    const reply = await call('/products', 'GET', origin);
    assert.equal(reply.status, 403);
    assert.equal(reply.headers.get('access-control-allow-origin'), null);
  }
  assert.equal((await call('/receipts', 'POST', production)).status, 200);
  assert.equal((await call('/health/ready', 'GET', '')).status, 200);
});
