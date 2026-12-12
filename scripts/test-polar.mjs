// Local tests for src/polar.js. Run: node scripts/test-polar.mjs
// Mock KV + self-signed Polar payloads (both secret schemes).

import { polarWebhook, verifyPolarSignature } from '../src/polar.js';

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

const SECRET_BYTES = crypto.getRandomValues(new Uint8Array(32));
const SECRET = 'whsec_' + Buffer.from(SECRET_BYTES).toString('base64');

async function sign(id, ts, body, scheme) {
  const keyBytes = scheme === 'standard'
    ? SECRET_BYTES
    : new TextEncoder().encode(SECRET);
  const key = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign(
    'HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`));
  return 'v1,' + Buffer.from(sig).toString('base64');
}

let evtSeq = 0;
async function deliver(env, event, { scheme = 'standard', id = null, ts = null, badSig = false } = {}) {
  const body = JSON.stringify(event);
  const evtId = id || `evt_${++evtSeq}`;
  const stamp = ts ?? Math.floor(Date.now() / 1000);
  let signature = await sign(evtId, stamp, body, scheme);
  if (badSig) signature = 'v1,' + Buffer.from(new Uint8Array(32)).toString('base64');
  const req = new Request('https://x/license/polar-webhook', {
    method: 'POST',
    headers: {
      'webhook-id': evtId,
      'webhook-timestamp': String(stamp),
      'webhook-signature': signature,
      'content-type': 'application/json',
    },
    body,
  });
  const res = await polarWebhook(req, env);
  return { status: res.status, json: await res.json() };
}

const PERIOD_END = new Date(Date.now() + 30 * 86400e3).toISOString();
const TRIAL_END = new Date(Date.now() + 7 * 86400e3).toISOString();
const sub = (over = {}) => ({
  id: 'sub_123',
  status: 'active',
  product_id: 'prod_monthly',
  customer_id: 'cus_1',
  customer: { email: 'buyer@example.com' },
  recurring_interval: 'month',
  current_period_end: PERIOD_END,
  cancel_at_period_end: false,
  ...over,
});

// 1. Missing secret -> 503, nothing stored
{
  const env = mockEnv();
  const r = await deliver(env, { type: 'subscription.active', data: sub() });
  check('missing secret returns 503', r.status === 503);
  check('missing secret stores nothing', env.store.size === 0);
}

// 2. Bad signature -> 403
{
  const env = mockEnv({ POLAR_WEBHOOK_SECRET: SECRET });
  const r = await deliver(env, { type: 'subscription.active', data: sub() }, { badSig: true });
  check('bad signature returns 403', r.status === 403);
  check('bad signature stores no key', ![...env.store.keys()].some((k) => k.startsWith('license:')));
}

// 3. Stale timestamp -> 403
{
  const env = mockEnv({ POLAR_WEBHOOK_SECRET: SECRET });
  const r = await deliver(env, { type: 'subscription.active', data: sub() },
    { ts: Math.floor(Date.now() / 1000) - 3600 });
  check('stale timestamp returns 403', r.status === 403);
}

// 4. Valid subscription.active issues a key (standard scheme)
const env = mockEnv({ POLAR_WEBHOOK_SECRET: SECRET });
{
  const r = await deliver(env, { type: 'subscription.active', data: sub() });
  check('active issues key (200)', r.status === 200 && r.json.action === 'issued');
  const key = env.store.get('polar-sub:sub_123');
  check('key indexed by subscription', /^JARVIS-/.test(key || ''));
  const rec = JSON.parse(env.store.get('license:' + key));
  check('record active monthly', rec.status === 'active' && rec.plan === 'monthly');
  check('record expiry = period end', rec.expires === PERIOD_END);
  check('record email + polar ids', rec.email === 'buyer@example.com'
    && rec.polarSubscriptionId === 'sub_123' && rec.maxMachines === 2);
  const queued = [...env.store.keys()].filter((k) => k.startsWith('key-email:'));
  check('key email queued once', queued.length === 1);
}

// 5. Duplicate event id -> idempotent, no second key
{
  const before = [...env.store.keys()].filter((k) => k.startsWith('license:')).length;
  const r1 = await deliver(env, { type: 'subscription.updated', data: sub() }, { id: 'evt_dup' });
  const r2 = await deliver(env, { type: 'subscription.updated', data: sub() }, { id: 'evt_dup' });
  const after = [...env.store.keys()].filter((k) => k.startsWith('license:')).length;
  check('duplicate event reported', r2.json.action === 'duplicate');
  check('duplicate event issues no new key', before === after && r1.status === 200);
}

// 6. Legacy secret scheme also verifies
{
  const env2 = mockEnv({ POLAR_WEBHOOK_SECRET: SECRET });
  const r = await deliver(env2, { type: 'subscription.active', data: sub({ id: 'sub_legacy' }) },
    { scheme: 'legacy' });
  check('legacy scheme accepted', r.status === 200 && r.json.action === 'issued');
}

// 7. Trial start issues with trial expiry; yearly by interval
{
  const env3 = mockEnv({ POLAR_WEBHOOK_SECRET: SECRET });
  const r = await deliver(env3, {
    type: 'subscription.created',
    data: sub({
      id: 'sub_trial', status: 'trialing', recurring_interval: 'year',
      product_id: 'prod_yearly', trial_end: TRIAL_END, current_period_end: TRIAL_END,
    }),
  });
  const key = env3.store.get('polar-sub:sub_trial');
  const rec = JSON.parse(env3.store.get('license:' + key));
  check('trial issues yearly key', r.json.action === 'issued' && rec.plan === 'yearly');
  check('trial expiry = trial end', rec.expires === TRIAL_END);
}

// 8. Incomplete subscription issues nothing yet
{
  const env4 = mockEnv({ POLAR_WEBHOOK_SECRET: SECRET });
  const r = await deliver(env4, {
    type: 'subscription.created', data: sub({ id: 'sub_inc', status: 'incomplete' }),
  });
  check('incomplete ignored', r.json.action === 'ignored'
    && !env4.store.has('polar-sub:sub_inc'));
}

// 9. Cancel at period end keeps key; revoked at period end revokes
{
  const key = env.store.get('polar-sub:sub_123');
  const r1 = await deliver(env, {
    type: 'subscription.canceled',
    data: sub({ cancel_at_period_end: true }),
  });
  let rec = JSON.parse(env.store.get('license:' + key));
  check('cancel-at-period-end keeps Pro', r1.json.action === 'kept-until-period-end'
    && rec.status === 'active');
  const r2 = await deliver(env, {
    type: 'subscription.revoked', data: sub({ status: 'canceled' }),
  });
  rec = JSON.parse(env.store.get('license:' + key));
  check('revoked revokes key', r2.json.action === 'revoked' && rec.status === 'revoked');
  // uncanceled revives the same key
  const r3 = await deliver(env, { type: 'subscription.uncanceled', data: sub() });
  rec = JSON.parse(env.store.get('license:' + key));
  check('uncanceled revives same key', r3.json.action === 'synced' && rec.status === 'active');
}

// 10. Renewal order.paid extends expiry
{
  const key = env.store.get('polar-sub:sub_123');
  const before = JSON.parse(env.store.get('license:' + key)).expires;
  const r = await deliver(env, {
    type: 'order.paid',
    data: {
      id: 'ord_1', subscription_id: 'sub_123', product_id: 'prod_monthly',
      customer_id: 'cus_1', customer: { email: 'buyer@example.com' },
      billing_reason: 'subscription_cycle', status: 'paid',
    },
  });
  const after = JSON.parse(env.store.get('license:' + key)).expires;
  check('renewal extends expiry', r.json.action === 'extended' && after > before);
}

// 11. Refund revokes
{
  const key = env.store.get('polar-sub:sub_123');
  const r = await deliver(env, {
    type: 'order.refunded',
    data: { id: 'ord_1', subscription_id: 'sub_123', status: 'refunded' },
  });
  const rec = JSON.parse(env.store.get('license:' + key));
  check('refund revokes key', r.json.action === 'revoked' && rec.status === 'revoked');
}

// 12. Product-id env mapping wins over interval
{
  const env5 = mockEnv({
    POLAR_WEBHOOK_SECRET: SECRET,
    POLAR_PRODUCT_MONTHLY: 'prod_m', POLAR_PRODUCT_YEARLY: 'prod_y',
  });
  await deliver(env5, {
    type: 'subscription.active',
    data: sub({ id: 'sub_map', product_id: 'prod_y', recurring_interval: 'month' }),
  });
  const key = env5.store.get('polar-sub:sub_map');
  const rec = JSON.parse(env5.store.get('license:' + key));
  check('product id mapping wins', rec.plan === 'yearly');
}

// 13. Unknown event ignored with 200; past_due keeps key
{
  const r = await deliver(env, { type: 'checkout.created', data: { id: 'chk_1' } });
  check('unknown event ignored 200', r.status === 200 && r.json.action === 'ignored');
  const env6 = mockEnv({ POLAR_WEBHOOK_SECRET: SECRET });
  await deliver(env6, { type: 'subscription.active', data: sub({ id: 'sub_pd' }) });
  const r2 = await deliver(env6, {
    type: 'subscription.past_due', data: sub({ id: 'sub_pd', status: 'past_due' }),
  });
  const key = env6.store.get('polar-sub:sub_pd');
  const rec = JSON.parse(env6.store.get('license:' + key));
  check('past_due keeps Pro during grace', r2.json.action === 'kept-past-due'
    && rec.status === 'active');
}

// 14. verifyPolarSignature direct: rotation list with one good entry
{
  const body = '{"type":"x"}';
  const ts = Math.floor(Date.now() / 1000);
  const good = await sign('evt_rot', ts, body, 'standard');
  const headers = new Headers({
    'webhook-id': 'evt_rot',
    'webhook-timestamp': String(ts),
    'webhook-signature': `v1,${Buffer.from(new Uint8Array(32)).toString('base64')} ${good}`,
  });
  check('rotation list accepted', await verifyPolarSignature(body, headers, SECRET));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
