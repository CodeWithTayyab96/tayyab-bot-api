// Polar checkout -> Jarvis Pro license keys.
//
// Polar (polar.sh) is the merchant of record: it runs the card checkout,
// subscriptions and free trials, and notifies this Worker by webhook.
// Keys stay ours: issued here, stored in the same KV as hand-issued keys
// (see license.js), verified by the app against /license/verify. Polar
// never sees the key format and cannot grant Pro by itself.
//
// Endpoint: POST /license/polar-webhook
//   Env (Worker secrets/vars, set once his Polar account exists):
//     POLAR_WEBHOOK_SECRET   whsec_... from Polar Settings -> Webhooks.
//                            Missing -> 503, nothing is processed.
//     POLAR_PRODUCT_MONTHLY  Polar product id of the monthly plan (optional)
//     POLAR_PRODUCT_YEARLY   Polar product id of the yearly plan (optional)
//   Plan mapping: product id match wins; otherwise the subscription's
//   recurring_interval (month -> monthly, year -> yearly) decides, so the
//   endpoint works even before the product ids are configured.
//
// KV records written here (same LICENSES namespace):
//   license:<KEY>        the key record (shape in license.js, plus
//                        source/polarSubscriptionId/polarCustomerId)
//   polar-sub:<subId>    -> license key for that Polar subscription
//   polar-event:<evtId>  processed webhook ids (idempotency, 30d TTL)
//   key-email:<ts>-<r>   queued "email this key" jobs (see queueKeyEmail)
//
// Signature: Standard Webhooks. Headers webhook-id, webhook-timestamp,
// webhook-signature ("v1,<base64 HMAC-SHA256>" over
// "{id}.{timestamp}.{raw body}"). Polar changed the HMAC key derivation
// on 2026-09-08: newer secrets use the base64 after "whsec_" as the key,
// older ones the UTF-8 bytes of the whole secret. Like Polar's SDK, both
// derivations are tried, so either secret works.

import { makeLicenseKey, expiryForPlan } from './license.js';

const KEY_PREFIX = 'license:';
const SUB_PREFIX = 'polar-sub:';
const EVENT_PREFIX = 'polar-event:';
const EMAIL_PREFIX = 'key-email:';
const EVENT_TTL = 30 * 24 * 3600; // seconds
const TIMESTAMP_TOLERANCE = 300; // seconds, per Standard Webhooks
const MAX_MACHINES = 2;

// --- signature verification ---

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/// Candidate HMAC keys for a whsec_ secret, newest scheme first.
function candidateKeys(secret) {
  const keys = [];
  if (secret.startsWith('whsec_')) {
    try {
      const decoded = base64ToBytes(secret.slice('whsec_'.length));
      if (decoded.length > 0) keys.push(decoded);
    } catch { /* not base64: only the legacy derivation applies */ }
  }
  keys.push(new TextEncoder().encode(secret));
  return keys;
}

