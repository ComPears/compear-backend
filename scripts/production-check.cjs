// No npm install or repository-wide secrets are needed for these jobs.
const { setTimeout: sleep } = require('node:timers/promises');
const { appendFileSync } = require('node:fs');
const transient = new Set([408, 429, 500, 502, 503, 504]);

function retryDelay(value, attempt, now) {
  const delay = value && (/^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now);
  return Math.max(Number.isFinite(delay) ? delay : 0, Math.min(30000, 5000 * 2 ** attempt));
}

async function request(base, path, { key, post = false, budget = 165000, attempts = 7,
    send = fetch, pause = sleep, now = Date.now } = {}) {
  const until = now() + budget;
  let reason = 'deadline exceeded';
  for (let attempt = 0; attempt < attempts && now() < until; attempt++) {
    let response, body;
    try {
      response = await send(base + path, {
        method: post ? 'POST' : 'GET', redirect: 'error',
        signal: AbortSignal.timeout(Math.max(1, Math.min(until - now(), post ? 300000 : 35000))),
        headers: { ...(key ? { 'x-api-key': key } : {}), ...(post ? { 'content-type': 'application/json' } : {}) },
        ...(post ? { body: '{}' } : {}),
      });
      if (response.ok) body = await response.text();
      else await response.body?.cancel();
    } catch {
      // A transport failure may have happened after the server accepted a write.
      if (post) throw Error(path + ': ambiguous delivery; defer to next refresh');
      response = undefined;
    }
    if (response?.ok) {
      try { return JSON.parse(body); } catch { throw Error(path + ': invalid JSON'); }
    }
    reason = response ? 'HTTP ' + response.status : 'network error';
    if (response && !transient.has(response.status)) break;
    const wait = retryDelay(response?.headers.get('retry-after'), attempt, now());
    if (attempt + 1 >= attempts || now() + wait >= until) break;
    console.log(path + ': ' + reason + '; retry in ' + Math.ceil(wait / 1000) + 's');
    await pause(wait);
  }
  throw Error(path + ': ' + reason);
}

async function check(mode, env, call = request) {
  const url = new URL(env.BACKEND_BASE_URL);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw Error('A trusted HTTPS backend URL is required');
  const base = url.href.replace(/\/$/, '');
  const live = await call(base, '/health/live');
  if (live?.status !== 'ok') throw Error('Invalid liveness response');
  const ready = await call(base, '/health/ready', { budget: 120000 });
  if (ready?.status !== 'ready') throw Error('Backend is not ready');
  if (mode === 'monitor') {
    let metrics = 'not configured';
    if (env.METRICS_API_KEY) {
      try {
        const data = await call(base, '/health/metrics', { key: env.METRICS_API_KEY, budget: 50000, attempts: 3 });
        metrics = { memory: data.memory, startup: data.startup, requests: data.requests, searches: data.searches };
      } catch { metrics = 'unavailable'; console.warn('::warning::Optional metrics unavailable'); }
    }
    return { status: ready.status, deployment: ready.deployment, checks: ready.checks, memory: ready.memory, metrics };
  }
  if (mode !== 'refresh' || !env.SCRAPE_API_KEY) throw Error('Missing refresh configuration');
  const features = await call(base, '/insights/features', { budget: 75000 });
  if (typeof features?.history !== 'boolean') throw Error('Invalid insights feature response');
  if (!features.history) return { skipped: 'disabled' };
  // Only this refresh operation permits transient HTTP retries. The worker takes
  // a DB advisory lock; observations and notifications have unique keys.
  const result = await call(base, '/insights/refresh', {
    key: env.SCRAPE_API_KEY, post: true, budget: 325000, attempts: 3,
  });
  if (result?.skipped === 'already-running') return { skipped: result.skipped };
  if (!['recorded','notified','emails'].every(k => Number.isSafeInteger(result?.[k]) && result[k] >= 0))
    throw Error('Invalid refresh response');
  return { recorded: result.recorded, notified: result.notified, emails: result.emails };
}

if (require.main === module) check(process.argv[2], process.env).then(report => {
  const summary = JSON.stringify(report);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### Production check\n\n    ' + summary + '\n');
}).catch(error => {
  console.error('::error::' + (error instanceof TypeError ? 'Check backend configuration' : error.message));
  process.exitCode = 1;
});
module.exports = { request, check, retryDelay };
