// Local tests for src/selfservice.js (pro / status / reset-machines).
// Run: node scripts/test-selfservice.mjs
// Mock KV + mocked Gumroad license-verify responses. No network.

import { licensePro, licenseStatus, resetMachines } from '../src/selfservice.js';
import { verifyGumroadLicense } from '../src/gumroad.js';
import { makeLicenseKey, expiryForPlan } from '../src/license.js';

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`ok   ${name}`); }
  else { failed++; console.log(`FAIL ${name}`); }
}

function mockEnv() {
  const store = new Map();
  return {
    store,
    LICENSES: {
      async get(k) { return store.has(k) ? store.get(k) : null; },
      async put(k, v) { store.set(k, v); },
      async delete(k) { store.delete(k); },
    },
  };
}

function purchase(over = {}) {
  return {
    sale_id: 'sale_1', subscription_id: 'sub_1', recurrence: 'monthly',
    email: 'Buyer@Example.com',
    refunded: false, chargebacked: false, disputed: false, dispute_won: false,
    subscription_ended_at: null, subscription_cancelled_at: null,
    subscription_failed_at: null,
    ...over,
  };
}

function mockFetch(body, status = 200) {
  return async () => ({ status, ok: status < 400, async json() { return body; } });
}

const KEY = 'ABCD1234-EFGH5678-IJKL9012-MNOP3456';
const goodFetch = mockFetch({ success: true, uses: 0, purchase: purchase() });

// --- status / pro: Gumroad key ---

{
  const env = mockEnv();
  // Bind two machines through the real verify path first.
  await verifyGumroadLicense(KEY, 'machine-1', env, goodFetch);
  await verifyGumroadLicense(KEY, 'machine-2', env, goodFetch);

  let r = await licenseStatus(KEY, env, goodFetch);
  check('status valid monthly, 2 machines used',
    r.valid && r.plan === 'monthly' && r.machinesUsed === 2
    && r.maxMachines === 2 && r.source === 'gumroad');

  r = await licensePro(KEY, env, goodFetch);
  check('pro true with plan/expiry', r.pro === true && r.plan === 'monthly' && !!r.expires);

  r = await licenseStatus(KEY, env,
    mockFetch({ success: true, purchase: purchase({ refunded: true }) }));
  check('status refunded -> invalid', !r.valid && r.reason === 'refunded');

  r = await licensePro(KEY, env, mockFetch({ success: false }, 404));
  check('pro false for unknown key', r.pro === false && r.plan === null);
}

// --- reset-machines: Gumroad key ---

{
  const env = mockEnv();
  await verifyGumroadLicense(KEY, 'machine-1', env, goodFetch);
  await verifyGumroadLicense(KEY, 'machine-2', env, goodFetch);
  let r = await verifyGumroadLicense(KEY, 'machine-3', env, goodFetch);
  check('third machine refused before reset', !r.valid);

  r = await resetMachines(KEY, 'stranger@example.com', env, '1.2.3.4', goodFetch);
  check('wrong email -> proof failed, generic', !r.reset && r.reason === 'proof failed');
  r = await verifyGumroadLicense(KEY, 'machine-3', env, goodFetch);
  check('machines unchanged after failed proof', !r.valid);

  r = await resetMachines(KEY, 'buyer@example.com', env, '1.2.3.4', goodFetch);
  check('purchase email (case-insensitive) resets', r.reset && r.machinesUsed === 0);

  r = await licenseStatus(KEY, env, goodFetch);
  check('status shows 0 machines after reset', r.valid && r.machinesUsed === 0);
  r = await verifyGumroadLicense(KEY, 'new-pc', env, goodFetch);
  check('new PC binds after reset', r.valid);

  r = await resetMachines(KEY, 'not-an-email', env, '1.2.3.4', goodFetch);
  check('malformed email -> proof failed', !r.reset && r.reason === 'proof failed');

  r = await resetMachines(KEY, 'buyer@example.com', env, '1.2.3.4',
    mockFetch({ success: true, purchase: purchase({ refunded: true }) }));
  check('refunded key cannot reset', !r.reset && r.reason === 'refunded');
}

// --- rate limit ---

{
  const env = mockEnv();
  let r;
  for (let i = 0; i < 5; i++) {
    r = await resetMachines(KEY, 'buyer@example.com', env, '9.9.9.9', goodFetch);
  }
  check('first 5 resets allowed', r.reset === true);
  r = await resetMachines(KEY, 'buyer@example.com', env, '9.9.9.9', goodFetch);
  check('6th attempt in the hour -> 429', !r.reset && r.httpStatus === 429);
  r = await resetMachines(KEY, 'buyer@example.com', env, '8.8.8.8', goodFetch);
  check('different IP unaffected', r.reset === true);
}

// --- own JARVIS key ---

{
  const env = mockEnv();
  const key = makeLicenseKey();
  await env.LICENSES.put('license:' + key, JSON.stringify({
    plan: 'yearly', status: 'active', created: new Date().toISOString(),
    expires: expiryForPlan('yearly'), machines: ['a', 'b'], maxMachines: 2,
    email: 'owner@example.com', note: 'test',
  }));
  let r = await licenseStatus(key, env, goodFetch);
  check('own key status', r.valid && r.plan === 'yearly'
    && r.machinesUsed === 2 && r.source === 'jarvis');
  r = await resetMachines(key, 'wrong@example.com', env, '1.1.1.1', goodFetch);
  check('own key wrong email -> proof failed', !r.reset);
  r = await resetMachines(key.toLowerCase(), 'OWNER@example.com', env, '1.1.1.1', goodFetch);
  check('own key reset with record email', r.reset && r.source === 'jarvis');
  r = await licenseStatus(key, env, goodFetch);
  check('own key machines cleared', r.machinesUsed === 0);

  r = await licenseStatus('JARVIS-AAAA-BBBB-CCCC-DDDD', env, goodFetch);
  check('unknown own key status invalid', !r.valid && r.reason === 'unknown key');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
