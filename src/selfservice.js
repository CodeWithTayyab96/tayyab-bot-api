// Buyer self-service for Jarvis Pro keys, Oyenza-style: the server
// decides Pro, the app/page only asks. No accounts: the license key is
// the credential, and the Gumroad purchase email is the proof for the
// one destructive action (machine reset).
//
// POST /license/pro            { key }        -> { pro, plan, expires }
//   Mirror of Oyenza's GET /island/pro {"pro": bool}, plus plan/expiry.
// POST /license/status         { key }        -> { valid, plan, expires,
//   machinesUsed, maxMachines, source } ; binds no machine.
// POST /license/reset-machines { key, email } -> { reset, machinesUsed }
//   Clears bound computers so a buyer who changed PC is not stuck.
//   Proof: email must match the Gumroad sale email (from the license
//   verify response) or the email on an own-issued JARVIS key record.
//   Rate-limited per IP; failures are generic ("proof failed") so the
//   endpoint cannot be used to probe which email bought a key.
//
// Key recovery by email is deliberately absent: Gumroad lookup by email
// needs the creator token, and returning a key to an unauthenticated
// caller would hand keys to strangers. Buyers recover from their
// Gumroad receipt email / Library. See oyenza-server-research.md.

import {
  lookupGumroadPurchase,
  mapGumroadPurchase,
  sha256Hex,
  GUMROAD_KV_PREFIX,
  GUMROAD_MAX_MACHINES,
} from './gumroad.js';

const RESET_RL_PREFIX = 'reset-rl:';
const RESET_RL_LIMIT = 5; // attempts per IP per hour
const RESET_RL_TTL = 3600;

function isOwnKey(key) {
  const k = String(key || '').trim().toUpperCase();
  return k.startsWith('JARVIS-') && k.length === 26 ? k : null;
}

async function ownRecord(key, env) {
  const k = isOwnKey(key);
  if (!k) return null;
  const raw = await env.LICENSES.get('license:' + k);
  if (!raw) return { key: k, rec: null };
  try {
    return { key: k, rec: JSON.parse(raw) };
  } catch {
    return { key: k, rec: null };
  }
}

function ownStatus(rec) {
  if (!rec) return { valid: false, reason: 'unknown key' };
  if (rec.status !== 'active') return { valid: false, reason: 'revoked' };
  if (rec.expires && new Date(rec.expires) <= new Date()) {
    return { valid: false, reason: 'expired' };
  }
  return { valid: true, plan: rec.plan, expires: rec.expires || null };
}

/// Status for either key kind, binding nothing.
export async function licenseStatus(key, env, fetchImpl = fetch) {
  const own = await ownRecord(key, env);
  if (own) {
    const s = ownStatus(own.rec);
    if (!s.valid) return { ...s, source: 'jarvis' };
    const machines = Array.isArray(own.rec.machines) ? own.rec.machines : [];
    return {
      ...s,
      machinesUsed: machines.length,
      maxMachines: own.rec.maxMachines || 2,
      source: 'jarvis',
    };
  }
  const looked = await lookupGumroadPurchase(key, env, fetchImpl);
  if (!looked.ok) return { valid: false, reason: looked.reason, source: 'gumroad' };
  const mapped = mapGumroadPurchase(looked.purchase);
  if (!mapped.valid) return { ...mapped, source: 'gumroad' };
  let machinesUsed = 0;
  if (env && env.LICENSES) {
    try {
      const raw = await env.LICENSES.get(
        GUMROAD_KV_PREFIX + (await sha256Hex(String(key).trim())));
      if (raw) {
        const rec = JSON.parse(raw);
        machinesUsed = Array.isArray(rec.machines) ? rec.machines.length : 0;
      }
    } catch { /* status still answers */ }
  }
  return {
    ...mapped,
    machinesUsed,
    maxMachines: GUMROAD_MAX_MACHINES,
    source: 'gumroad',
  };
}

/// Oyenza-shaped Pro boolean.
export async function licensePro(key, env, fetchImpl = fetch) {
  const s = await licenseStatus(key, env, fetchImpl);
  return {
    pro: !!s.valid,
    plan: s.valid ? s.plan : null,
    expires: s.valid ? s.expires : null,
  };
}

function emailMatches(a, b) {
  return typeof a === 'string' && typeof b === 'string'
    && a.trim().toLowerCase() === b.trim().toLowerCase()
    && a.trim().length > 0;
}

/// Clear bound machines after email proof. Returns
/// { reset: true, machinesUsed: 0 } or { reset: false, reason, httpStatus? }.
export async function resetMachines(key, email, env, ip, fetchImpl = fetch) {
  if (ip && env && env.LICENSES) {
    try {
      const rlKey = RESET_RL_PREFIX + ip;
      const count = parseInt((await env.LICENSES.get(rlKey)) || '0', 10) || 0;
      if (count >= RESET_RL_LIMIT) {
        return { reset: false, reason: 'too many attempts, please try again later', httpStatus: 429 };
      }
      await env.LICENSES.put(rlKey, String(count + 1), { expirationTtl: RESET_RL_TTL });
    } catch { /* fail open on KV hiccup, proof still required */ }
  }
  if (!email || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return { reset: false, reason: 'proof failed' };
  }

  const own = await ownRecord(key, env);
  if (own) {
    const s = ownStatus(own.rec);
    if (!s.valid) return { reset: false, reason: s.reason };
    if (!emailMatches(own.rec.email, email)) {
      return { reset: false, reason: 'proof failed' };
    }
    own.rec.machines = [];
    await env.LICENSES.put('license:' + own.key, JSON.stringify(own.rec));
    return { reset: true, machinesUsed: 0, source: 'jarvis' };
  }

  const looked = await lookupGumroadPurchase(key, env, fetchImpl);
  if (!looked.ok) return { reset: false, reason: looked.reason };
  const mapped = mapGumroadPurchase(looked.purchase);
  if (!mapped.valid) return { reset: false, reason: mapped.reason };
  if (!emailMatches(looked.purchase.email, email)) {
    return { reset: false, reason: 'proof failed' };
  }
  const kvKey = GUMROAD_KV_PREFIX + (await sha256Hex(String(key).trim()));
  let rec = {};
  try {
    const raw = await env.LICENSES.get(kvKey);
    if (raw) rec = JSON.parse(raw);
  } catch { /* fresh record below */ }
  rec.machines = [];
  rec.maxMachines = GUMROAD_MAX_MACHINES;
  rec.plan = mapped.plan;
  rec.lastResetAt = new Date().toISOString();
  await env.LICENSES.put(kvKey, JSON.stringify(rec));
  return { reset: true, machinesUsed: 0, source: 'gumroad' };
}