/// Verify a Polar webhook signature against the RAW body.
/// headers: a Headers object (or anything with .get(name)).
export async function verifyPolarSignature(rawBody, headers, secret, nowSeconds) {
  const id = headers.get('webhook-id');
  const timestamp = headers.get('webhook-timestamp');
  const signature = headers.get('webhook-signature');
  if (!id || !timestamp || !signature || !secret) return false;
  const ts = parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) return false;
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > TIMESTAMP_TOLERANCE) return false;

  const signed = new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`);
  // Header is a space-separated list of "v1,<base64>" entries (rotation).
  const entries = signature.split(' ')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('v1,'))
    .map((part) => part.slice(3));
  if (entries.length === 0) return false;

  for (const keyBytes of candidateKeys(secret)) {
    const key = await crypto.subtle.importKey(
      'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
    );
    for (const entry of entries) {
      let sigBytes;
      try { sigBytes = base64ToBytes(entry); } catch { continue; }
      if (await crypto.subtle.verify('HMAC', key, sigBytes, signed)) return true;
    }
  }
  return false;
}

// --- plan / expiry mapping ---

/// Which Jarvis plan a Polar subscription (or order) is for.
/// Product-id env mapping first, recurring interval as the fallback.
export function planForPolar(data, env) {
  const productId = data?.product_id || data?.product?.id || null;
  if (productId && env?.POLAR_PRODUCT_MONTHLY && productId === env.POLAR_PRODUCT_MONTHLY) {
    return 'monthly';
  }
  if (productId && env?.POLAR_PRODUCT_YEARLY && productId === env.POLAR_PRODUCT_YEARLY) {
    return 'yearly';
  }
  const interval = data?.recurring_interval || data?.product?.recurring_interval || null;
  if (interval === 'month') return 'monthly';
  if (interval === 'year') return 'yearly';
  return null;
}

/// Key expiry for a subscription: Polar's own period end (during a trial
/// that is the trial end), so Pro lasts exactly as long as Polar says.
function expiryForSubscription(sub, plan) {
  const end = sub?.current_period_end || sub?.trial_end || sub?.ends_at || null;
  if (end && !Number.isNaN(Date.parse(end))) return new Date(end).toISOString();
  return expiryForPlan(plan || 'monthly');
}

function buyerEmail(data) {
  return data?.customer?.email || data?.customer_email || data?.email || null;
}

// --- key email (not sent yet) ---

/// TODO(email): send the key to the buyer. No Brevo API key is configured
/// on the Worker yet, so for now the job is queued in KV under
/// `key-email:<ts>-<rand>` as { email, key, plan, expires, status:
/// "pending", created } and logged. To enable sending: set the
/// BREVO_API_KEY Worker secret and replace this body with a Brevo
/// transactional email call (sender tayyabuq096@gmail.com, verified in
/// Brevo), then mark the job sent. Until then, queued jobs can be read
/// from KV and the key emailed by hand.
export async function queueKeyEmail(env, { email, key, plan, expires }) {
  const rand = [...crypto.getRandomValues(new Uint8Array(4))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const jobKey = EMAIL_PREFIX + Date.now() + '-' + rand;
  const job = {
    email: email || null,
    key,
    plan,
    expires: expires || null,
    status: 'pending',
    created: new Date().toISOString(),
  };
  await env.LICENSES.put(jobKey, JSON.stringify(job));
  console.log(`polar: queued key email for ${job.email || '(no email)'} plan=${plan}`);
  return jobKey;
}

// --- key issue / sync / revoke ---

async function readRecord(env, key) {
  const raw = await env.LICENSES.get(KEY_PREFIX + key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/// Make sure this subscription has an active key with the right expiry.
/// Issues (and queues the key email) only the first time; later calls just
/// sync plan/expiry/status, so duplicate or out-of-order events are safe.
async function ensureKey(env, sub) {
  const subId = sub.id;
  const plan = planForPolar(sub, env);
  const email = buyerEmail(sub);
  const expires = expiryForSubscription(sub, plan);

  const existingKey = await env.LICENSES.get(SUB_PREFIX + subId);
  if (existingKey) {
    const rec = await readRecord(env, existingKey);
    if (rec) {
      rec.status = 'active';
      if (plan) rec.plan = plan;
      rec.expires = expires;
      if (email) rec.email = email;
      rec.polarSubscriptionId = subId;
      if (sub.customer_id) rec.polarCustomerId = sub.customer_id;
      await env.LICENSES.put(KEY_PREFIX + existingKey, JSON.stringify(rec));
      return { action: 'synced', key: existingKey };
    }
    // Index points at a deleted record: fall through and issue afresh.
  }

  const key = makeLicenseKey();
  const rec = {
    plan: plan || 'monthly',
    status: 'active',
    created: new Date().toISOString(),
    expires,
    machines: [],
    maxMachines: MAX_MACHINES,
    email: email || null,
    note: `Polar subscription ${subId}`,
    source: 'polar',
    polarSubscriptionId: subId,
    polarCustomerId: sub.customer_id || null,
  };
  await env.LICENSES.put(KEY_PREFIX + key, JSON.stringify(rec));
  await env.LICENSES.put(SUB_PREFIX + subId, key);
  await queueKeyEmail(env, { email, key, plan: rec.plan, expires });
  return { action: 'issued', key };
}

/// Revoke the key for a subscription, if one exists. The index record is
/// kept so a later uncanceled/resumed event revives the same key.
async function revokeKey(env, subId, why) {
  if (!subId) return { action: 'ignored' };
  const key = await env.LICENSES.get(SUB_PREFIX + subId);
  if (!key) return { action: 'ignored' };
  const rec = await readRecord(env, key);
  if (!rec) return { action: 'ignored' };
  if (rec.status !== 'revoked') {
    rec.status = 'revoked';
    rec.note = `Polar subscription ${subId} (${why})`;
    await env.LICENSES.put(KEY_PREFIX + key, JSON.stringify(rec));
  }
  return { action: 'revoked', key };
}

/// Extend expiry after a paid renewal order. The order alone does not
/// carry the new period end, so extend from the later of now / current
/// expiry by one plan period; subscription.updated/cycled syncs the
/// exact Polar period end when it arrives.
async function extendKeyForOrder(env, order) {
  const subId = order.subscription_id;
  if (!subId) return { action: 'ignored' };
  const key = await env.LICENSES.get(SUB_PREFIX + subId);
  if (!key) {
    // Paid order before the subscription event landed: issue from the
    // order's own fields so the buyer is not left without a key.
    return ensureKey(env, {
      id: subId,
      product_id: order.product_id,
      customer_id: order.customer_id,
      customer: order.customer,
      recurring_interval: order.product?.recurring_interval,
    });
  }
  const rec = await readRecord(env, key);
  if (!rec) return { action: 'ignored' };
  const plan = planForPolar(order, env) || rec.plan || 'monthly';
  const base = rec.expires && new Date(rec.expires) > new Date()
    ? new Date(rec.expires)
    : new Date();
  rec.plan = plan;
  rec.status = 'active';
  rec.expires = expiryForPlan(plan, base);
  const email = buyerEmail(order);
  if (email) rec.email = email;
  await env.LICENSES.put(KEY_PREFIX + key, JSON.stringify(rec));
  return { action: 'extended', key };
}

// --- event handling ---

/// Apply one verified Polar event. Returns { action } for the response
/// and logs; never includes the key value.
export async function handlePolarEvent(event, env) {
  const type = event?.type;
  const data = event?.data || {};
  switch (type) {
    case 'subscription.created':
    case 'subscription.active':
    case 'subscription.uncanceled':
    case 'subscription.resumed': {
      // created can arrive while the first payment is still processing
      // (status incomplete): wait for active/trialing before issuing.
      if (data.status === 'trialing' || data.status === 'active') {
        return ensureKey(env, data);
      }
      return { action: 'ignored' };
    }
    case 'subscription.updated':
    case 'subscription.cycled': {
      // Catch-all sync from the subscription's own status. A scheduled
      // cancellation keeps status active with cancel_at_period_end, so
      // the key stays good until subscription.revoked at period end.
      if (data.status === 'trialing' || data.status === 'active') {
        return ensureKey(env, data);
      }
      if (data.status === 'canceled' || data.status === 'unpaid' || data.status === 'paused') {
        return revokeKey(env, data.id, `subscription ${data.status}`);
      }
      return { action: 'ignored' }; // incomplete / past_due: leave as-is
    }
    case 'subscription.canceled': {
      // Fires immediately on cancel. End-of-period cancels keep access
      // (status stays active/trialing); only an already-canceled status
      // loses Pro now.
      if (data.status === 'canceled') {
        return revokeKey(env, data.id, 'subscription canceled');
      }
      return { action: 'kept-until-period-end' };
    }
    case 'subscription.revoked':
      return revokeKey(env, data.id, 'subscription revoked');
    case 'subscription.paused':
      return revokeKey(env, data.id, 'subscription paused');
    case 'subscription.past_due':
      // Payment failed; Polar retries. Pro stays during the grace period
      // and subscription.revoked ends it if retries are exhausted.
      return { action: 'kept-past-due' };
    case 'order.paid': {
      if (data.subscription_id) return extendKeyForOrder(env, data);
      return { action: 'ignored' }; // one-time purchase: nothing to grant
    }
    case 'order.refunded':
      return revokeKey(env, data.subscription_id, 'order refunded');
    case 'refund.created': {
      // Refund object carries the order; subscription_id when present.
      // A refund with no subscription link cannot be matched to a key;
      // order.refunded (which has it) covers the same refund.
      if (data.subscription_id) return revokeKey(env, data.subscription_id, 'refund created');
      return { action: 'ignored' };
    }
    default:
      return { action: 'ignored' };
  }
}

// --- HTTP handler ---

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/// POST /license/polar-webhook. 503 until POLAR_WEBHOOK_SECRET is set,
/// 403 on a bad signature, 200 once the event is applied (or is a
/// duplicate). A 500 lets Polar retry (10 attempts over ~20 minutes).
export async function polarWebhook(request, env) {
  if (request.method !== 'POST') return json(405, { received: false, reason: 'POST only' });
  if (!env.POLAR_WEBHOOK_SECRET) {
    return json(503, { received: false, reason: 'webhook not configured' });
  }
  const rawBody = await request.text();
  const ok = await verifyPolarSignature(rawBody, request.headers, env.POLAR_WEBHOOK_SECRET);
  if (!ok) return json(403, { received: false, reason: 'bad signature' });

  let event;
  try { event = JSON.parse(rawBody); } catch {
    return json(400, { received: false, reason: 'bad JSON' });
  }

  const eventId = request.headers.get('webhook-id');
  if (eventId) {
    const seen = await env.LICENSES.get(EVENT_PREFIX + eventId);
    if (seen) return json(200, { received: true, action: 'duplicate' });
  }

  let result;
  try {
    result = await handlePolarEvent(event, env);
  } catch (err) {
    console.log(`polar: event ${event?.type} failed: ${err?.message || err}`);
    return json(500, { received: false, reason: 'handler error' });
  }

  if (eventId) {
    await env.LICENSES.put(
      EVENT_PREFIX + eventId,
      JSON.stringify({ type: event?.type || null, action: result.action, at: new Date().toISOString() }),
      { expirationTtl: EVENT_TTL },
    );
  }
  return json(200, { received: true, action: result.action });
}
