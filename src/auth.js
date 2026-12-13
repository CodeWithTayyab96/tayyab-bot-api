// API-key authentication for /api/*.
//
// Two tiers:
// - Demo key `tayyab` (public): 30/min, 300/hour, 3,000/day, shared
//   by everyone who knows it.
// - Jarvis Pro license key: 60/min, 1,000/hour, 10,000/day per key.
//   The same key a buyer pastes into Jarvis Settings (Gumroad
//   membership key or own-issued JARVIS- key) works here as the API
//   key, so a Pro copy downloads without a separate key to obtain.
//
// License checks here never bind a machine (that is /license/verify's
// job) and never increment Gumroad's use count. Results are cached
// in memory per key hash (valid 1 hour, invalid 5 minutes, Gumroad
// outage 1 minute), so downloads do not call Gumroad every time and
// key-guessing stays cheap to refuse. Counters are in-memory per
// isolate, as the demo counters always were: approximate, and reset
// on deploy or restart. Raw license keys are never stored; cache and
// counter keys are SHA-256 hashes.

import { checkOwnLicense } from './license.js';
import { lookupGumroadPurchase, mapGumroadPurchase, sha256Hex } from './gumroad.js';

const DEMO_KEY = 'tayyab';
export const DEMO_LIMITS = { minute: 30, hour: 300, day: 3000 };
export const PRO_LIMITS = { minute: 60, hour: 1000, day: 10000 };

const usageStore = new Map(); // counter key -> { name, tier, counters, windows }
const verifyCache = new Map(); // sha256(apikey) -> { valid, plan, reason, until }
const CACHE_MAX = 5000;
const VALID_CACHE_MS = 3_600_000;
const INVALID_CACHE_MS = 300_000;
const UNAVAILABLE_CACHE_MS = 60_000;

function keyData(counterKey, name, tier) {
  if (!usageStore.has(counterKey)) {
    usageStore.set(counterKey, {
      name,
      tier,
      counters: { minute: 0, hour: 0, day: 0, total: 0 },
      windows: { minute: Date.now(), hour: Date.now(), day: Date.now() },
    });
  }
  return usageStore.get(counterKey);
}

function isOwnKeyShape(apikey) {
  const k = String(apikey || '').trim().toUpperCase();
  return k.startsWith('JARVIS-') && k.length === 26;
}

/// Resolve an API key to its tier without consuming quota.
/// Returns { tier, plan, counterKey } for a usable key, or
/// { status, error } for a refusal. A Gumroad outage is a 503, never
/// a 401: a paying user must not be told their key is invalid.
export async function resolveKey(apikey, env, fetchImpl = fetch) {
  if (apikey === DEMO_KEY) {
    return { tier: 'demo', plan: null, counterKey: 'demo' };
  }
  // Own keys are case-insensitive (license.js uppercases them);
  // Gumroad keys are case-sensitive, so hash the trimmed original.
  const hashInput = isOwnKeyShape(apikey)
    ? String(apikey).trim().toUpperCase()
    : String(apikey).trim();
  const hash = await sha256Hex(hashInput);

  const cached = verifyCache.get(hash);
  if (cached && cached.until > Date.now()) {
    if (cached.valid) {
      return { tier: 'pro', plan: cached.plan, counterKey: 'pro:' + hash };
    }
    if (cached.reason === 'verification unavailable') {
      return { status: 503, error: 'License verification unavailable, try again' };
    }
    return { status: 401, error: 'Invalid API key' };
  }

  let result;
  if (isOwnKeyShape(apikey)) {
    result = await checkOwnLicense(apikey, env);
  } else {
    const looked = await lookupGumroadPurchase(apikey, env, fetchImpl);
    result = looked.ok
      ? mapGumroadPurchase(looked.purchase)
      : { valid: false, reason: looked.reason };
  }

  if (verifyCache.size >= CACHE_MAX) verifyCache.clear();
  const ttl = result.valid
    ? VALID_CACHE_MS
    : result.reason === 'verification unavailable'
      ? UNAVAILABLE_CACHE_MS
      : INVALID_CACHE_MS;
  verifyCache.set(hash, {
    valid: !!result.valid,
    plan: result.plan || null,
    reason: result.reason || null,
    until: Date.now() + ttl,
  });

  if (result.valid) {
    return { tier: 'pro', plan: result.plan || null, counterKey: 'pro:' + hash };
  }
  if (result.reason === 'verification unavailable') {
    return { status: 503, error: 'License verification unavailable, try again' };
  }
  return { status: 401, error: 'Invalid API key' };
}

export async function authenticate(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);
  const apikey = url.searchParams.get('apikey') || request.headers.get('X-API-Key');
  if (!apikey) return { ok: false, status: 401, error: 'Missing API key' };

  const resolved = await resolveKey(apikey, env, fetchImpl);
  if (!resolved.tier) {
    return { ok: false, status: resolved.status, error: resolved.error };
  }
  const limits = resolved.tier === 'pro' ? PRO_LIMITS : DEMO_LIMITS;
  const data = keyData(
    resolved.counterKey,
    resolved.tier === 'pro' ? 'Jarvis Pro' : 'Demo Key',
    resolved.tier,
  );

  const now = Date.now();
  if (now - data.windows.minute > 60_000) { data.counters.minute = 0; data.windows.minute = now; }
  if (now - data.windows.hour > 3_600_000) { data.counters.hour = 0; data.windows.hour = now; }
  if (now - data.windows.day > 86_400_000) { data.counters.day = 0; data.windows.day = now; }

  if (data.counters.minute >= limits.minute)
    return { ok: false, status: 429, error: 'Rate limit exceeded (per-minute)' };
  if (data.counters.hour >= limits.hour)
    return { ok: false, status: 429, error: 'Rate limit exceeded (per-hour)' };
  if (data.counters.day >= limits.day)
    return { ok: false, status: 429, error: 'Rate limit exceeded (per-day)' };

  data.counters.minute++;
  data.counters.hour++;
  data.counters.day++;
  data.counters.total++;

  return { ok: true, apikey, tier: resolved.tier, plan: resolved.plan };
}

/// Usage for /api/usage. Does not consume quota. Returns null for an
/// invalid key, { unavailable: true } during a verification outage.
export async function getUsage(apikey, env, fetchImpl = fetch) {
  const resolved = await resolveKey(apikey, env, fetchImpl);
  if (!resolved.tier) {
    return resolved.status === 503 ? { unavailable: true } : null;
  }
  const limits = resolved.tier === 'pro' ? PRO_LIMITS : DEMO_LIMITS;
  const data = keyData(
    resolved.counterKey,
    resolved.tier === 'pro' ? 'Jarvis Pro' : 'Demo Key',
    resolved.tier,
  );

  const now = Date.now();
  const minute = (now - data.windows.minute > 60_000) ? 0 : data.counters.minute;
  const hour = (now - data.windows.hour > 3_600_000) ? 0 : data.counters.hour;
  const day = (now - data.windows.day > 86_400_000) ? 0 : data.counters.day;

  return {
    name: data.name,
    tier: resolved.tier,
    plan: resolved.plan,
    active: true,
    usage: { minute, hour, day, total: data.counters.total },
    limits,
  };
}
