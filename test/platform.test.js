import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID, scryptSync } from 'node:crypto';
import dashboard from '../api/dashboard.js';
import session from '../api/session.js';
import control from '../api/control.js';
import research from '../api/research.js';
import cron from '../api/cron.js';
import demoHistory from '../api/demo-history.js';
import market from '../api/market.js';
import demoStatus from '../api/demo-status.js';
import { aiOpinion, classifyOpenAIFailure, cooldownFor, retryAfterMs } from '../lib/ai.js';
import { applyFill, evaluateOrder, resolvePending } from '../lib/orders.js';
import { authorizedSettings, defaults, hourSlot, periods } from '../lib/settings.js';
import { openAIQuality } from '../lib/openai-check.js';
import { playbookId } from '../lib/playbook.js';
import { append, changeState, getState, readData, scoped } from '../lib/store.js';

const config = { ...defaults, enabled: false, liveTradingEnabled: false, leverage: 1, maxPosition: 10 };
const storeRoot = '/repos/AliNSheikh/ai-trading-data/contents/';
const browserOrigin = 'https://demo-app.example';
const json = body => Response.json(body);
const etag = data => createHash('sha1').update(JSON.stringify(data)).digest('hex');
const sha = 'a'.repeat(40);

function fixture(t, { engine = false } = {}) {
  const files = new Map([
    ['config/defaults.json', config],
    ['journal/events.json', { events: [], trades: [] }]
  ]);
  const env = {
    ADMIN_PASSWORD_HASH: 'c'.repeat(32) + ':' + scryptSync('fixture-password', 'c'.repeat(32), 32).toString('hex'),
    GITHUB_DATA_TOKEN: 'fixture-github-key', BINANCE_DEMO_API_KEY: 'fixture-demo-key',
    BINANCE_DEMO_API_SECRET: 'fixture-demo-secret', OPENAI_API_KEY: 'fixture-openai-key', OPENAI_MODEL: 'gpt-4o-mini',
    ENGINE_V2: engine ? 'on' : 'off', VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_SHA: sha, CRON_SECRET: 'fixture-cron-key-long', DEMO_EXECUTION_ENABLED: 'true',
    DEMO_AUTONOMOUS_ENABLED: 'false', DEMO_MANAGER_TRIALS_ENABLED: 'false', DEMO_BRACKET_ENABLED: 'false',
    ENGINE_V2: engine ? 'on' : 'off'
  };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let failWrites = false;
  let appendConflict = null;
  let newsError = false;
  let invalidAI = false;
  let aiFailure = null;
  let aiCalls = 0;
  let gate = Promise.resolve();
  let apiDelay = null;
  let orderWrites = 0;
  let nextOrder = null;
  let acceptThenTimeout = false;
  let lifecycle = false;
  const http = t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    assert.equal(options.redirect, 'error');
    if (url.origin === 'https://api.github.com') {
      assert.equal(options.headers.Authorization, 'Bearer fixture-github-key');
      if (url.pathname === '/repos/AliNSheikh/ai-trading-data') return json({ private: true, default_branch: 'main' });
      assert.ok(url.pathname.startsWith(storeRoot));
      const path = url.pathname.slice(storeRoot.length);
      const old = files.get(path);
      if (options.method === 'PUT') {
        const request = JSON.parse(options.body);
        if (failWrites) return new Response(null, { status: 403 });
        if (appendConflict === path) {
          appendConflict = null;
          return new Response(null, { status: 409 });
        }
        if (old && etag(old) !== request.sha || !old && request.sha) return new Response(null, { status: 409 });
        files.set(path, JSON.parse(Buffer.from(request.content, 'base64')));
        return json({});
      }
      if (!old) return new Response(null, { status: 404 });
      return json({ type: 'file', encoding: 'base64', sha: etag(old), content: Buffer.from(JSON.stringify(old)).toString('base64') });
    }

    if (url.origin === 'https://demo-api.binance.com') {
      if (url.pathname === '/api/v3/klines') {
        await gate;
        const end = Math.floor(Date.now() / 900000) * 900000;
        const count = engine && url.searchParams.get('limit') === '500' ? 500 : 160;
        return json(Array.from({ length: count }, (_, index) => {
          const start = end - (count - index) * 900000;
          const price = 100 + index * 0.05 + 3 * Math.sin(index / 8) + (engine ? 2 * Math.sin(index / 3) : 0);
          return [start, price, price + 1, price - 1, price, 20, start + 899999];
        }));
      }
      if (url.pathname === '/api/v3/account') return json({
        accountType: 'SPOT', canTrade: true, balances: [{ asset: 'USDT', free: '100' },
          ...['DOGE','SHIB','PEPE','VTHO'].map(asset => ({ asset, free: '100' }))],
        commissionRates: { buyer: '0', taker: '0.001' }
      });
      if (url.pathname === '/api/v3/exchangeInfo') return json({ symbols: [{
        symbol: url.searchParams.get('symbol'), baseAsset: url.searchParams.get('symbol').replace(/USDT$/, ''),
        quoteAsset: 'USDT', isSpotTradingAllowed: true,
        status: 'TRADING', quoteOrderQtyMarketAllowed: true, orderTypes: ['MARKET'],
        filters: [
          { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '10' },
          { filterType: 'NOTIONAL', applyMinToMarket: true, minNotional: ['DOGEUSDT','SHIBUSDT','PEPEUSDT','VTHOUSDT'].includes(url.searchParams.get('symbol')) ? '1' : '5' }
        ]
      }] });
      if (url.pathname === '/api/v3/ticker/bookTicker') return json({
        symbol: url.searchParams.get('symbol'), bidPrice: '99.9', askPrice: '100'
      });
      if (url.pathname === '/api/v3/ping') return json({});
      if (url.pathname === '/api/v3/order/test') return json({});
      if (url.pathname === '/api/v3/order' && options.method === 'POST') {
        orderWrites++;
        assert.ok(acceptThenTimeout || lifecycle);
        const side = url.searchParams.get('side');
        const quantity = side === 'SELL' ? Number(url.searchParams.get('quantity')) : Number(url.searchParams.get('quoteOrderQty')) / 100;
        const quote = side === 'SELL' ? quantity * 99 : Number(url.searchParams.get('quoteOrderQty'));
        nextOrder = {
          symbol: url.searchParams.get('symbol'), side, type: 'MARKET', clientOrderId: url.searchParams.get('newClientOrderId'),
          executedQty: String(quantity), cummulativeQuoteQty: String(quote), orderId: 998, status: 'FILLED', updateTime: Date.now()
        };
        if (acceptThenTimeout) throw Error('Fixture transport timeout after exchange acceptance');
        return json(nextOrder);
      }
      if (url.pathname === '/api/v3/order' && nextOrder?.clientOrderId === url.searchParams.get('origClientOrderId')) return json(nextOrder);
      if (url.pathname === '/api/v3/myTrades' && url.searchParams.get('orderId') === '998') return json([{
        id: 726, orderId: 998, symbol: nextOrder.symbol, qty: nextOrder.executedQty, quoteQty: nextOrder.cummulativeQuoteQty,
        commission: '0.001', commissionAsset: 'USDT'
      }]);
      throw Error('Unexpected Binance request');
    }
    if (url.origin === 'https://www.coindesk.com') {
      if (newsError) return new Response(null, { status: 502 });
      return new Response('<rss><channel><item><title>Bitcoin news fixture</title><link>https://www.coindesk.com/markets/example</link><pubDate>' +
        new Date(Date.now() - 1000).toUTCString() + '</pubDate></item></channel></rss>');
    }
    assert.equal(url.origin, 'https://api.openai.com');
    assert.equal(options.headers.Authorization, 'Bearer fixture-openai-key');
    if (url.pathname === '/v1/models/gpt-4o-mini') return json({ id: 'gpt-4o-mini' });
    assert.equal(url.pathname, '/v1/chat/completions');
    assert.doesNotMatch(options.body, /fixture-(github|demo|openai|cron)-/);
    if (apiDelay) await apiDelay;
    const request = JSON.parse(options.body);
    assert.equal(request.tools, undefined);
    assert.ok([450, 96].includes(request.max_completion_tokens));
    const task = request.messages[0].content;
    const input = JSON.parse(request.messages[1].content);
    const reply = request.max_completion_tokens === 96 ?
      { verdict: Object.hasOwn(input, 'planned_risk') ? 'BLOCK' : Object.hasOwn(input, 'fast') ? 'WATCH' : 'UNAVAILABLE' } :
      task.startsWith('Assess') ? { sentiment: 'neutral', explanation: 'Fixture sentiment' } :
        { explanation: 'Fixture explanation', weakness: 'Fixture weakness' };
    aiCalls++;
    if (aiFailure) return new Response(JSON.stringify(aiFailure.body ?? {}), { status: aiFailure.status, headers: aiFailure.headers ?? {} });
    if (invalidAI) return new Response(null, { status: 503 });
    return json({ usage: { prompt_tokens: 121, completion_tokens: 35 },
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] });
  });

  return { files, http, failWrites: value => { failWrites = value; }, newsError: value => { newsError = value; },
    conflictOnAppend: path => { appendConflict = path; },
    invalidAI: value => { invalidAI = value; }, aiFailure: value => { aiFailure = value; }, aiCalls: () => aiCalls, setGate: value => { gate = value; },
    apiDelay: value => { apiDelay = value; }, orderWrites: () => orderWrites,
    allowAmbiguousOrder: () => { acceptThenTimeout = true; }, allowLifecycle: () => { lifecycle = true; } };
}

