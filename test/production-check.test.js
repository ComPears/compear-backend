const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { requestLimits } = require('../dist/middleware/requestLimits');
const { check, request } = require('../scripts/production-check.cjs');
const base = 'https://test.invalid';
const env = { BACKEND_BASE_URL: base, SCRAPE_API_KEY: 'test-only' };

test('only live and ready GETs share the dedicated bounded probe quota', async t => {
  const app = express();
  app.use(requestLimits(1,2), (_, res) => res.sendStatus(200));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const status = async (path, method='GET') =>
    (await fetch('http://127.0.0.1:' + server.address().port + path, { method })).status;
  assert.equal(await status('/products'), 200);
  assert.equal(await status('/health/metrics'), 429);
  assert.equal(await status('/health/vitals', 'POST'), 429);
  assert.equal(await status('/health/live/other'), 429);
  assert.equal(await status('/health/ready'), 200);
  assert.equal(await status('/health/live'), 200);
  assert.equal(await status('/health/live'), 429);
});

test('retry cold starts, honor Retry-After, do not retry permanent failures', async () => {
  const waits = [], statuses = [503,429,502,200];
  const result = await request(base, '/health/live', {
    send: async () => new Response('{}', { status: statuses.shift(), headers: statuses.length === 2 ? {'Retry-After':'14'} : {} }),
    pause: async ms => waits.push(ms)
  });
  assert.deepEqual(result, {});
  assert.deepEqual(waits,[5000,14000,20000]);
  for (const status of [401,403,429]) {
    await assert.rejects(request(base, '/x', { send: async () => new Response('', { status, headers: {'Retry-After':'900'} }), pause: assert.fail }), /HTTP/);
  }
  await assert.rejects(request(base, '/x', { post:true, send: async () => { throw Error('timeout'); }, pause: assert.fail }), /ambiguous/);
});

test('ready before refresh; no credentials on probes or requests when disabled', async () => {
  const calls = [];
  const replies = [{status:'ok'}, {status:'ready'}, {history:true}, {recorded:42,notified:0,emails:0}];
  const result = await check('refresh',env, async (_, path, opts) => {
    calls.push(path);
    assert.equal(opts?.key, path === '/insights/refresh' ? 'test-only' : undefined);
    return replies.shift();
  });
  assert.equal(result.recorded,42);
  assert.deepEqual(calls, ['/health/live','/health/ready','/insights/features','/insights/refresh']);
  const disabled = [{status:'ok'}, {status:'ready'}, {history:false}];
  assert.deepEqual(await check('refresh',env,async()=>disabled.shift()), {skipped:'disabled'});
  await assert.rejects(check('monitor',env,async()=>({status:'ok'})), /not ready/);
  await assert.rejects(check('monitor',{BACKEND_BASE_URL:'http://example.test'},assert.fail), /HTTPS/);
});
