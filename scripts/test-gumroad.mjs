// Local tests for src/gumroad.js + the license.js routing.
// Run: node scripts/test-gumroad.mjs
// Mock KV + mocked Gumroad license-verify responses. No network.

import { mapGumroadPurchase, verifyGumroadLicense } from '../src/gumroad.js';
import { verifyLicense, makeLicenseKey, expiryForPlan } from '../src/license.js';

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`ok   ${name}`); }
  else { failed++; console.log(`FAIL ${name}`); }
}

function mockEnv(extra = {}) {
  const store = new Map();
  return {
    store,
    LICENSES: {
      async get(k) { return store.has(k) ? store.get(k) : null; },
      async put(k, v) { store.set(k, v); },
      async delete(k) { store.delete(k); },
    },
    ...extra,
  };
}

const NOW = new Date('2026-12-12T12:00:00Z');
const FUTURE = '2027-01-09T12:00:00Z';
const PAST = '2026-12-01T12:00:00Z';

function purchase(over = {}) {
  return {
    sale_id: 'sale_1',
    subscription_id: 'sub_1',
    recurrence: 'monthly',
    refunded: false,
    chargebacked: false,
    disputed: false,
    dispute_won: false,
    subscription_ended_at: null,
    subscription_cancelled_at: null,
    subscription_failed_at: null,
    ...over,
  };
}

// --- mapGumroadPurchase (pure) ---

let r = mapGumroadPurchase(purchase(), NOW);
check('valid monthly', r.valid && r.plan === 'monthly');
check('active no end date -> 14-day recheck expiry',
  r.expires === new Date(NOW.getTime() + 14 * 86400_000).toISOString());

r = mapGumroadPurchase(purchase({ recurrence: 'yearly' }), NOW);
check('valid yearly', r.valid && r.plan === 'yearly');

r = mapGumroadPurchase(purchase({ recurrence: 'quarterly' }), NOW);
check('unknown recurrence fails closed', !r.valid && r.reason === 'unknown plan');

r = mapGumroadPurchase(purchase({ subscription_cancelled_at: FUTURE }), NOW);
check('cancelled, future end -> valid until end', r.valid && Date.parse(r.expires) === Date.parse(FUTURE));

r = mapGumroadPurchase(purchase({
  subscription_cancelled_at: FUTURE, subscription_ended_at: '2027-02-01T00:00:00Z',
}), NOW);
check('earliest future end date wins', r.valid && Date.parse(r.expires) === Date.parse(FUTURE));

for (const field of ['subscription_ended_at', 'subscription_cancelled_at', 'subscription_failed_at']) {
  r = mapGumroadPurchase(purchase({ [field]: PAST }), NOW);
  check(`past ${field} -> subscription ended`, !r.valid && r.reason === 'subscription ended');
}

r = mapGumroadPurchase(purchase({ refunded: true }), NOW);
check('refunded -> invalid', !r.valid && r.reason === 'refunded');
r = mapGumroadPurchase(purchase({ chargebacked: true }), NOW);
check('chargebacked -> invalid', !r.valid && r.reason === 'chargebacked');
r = mapGumroadPurchase(purchase({ disputed: true }), NOW);
check('unresolved dispute -> invalid', !r.valid && r.reason === 'disputed');
r = mapGumroadPurchase(purchase({ disputed: true, dispute_won: true }), NOW);
check('dispute won -> valid', r.valid);
r = mapGumroadPurchase(null, NOW);
check('missing purchase -> unknown key', !r.valid && r.reason === 'unknown key');

// --- verifyGumroadLicense (mocked fetch + KV) ---

function mockFetch(response, capture = {}) {
  return async (url, init) => {
    capture.url = url;
    capture.init = init;
    return {
      status: response.status ?? 200,
      ok: (response.status ?? 200) < 400,
      async json() { return response.body; },
    };
  };
}

const KEY = 'ABCD1234-EFGH5678-IJKL9012-MNOP3456';

{
  const env = mockEnv();
  const capture = {};
  const fetchImpl = mockFetch(
    { body: { success: true, uses: 0, purchase: purchase() } }, capture);
  r = await verifyGumroadLicense(KEY, 'machine-1', env, fetchImpl);
  check('gumroad key valid on machine 1', r.valid && r.plan === 'monthly');
  const sent = new URLSearchParams(capture.init.body);
  check('posts product_id + key, no uses increment',
    capture.url === 'https://api.gumroad.com/v2/licenses/verify'
    && sent.get('product_id') === 'I83Wmeh_oDWXU0T-Lt1T_w=='
    && sent.get('license_key') === KEY
    && sent.get('increment_uses_count') === 'false');
  check('raw key never in KV key name',
    [...env.store.keys()].every((k) => !k.includes(KEY))
    && [...env.store.keys()].some((k) => k.startsWith('gumroad-license:')));

  r = await verifyGumroadLicense(KEY, 'machine-2', env, fetchImpl);
  check('second machine valid', r.valid);
  r = await verifyGumroadLicense(KEY, 'machine-1', env, fetchImpl);
  check('same machine again valid', r.valid);
  r = await verifyGumroadLicense(KEY, 'machine-3', env, fetchImpl);
  check('third machine refused', !r.valid && r.reason === 'too many machines');
}

{
  const env = mockEnv();
  r = await verifyGumroadLicense(KEY, 'machine-1', env,
    mockFetch({ status: 404, body: { success: false } }));
  check('gumroad 404 -> unknown key', !r.valid && r.reason === 'unknown key');
  check('invalid key binds no machine', env.store.size === 0);

  r = await verifyGumroadLicense(KEY, 'machine-1', env,
    mockFetch({ body: { success: false, message: 'That license does not exist.' } }));
  check('success:false -> unknown key', !r.valid && r.reason === 'unknown key');

  r = await verifyGumroadLicense(KEY, 'machine-1', env,
    mockFetch({ body: { success: true, purchase: purchase({ refunded: true }) } }));
  check('refunded via fetch -> invalid, no machine bound',
    !r.valid && r.reason === 'refunded' && env.store.size === 0);

  r = await verifyGumroadLicense('short', 'machine-1', env,
    async () => { throw new Error('must not be called'); });
  check('garbage key -> bad key without network', !r.valid && r.reason === 'bad key');

  r = await verifyGumroadLicense(KEY, 'machine-1', env,
    async () => { throw new Error('network down'); });
  check('network failure -> verification unavailable',
    !r.valid && r.reason === 'verification unavailable');
}

// --- license.js routing: JARVIS path unchanged ---

{
  const env = mockEnv();
  const key = makeLicenseKey();
  await env.LICENSES.put('license:' + key, JSON.stringify({
    plan: 'monthly', status: 'active', created: NOW.toISOString(),
    expires: expiryForPlan('monthly', NOW), machines: [], maxMachines: 2,
    email: 'buyer@example.com', note: 'test',
  }));
  r = await verifyLicense(key.toLowerCase(), 'machine-1', env);
  check('own JARVIS key still verifies', r.valid && r.plan === 'monthly');
  r = await verifyLicense('JARVIS-AAAA-BBBB-CCCC-DDDD', 'machine-1', env);
  check('unknown JARVIS key still unknown key', !r.valid && r.reason === 'unknown key');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