async function request(handler, { method = 'GET', body, headers = {}, query, ip = '192.0.2.1' } = {}) {
  const response = {
    code: 200, headers: {},
    status(code) { this.code = code; return this; },
    setHeader(name, value) { this.headers[name] = value; },
    json(value) { this.body = value; return this; },
    end(value) { this.body = value; return this; }
  };
  const req = { method, body, query, headers: { host: 'demo-app.example', origin: browserOrigin,
    'content-type': 'application/json', ...headers }, socket: { remoteAddress: ip } };
  await handler(req, response);
  return response;
}

async function signedIn(ip) {
  const result = await request(session, { method: 'POST', body: { action: 'login', password: 'fixture-password' }, ip });
  assert.equal(result.code, 200);
  assert.match(result.headers['Set-Cookie'], /Secure; HttpOnly; SameSite=Strict/);
  const cookie = result.headers['Set-Cookie'].split(';')[0];
  const overview = await request(control, { headers: { cookie }, ip });
  assert.equal(overview.code, 200);
  return { cookie, 'x-csrf-token': overview.body.csrf };
}

const mutation = (headers, action, extra = {}) => request(control, {
  method: 'POST', headers, body: { id: randomUUID(), action, ...extra }
});

test('all private routes reject unauthenticated access and root shows a CSP-protected sign-in form', async t => {
  fixture(t);
  for (const handler of [control, research, demoStatus, demoHistory, market, cron]) {
    assert.equal((await request(handler)).code, 401);
  }
  const root = await request(dashboard);
  assert.equal(root.code, 401);
  assert.match(root.body, /Administrator password/);
  assert.match(root.body, /method="post"/);
  assert.doesNotMatch(root.body, /Emergency stop/);
  assert.match(root.headers['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.match(root.headers['Content-Security-Policy'], /'nonce-/);
  assert.equal(root.headers['Cache-Control'], 'private, no-store');
});

test('persistent login rate limits, CSRF protection, session expiry and logout fail closed', async t => {
  const data = fixture(t);
  const cross = await request(session, { method: 'POST', headers: { origin: 'https://foreign.example' },
    body: { action: 'login', password: 'fixture-password' } });
  assert.equal(cross.code, 403);
  for (let i = 0; i < 6; i++) {
    assert.equal((await request(session, { method: 'POST', body: { action: 'login', password: 'wrong' }, ip: '192.0.2.40' })).code, 401);
  }
  assert.equal((await request(session, {
    method: 'POST', body: { action: 'login', password: 'fixture-password' }, ip: '192.0.2.40'
  })).code, 429);
  const headers = await signedIn('192.0.2.41');
  assert.equal((await request(dashboard, { headers })).code, 200);
  assert.equal((await mutation({ cookie: headers.cookie }, 'stop')).code, 403);
  assert.equal((await mutation({ ...headers, origin: 'https://foreign.example' }, 'stop')).code, 403);
  assert.equal((await mutation(headers, 'stop')).code, 200);
  assert.equal((await request(session, { method: 'POST', headers, body: { action: 'logout' } })).code, 200);
  assert.equal((await request(control, { headers })).code, 401);
  const newHeaders = await signedIn('192.0.2.42');
  const document = data.files.get(scoped('auth.json'));
  Object.values(document.sessions).forEach(value => { value.expires = 0; });
  assert.equal((await request(control, { headers: newHeaders })).code, 401);
  data.failWrites(true);
  const failed = await request(session, { method: 'POST', body: { action: 'login', password: 'fixture-password' }, ip: '192.0.2.43' });
  assert.equal(failed.code, 503);
  assert.equal(failed.headers['Set-Cookie'], undefined);
});

test('GitHub CAS retries divergent writes and immutable records deduplicate', async t => {
  const f = fixture(t);
  await changeState(state => { state.realized = 0; });
  await Promise.all([
    changeState(state => { state.realized += 1; }),
    changeState(state => { state.realized += 2; })
  ]);
  assert.equal((await getState()).realized, 3);
  const path = scoped('runs/deduplicate.json');
  f.conflictOnAppend(path);
  await append(path, { id: 'deduplicate', result: 'first' });
  await append(path, { id: 'deduplicate', result: 'first' });
  await assert.rejects(append(path, { id: 'deduplicate', result: 'changed' }), /Concurrent/);
});

test('authenticated cycle journals all agents, budgets usage and deduplicates overlapping and repeated jobs', async t => {
  const f = fixture(t);
  const headers = await signedIn('192.0.2.51');
  let release;
  f.setGate(new Promise(resolve => { release = resolve; }));
  const body = { action: 'research', id: randomUUID() };
  const first = request(control, { method: 'POST', headers, body });
  for (let attempt = 0; attempt < 30 && !(await getState()).lease; attempt++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok((await getState()).lease);
  assert.equal((await mutation(headers, 'research')).code, 409);
  assert.equal((await mutation(headers, 'stop')).code, 200);
  release();
  assert.equal((await first).body.status, 'completed');
  assert.deepEqual((await request(control, { method: 'POST', headers, body })).body, { status: 'duplicate' });
  const overview = (await request(control, { headers })).body;
  const journal = (await request(research, { headers })).body;
  assert.equal(journal.items.length, 1);
  assert.equal(journal.items[0].agents.length, 6);
  assert.equal(overview.managerReports[0].cycles, 1);
  assert.equal(overview.latest['General Manager'].status, 'complete');
  assert.ok(journal.items[0].decisions.filter(item => item.side === 'HOLD').every(item => item.risk.code === 'hold'));
  assert.equal(overview.ai.requests, 2);
  assert.equal(overview.ai.input, 242);
  assert.equal(overview.ai.unconfirmed, 0);
  assert.equal(overview.execution, false);
  assert.equal(overview.liveTrading, false);
  assert.equal(overview.withdrawals, false);
  assert.equal(f.orderWrites(), 0);
  assert.doesNotMatch(JSON.stringify(journal), /fixture-(github|demo|openai|cron)-/);
  assert.equal((await request(research, { headers, query: { kind: 'audit' } })).body.items[0].action, 'stop');
});

test('strategy changes need administrator approval, preview cannot resume and invalid scheduling auth is rejected', async t => {
  fixture(t);
  const headers = await signedIn('192.0.2.71');
  const proposal = { id: 'p-1', parent: 'sma-rsi-v1', strategy: { id: 'sma-rsi-v2', fast: 10, slow: 30, minRsi: 50, maxRsi: 68 } };
  await changeState(state => { state.proposal = proposal; });
  assert.equal((await mutation(headers, 'approve', { proposal: 'stale' })).code, 409);
  assert.equal((await getState()).strategy.id, 'sma-rsi-v1');
  assert.equal((await mutation(headers, 'approve', { proposal: proposal.id })).code, 200);
  assert.equal((await getState()).strategy.id, 'sma-rsi-v2');
  assert.equal((await mutation(headers, 'verify')).code, 200);
  assert.equal((await mutation(headers, 'resume')).code, 409);
  assert.equal((await request(cron, { headers: { authorization: 'Bearer fixture-cron-key-long' } })).code, 401);
  process.env.VERCEL_ENV = 'production';
  assert.equal((await request(cron, { headers: { authorization: 'Bearer incorrect' } })).code, 401);
});

test('missing news and provider ambiguity retain spending reservations and prevent order processing', async t => {
  const f = fixture(t);
  const headers = await signedIn('192.0.2.81');
  f.invalidAI(true);
  const response = await mutation(headers, 'research');
  assert.equal(response.body.status, 'degraded');
  const state = await getState();
  assert.equal(state.pending, null);
  const { month } = periods();
  assert.equal(state.ai[month].unconfirmed, 1);
  assert.ok(state.ai[month].usd > 0);
  assert.equal(state.aiHealth.lastErrorKind, 'outage');
  await changeState(current => {
    current.aiHealth.cooldownUntil = 0;
    current.settings.aiMonthlyUsd = 0;
    current.lease = { id: 'test-budget', until: Date.now() + 30000 };
  });
  await assert.rejects(aiOpinion('Assess', {}, 'test-budget'), /budget exhausted/);
  assert.equal(f.orderWrites(), 0);
});

test('authorized runtime probe runs test-order validation without starting a cycle', async t => {
  const f = fixture(t);
  const reply = await request(cron, {
    headers: { authorization: 'Bearer fixture-cron-key-long' }, query: { verify: '1' }
  });
  assert.equal(reply.code, 200);
  assert.equal(reply.body.environment, 'preview');
  assert.equal(reply.body.services.demoOrderValidation.status, 'connected');
  assert.equal(reply.body.services.gitHubWrite.status, 'connected');
  assert.equal(f.orderWrites(), 0);
  assert.equal((await getState()).head, null);
});

test('a Demo dispatch with an ambiguous response is reconciled without duplicate order submission', async t => {
  const f = fixture(t);
  process.env.VERCEL_ENV = 'production';
  f.allowAmbiguousOrder();
  const headers = await signedIn('192.0.2.91');
  assert.equal((await mutation(headers, 'settings', {
    settings: {
      ...defaults, capital: 300, dailyLoss: { mode: 'usd', value: 10 },
      riskPerTrade: { mode: 'usd', value: 8 }
    }
  })).code, 200);
  assert.equal((await mutation(headers, 'verify')).code, 200);
  assert.equal((await mutation(headers, 'resume')).code, 200);
  const leaseId = randomUUID();
  await changeState(state => { state.lease = { id: leaseId, until: Date.now() + 60000 }; });
  const args = { leaseId, symbol: 'BTCUSDT', decision: { side: 'BUY', reason: 'Fixture rule' },
    market: { price: 100, closedAt: new Date(Date.now() - 2000).toISOString() }, prerequisites: true };
  assert.match((await evaluateOrder(args)).reason, /high-confidence/);
  assert.equal(f.orderWrites(), 0);
  await changeState(state => {
    state.activeModel = { id: 'approved-fixture', strategy: state.strategy.id, expiresAt: new Date(Date.now() + 3600000).toISOString(),
      models: { BTCUSDT: { metrics: { qualified: 30, lowerBound: 0.65, meanReturn: 0.02 } } } };
  });
  args.decision.forecast = { eligible: true, probability: 0.81, model: 'approved-fixture' };
  const decision = await evaluateOrder(args);
  assert.equal(decision.amount, '7.92');
  assert.ok(decision.clientId);
  assert.match((await evaluateOrder(args)).reason, /reconciliation/);
  assert.equal(f.orderWrites(), 1);
  const resolved = await resolvePending(await getState(), leaseId);
  await changeState(state => { applyFill(state, resolved); });
  assert.equal((await getState()).positions.BTCUSDT.cost, 7.921);
  assert.equal((await getState()).pending, null);
  assert.equal(f.orderWrites(), 1);
});

test('a saved pair and risk selection persists while idle and stays under authorized caps', async t => {
  fixture(t);
  const headers = await signedIn('192.0.2.102');
  const settings = { ...authorizedSettings(defaults), pairs: ['DOGEUSDT', 'PAXGUSDT', 'XAUTUSDT'] };
  assert.equal((await mutation(headers, 'settings', { settings })).code, 200);
  const next = (await request(control, { headers })).body;
  assert.deepEqual(next.settings.pairs, settings.pairs);
  assert.equal(next.settings.maxTrades, 3);
  assert.equal(next.settings.aiDailyCalls, 12);
  assert.equal(next.settings.riskPerTrade.value, 0.5);
  assert.equal(next.aiHourlyLimit, 10);
  assert.equal((await mutation(headers, 'settings', { settings: { ...settings, riskPerTrade: { mode: 'usd', value: 3.01 } } })).code, 400);
});

test('scheduled wide preview runs signed QA and structured OpenAI completions once per deployment and hour', async t => {
  const f = fixture(t);
  const args = { headers: { authorization: 'Bearer fixture-cron-key-long' }, query: { research: '1' } };
  const result = await request(cron, args);
  assert.equal(result.body.status, 'completed');
  assert.equal(result.body.qa, 'passed');
  const state = await getState();
  assert.equal(state.settings.pairs.length, 3);
  assert.equal(state.settings.maxTrades, 12, 'migration limits daily orders without excessive turnover');
  assert.equal(state.settings.engine.maxConcurrent, 2);
  assert.equal(state.settings.aiDailyCalls, 12);
  assert.equal(state.connectivityBenchmark.status, 'passed');
  assert.equal(state.connectivityBenchmark.cases.length, 3);
  assert.equal((await request(cron, args)).body.status, 'duplicate');
  assert.equal(f.orderWrites(), 0);
});

test('OpenAI has a hard hourly cap with real accounting and preserves the monthly cost ceiling', async t => {
  fixture(t);
  const lease = 'hourly-cap';
  await changeState(state => {
    state.settings = authorizedSettings(state.settings);
    state.lease = { id: lease, until: Date.now() + 60000 };
  });
  const quality = await openAIQuality(lease, sha);
  assert.equal(quality.status, 'passed');
  for (let i = 0; i < 7; i++) await aiOpinion('Assess', {}, lease);
  await assert.rejects(aiOpinion('Assess', {}, lease), /budget exhausted/);
  const state = await getState();
  assert.equal(state.ai[periods().month].hours[hourSlot()], 10);
  assert.equal(state.ai[periods().month].days[periods().day], 10);
  assert.ok(state.ai[periods().month].usd < state.settings.aiMonthlyUsd);
});

test('OpenAI distinguishes quota exhaustion from rate limits, honours Retry-After and never storms', async t => {
  const f = fixture(t);
  const lease = 'ai-failures';
  await changeState(state => { state.settings = authorizedSettings(state.settings); state.lease = { id: lease, until: Date.now() + 60000 }; });
  f.aiFailure({ status: 429, body: { error: { type: 'rate_limit_error', code: 'rate_limit_exceeded' } }, headers: { 'retry-after': '600' } });
  await assert.rejects(aiOpinion('Assess', {}, lease), /OpenAI rate limit \(HTTP 429\)/);
  let state = await getState();
  const month = state.ai[periods().month];
  assert.equal(month.unconfirmed, 0, 'a rejected request releases its reservation');
  assert.equal(month.usd, 0);
  assert.equal(state.aiHealth.lastErrorKind, 'rate-limit');
  const pause = state.aiHealth.cooldownUntil - Date.now();
  assert.ok(pause > 9 * 60000 && pause <= 10 * 60000, 'Retry-After of 10 minutes is respected');
  const calls = f.aiCalls();
  await assert.rejects(aiOpinion('Assess', {}, lease), /cooldown active after rate-limit/);
  assert.equal(f.aiCalls(), calls, 'no request is sent during the cooldown');

  await changeState(state => { state.aiHealth.cooldownUntil = 0; });
  f.aiFailure({ status: 429, body: { error: { type: 'insufficient_quota', code: 'insufficient_quota' } } });
  await assert.rejects(aiOpinion('Assess', {}, lease), /quota or billing limit/);
  state = await getState();
  assert.equal(state.aiHealth.lastErrorKind, 'quota');
  assert.ok(state.aiHealth.cooldownUntil - Date.now() > 5 * 3600000, 'billing exhaustion is not retried every cycle');

  await changeState(state => { state.aiHealth.cooldownUntil = 0; });
  f.aiFailure(null);
  await aiOpinion('Assess', {}, lease);
  state = await getState();
  assert.equal(state.aiHealth.consecutiveFailures, 0);
  assert.ok(state.aiHealth.lastSuccessAt);
});

test('OpenAI failure classification and backoff are bounded', () => {
  const kind = (status, body, headers) => classifyOpenAIFailure(status, body, headers).kind;
  assert.equal(kind(429, { error: { code: 'rate_limit_exceeded' } }), 'rate-limit');
  assert.equal(kind(429, { error: { code: 'credit_balance_exhausted' } }), 'quota');
  assert.equal(kind(429, { error: { code: 'project_spend_limit_exceeded' } }), 'quota');
  assert.equal(kind(429, { error: { type: 'insufficient_quota' } }), 'quota');
  assert.equal(kind(401, {}), 'auth');
  assert.equal(kind(404, { error: { code: 'model_not_found' } }), 'model');
  assert.equal(kind(503, {}), 'outage');
  assert.equal(kind(400, {}), 'bad-request');
  assert.equal(retryAfterMs({ 'retry-after-ms': '1500' }), 1500);
  assert.equal(retryAfterMs({ 'retry-after': '30' }), 30000);
  assert.equal(retryAfterMs({}), null);
  const rate = { kind: 'rate-limit', retryAfterMs: null };
  assert.equal(cooldownFor(rate, 1), 2 * 60000);
  assert.equal(cooldownFor(rate, 2), 4 * 60000);
  assert.equal(cooldownFor(rate, 20), 60 * 60000, 'backoff is capped');
  assert.equal(cooldownFor({ kind: 'outage' }, 1), 60000);
  assert.equal(cooldownFor({ kind: 'bad-request' }, 3), 0);
});

test('autonomous execution does not override the emergency stop or allow an unqualified rule', async t => {
  const f = fixture(t);
  process.env.VERCEL_ENV = 'production';
  process.env.DEMO_AUTONOMOUS_ENABLED = 'true';
  const args = { headers: { authorization: 'Bearer fixture-cron-key-long' } };
  assert.equal((await request(cron, args)).body.status, 'completed');
  assert.equal((await getState()).stopped, true);
  assert.equal((await getState()).verification, null);
  await changeState(state => { state.stopped = false; });
  process.env.VERCEL_GIT_COMMIT_SHA = 'b'.repeat(40);
  assert.equal((await request(cron, args)).body.status, 'completed');
  const current = await getState();
  assert.ok(current.verification.checkedAt > 0);
  assert.equal(current.autonomousModel ?? null, null);
  assert.equal(f.orderWrites(), 0);
});

test('preview validates the exact manager trial without sending a market order', async t => {
  const f = fixture(t);
  process.env.DEMO_MANAGER_TRIALS_ENABLED = 'true';
  // The administrator, not a deployment, must choose a per-trade risk large enough for a trial.
  await changeState(state => { state.settings.pairs = ['DOGEUSDT']; state.settings.riskPerTrade = { mode: 'percent', value: 1.5 }; state.settingsRevision = 'multi-strategy-v4'; });
  const result = await request(cron, { headers: { authorization: 'Bearer fixture-cron-key-long' }, query: { research: '1' } });
  assert.equal(result.body.trialPreflight, true);
  assert.equal(f.orderWrites(), 0);
});

test('deployments never raise saved per-trade risk for manager trials', async t => {
  const f = fixture(t);
  process.env.DEMO_MANAGER_TRIALS_ENABLED = 'true';
  await changeState(state => { state.settings.pairs = ['DOGEUSDT']; });
  const before = (await getState()).settings.riskPerTrade;
  const result = await request(cron, { headers: { authorization: 'Bearer fixture-cron-key-long' }, query: { research: '1' } });
  assert.notEqual(result.body.trialPreflight, true);
  assert.deepEqual((await getState()).settings.riskPerTrade, before);
  assert.equal(f.orderWrites(), 0);
});

test('manager buys a bounded Demo trial, exits on time, journals the loss, and cannot start another that day', async t => {
  const f = fixture(t);
  process.env.VERCEL_ENV = 'production';
  process.env.DEMO_AUTONOMOUS_ENABLED = 'true';
  process.env.DEMO_MANAGER_TRIALS_ENABLED = 'true';
  f.allowLifecycle();
  await changeState(state => { state.stopped = false; state.settings.pairs = ['DOGEUSDT']; state.settings.riskPerTrade = { mode: 'percent', value: 1.5 }; state.settingsRevision = 'multi-strategy-v4'; });
  const args = { headers: { authorization: 'Bearer fixture-cron-key-long' } };
  const entry = await request(cron, args);
  assert.equal(entry.body.fills, 1);
  let state = await getState();
  const [pair] = Object.keys(state.positions);
  assert.ok(state.trial.verifiedFill);
  assert.equal(state.positions[pair].mode, 'demo-trial');
  assert.ok(state.positions[pair].cost <= 1.5);
  assert.ok(state.latest['General Manager'].output.orderPlan.some(row => row.symbol === pair && row.action === 'BUY'));
  await changeState(state => {
    state.positions[pair].time = new Date(Date.now() - 2 * 3600000).toISOString();
    state.lastScheduled.researchHour = null;
  });
  const exit = await request(cron, args);
  assert.equal(exit.body.fills, 1);
  state = await getState();
  assert.equal(Object.keys(state.positions).length, 0);
  assert.ok(state.feedback.completed[0].net < 0);
  assert.equal(state.feedback.completed[0].symbol, pair);
  assert.ok(state.dust[pair] > 0);
  await changeState(state => { state.lastScheduled.researchHour = null; });
  assert.equal((await request(cron, args)).body.fills, 0);
  assert.equal(f.orderWrites(), 2);
});

test('engine cycle runs without any AI service: learns on paper, journals status, and never blocks on missing news', async t => {
  const f = fixture(t, { engine: true });
  f.newsError(true);
  const args = { headers: { authorization: 'Bearer fixture-cron-key-long' }, query: { research: '1' } };
  const result = await request(cron, args);
  assert.ok(['completed', 'degraded'].includes(result.body.status), result.body.status);
  const state = await getState();
  assert.ok(state.engineStatus, 'engine status is published for the dashboard');
  assert.equal(state.engineStatus.execution, false, 'execution stays off until DEMO_ENGINE_EXECUTION=true');
  assert.ok(state.engineStatus.diagnostics.pairs >= 1 && state.engineStatus.diagnostics.fresh >= 1);
  assert.deepEqual(state.book ?? {}, {});
  const learning = await readData('v1/preview/learning.json').catch(() => null);
  assert.ok(learning === null || learning.v === 1);
});
