// API-key tiers: demo key and Jarvis Pro license keys.
// Run: node --test test/auth.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authenticate, getUsage, DEMO_LIMITS, PRO_LIMITS } from '../src/auth.js';

function fakeKv(records = {}) {
  const map = new Map(Object.entries(records));
  return {
    map,
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v) { map.set(k, v); },
  };
}

function envWith(records = {}) {
  return { LICENSES: fakeKv(records), GUMROAD_PRODUCT_ID: 'test-product' };
}

function ownRecord(over = {}) {
  return JSON.stringify({
    plan: 'yearly', status: 'active', expires: null,
    machines: [], maxMachines: 2, ...over,
  });
}

function req(key) {
  return new Request(
    'https://api.test/api/download?url=x&apikey=' + encodeURIComponent(key),
  );
}

function gumroadFetch(purchase, counter) {
  return async () => {
    if (counter) counter.calls++;
    if (purchase === null) {
      return { ok: false, status: 404, json: async () => ({ success: false }) };
    }
    return {
      ok: true, status: 200,
      json: async () => ({ success: true, purchase }),
    };
  };
}

const noFetch = async () => { throw new Error('fetch must not be called'); };

test('demo key still works at demo tier', async () => {
  const out = await authenticate(req('tayyab'), envWith(), noFetch);
  assert.equal(out.ok, true);
  assert.equal(out.tier, 'demo');
  const usage = await getUsage('tayyab', envWith(), noFetch);
  assert.equal(usage.tier, 'demo');
  assert.deepEqual(usage.limits, DEMO_LIMITS);
});

test('missing and bogus keys are refused', async () => {
  const missing = await authenticate(
    new Request('https://api.test/api/download?url=x'), envWith(), noFetch,
  );
  assert.equal(missing.status, 401);
  const bogus = await authenticate(
    req('not-a-real-key-123'), envWith(), gumroadFetch(null),
  );
  assert.equal(bogus.ok, false);
  assert.equal(bogus.status, 401);
});

test('own JARVIS key: active is Pro, revoked/expired/unknown refused', async () => {
  const env = envWith({
    'license:JARVIS-AAAA-BBBB-CCCC-DDDD': ownRecord(),
    'license:JARVIS-EEEE-FFFF-GGGG-HHHH': ownRecord({ status: 'revoked' }),
    'license:JARVIS-JJJJ-KKKK-MMMM-NNNN': ownRecord({
      expires: new Date(Date.now() - 1000).toISOString(),
    }),
  });
  const okOut = await authenticate(req('JARVIS-AAAA-BBBB-CCCC-DDDD'), env, noFetch);
  assert.equal(okOut.ok, true);
  assert.equal(okOut.tier, 'pro');
  assert.equal(okOut.plan, 'yearly');
  // Lowercase paste of the same key resolves to the same Pro identity.
  const lower = await authenticate(req('jarvis-aaaa-bbbb-cccc-dddd'), env, noFetch);
  assert.equal(lower.ok, true);
  assert.equal(lower.tier, 'pro');
  // No machine was bound by API-key use.
  const rec = JSON.parse(env.LICENSES.map.get('license:JARVIS-AAAA-BBBB-CCCC-DDDD'));
  assert.deepEqual(rec.machines, []);

  for (const k of [
    'JARVIS-EEEE-FFFF-GGGG-HHHH',
    'JARVIS-JJJJ-KKKK-MMMM-NNNN',
    'JARVIS-PPPP-QQQQ-RRRR-SSSS',
  ]) {
    const out = await authenticate(req(k), env, noFetch);
    assert.equal(out.ok, false, k);
    assert.equal(out.status, 401, k);
  }

  const usage = await getUsage('JARVIS-AAAA-BBBB-CCCC-DDDD', env, noFetch);
  assert.equal(usage.tier, 'pro');
  assert.deepEqual(usage.limits, PRO_LIMITS);
});

test('Gumroad key: valid membership is Pro, refunded/ended refused', async () => {
  const env = envWith();
  const good = await authenticate(
    req('GUMROAD-GOOD-KEY-1'), env,
    gumroadFetch({ recurrence: 'monthly', refunded: false }),
  );
  assert.equal(good.ok, true);
  assert.equal(good.tier, 'pro');
  assert.equal(good.plan, 'monthly');

  const refunded = await authenticate(
    req('GUMROAD-REFUNDED-1'), env,
    gumroadFetch({ recurrence: 'monthly', refunded: true }),
  );
  assert.equal(refunded.status, 401);

  const ended = await authenticate(
    req('GUMROAD-ENDED-KEY-1'), env,
    gumroadFetch({
      recurrence: 'yearly',
      subscription_ended_at: new Date(Date.now() - 1000).toISOString(),
    }),
  );
  assert.equal(ended.status, 401);
});

test('Gumroad outage is 503, never 401', async () => {
  const down = async () => { throw new Error('network down'); };
  const out = await authenticate(req('GUMROAD-OUTAGE-KEY'), envWith(), down);
  assert.equal(out.ok, false);
  assert.equal(out.status, 503);
  const usage = await getUsage('GUMROAD-OUTAGE-KEY-2', envWith(), down);
  assert.deepEqual(usage, { unavailable: true });
});

test('verification is cached: Gumroad is not called per download', async () => {
  const counter = { calls: 0 };
  const fetchImpl = gumroadFetch({ recurrence: 'yearly' }, counter);
  const env = envWith();
  const first = await authenticate(req('GUMROAD-CACHED-KEY'), env, fetchImpl);
  const second = await authenticate(req('GUMROAD-CACHED-KEY'), env, fetchImpl);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(counter.calls, 1);
});

test('usage for an invalid key is null', async () => {
  const usage = await getUsage('bogus-key-456', envWith(), gumroadFetch(null));
  assert.equal(usage, null);
});
