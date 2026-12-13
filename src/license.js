// Jarvis Pro license keys, verified against this Worker's own KV store.
//
// No third-party billing. Keys are issued by hand after a payment is
// confirmed, and the app only ever talks to this Worker. The license key
// itself is the secret; verification is public, issuance is not done here
// (keys are written to KV through the Cloudflare API, not through an
// endpoint), so there is no admin secret to steal from the Worker.
//
// KV record (key: `license:<KEY>`, value: JSON):
//   { plan, status, created, expires, machines, maxMachines, email, note }
//   plan: "monthly" | "yearly" | "lifetime"
//   status: "active" | "revoked"
//   expires: ISO date string, or null for lifetime
//   machines: machine ids the key has been used on (max maxMachines)
//
// Keys bought on Gumroad are verified in gumroad.js instead; this module
// routes by key shape and keeps the own-key path unchanged.

import { verifyGumroadLicense } from './gumroad.js';

const KEY_PREFIX = 'license:';
const MAX_MACHINES_DEFAULT = 2;

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

export function makeLicenseKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let body = '';
  for (const b of bytes) body += ALPHABET[b % ALPHABET.length];
  const groups = [body.slice(0, 4), body.slice(4, 8), body.slice(8, 12), body.slice(12, 16)];
  return 'JARVIS-' + groups.join('-');
}

export function expiryForPlan(plan, now = new Date()) {
  if (plan === 'lifetime') return null;
  const d = new Date(now);
  if (plan === 'yearly') d.setFullYear(d.getFullYear() + 1);
  else d.setDate(d.getDate() + 30); // monthly
  return d.toISOString();
}

function normalizeKey(key) {
  return String(key || '').trim().toUpperCase();
}

/// Verify a license key for one machine. Binds the machine on first use
/// (up to maxMachines). Returns { valid, plan, expires, reason? }.
export async function verifyLicense(key, machineId, env) {
  const k = normalizeKey(key);
  if (!k.startsWith('JARVIS-') || k.length !== 26) {
    // Not an own-issued key: a Gumroad license key from the Jarvis
    // membership. Gumroad keys are case-sensitive in principle and the
    // app already uppercases input, so pass the trimmed original through.
    return verifyGumroadLicense(String(key || '').trim(), machineId, env);
  }
  const raw = await env.LICENSES.get(KEY_PREFIX + k);
  if (!raw) return { valid: false, reason: 'unknown key' };
  let rec;
  try {
    rec = JSON.parse(raw);
  } catch {
    return { valid: false, reason: 'bad record' };
  }
  if (rec.status !== 'active') return { valid: false, reason: 'revoked' };
  if (rec.expires && new Date(rec.expires) <= new Date()) {
    return { valid: false, reason: 'expired' };
  }
  const machines = Array.isArray(rec.machines) ? rec.machines : [];
  const machine = String(machineId || '').trim();
  if (machine && !machines.includes(machine)) {
    const max = rec.maxMachines || MAX_MACHINES_DEFAULT;
    if (machines.length >= max) {
      return { valid: false, reason: 'too many machines' };
    }
    machines.push(machine);
    rec.machines = machines;
    await env.LICENSES.put(KEY_PREFIX + k, JSON.stringify(rec));
  }
  return { valid: true, plan: rec.plan, expires: rec.expires || null };
}

/// Check an own-issued key without binding any machine (API-key use:
/// downloads). Same record rules as verifyLicense, no writes.
/// Returns { valid, plan, expires } or { valid: false, reason }.
export async function checkOwnLicense(key, env) {
  const k = normalizeKey(key);
  if (!k.startsWith('JARVIS-') || k.length !== 26) {
    return { valid: false, reason: 'unknown key' };
  }
  if (!env || !env.LICENSES) {
    return { valid: false, reason: 'verification unavailable' };
  }
  let raw;
  try {
    raw = await env.LICENSES.get(KEY_PREFIX + k);
  } catch {
    return { valid: false, reason: 'verification unavailable' };
  }
  if (!raw) return { valid: false, reason: 'unknown key' };
  let rec;
  try {
    rec = JSON.parse(raw);
  } catch {
    return { valid: false, reason: 'bad record' };
  }
  if (rec.status !== 'active') return { valid: false, reason: 'revoked' };
  if (rec.expires && new Date(rec.expires) <= new Date()) {
    return { valid: false, reason: 'expired' };
  }
  return { valid: true, plan: rec.plan, expires: rec.expires || null };
}

// --- Pro orders (from the landing page order form) ---
//
// Anyone may place an order; payment is confirmed by hand and the key is
// emailed after. Orders live in the same KV under `order:<unix-ms>-<rand>`:
//   { name, email, plan, message, status: "pending"|"done", created }
// plan here is only "monthly" | "yearly" (the page does not sell lifetime).

const ORDER_PREFIX = 'order:';
const ORDER_RL_PREFIX = 'order-rl:';
const ORDER_RL_LIMIT = 10; // orders per IP per hour
const ORDER_RL_TTL = 3600; // seconds

function cleanString(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length > max ? null : s;
}

/// Validate an order body. Returns { ok, order } or { ok: false, reason }.
export function validateOrder(body) {
  if (!body || typeof body !== 'object') return { ok: false, reason: 'bad request' };
  const name = cleanString(body.name, 100);
  if (!name) return { ok: false, reason: 'name is required' };
  const email = cleanString(body.email, 254);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, reason: 'a valid email is required' };
  }
  const plan = body.plan;
  if (plan !== 'monthly' && plan !== 'yearly') {
    return { ok: false, reason: 'plan must be monthly or yearly' };
  }
  let message = '';
  if (body.message !== undefined && body.message !== null && body.message !== '') {
    message = cleanString(body.message, 1000);
    if (message === null) return { ok: false, reason: 'message is too long' };
  }
  return { ok: true, order: { name, email, plan, message } };
}

/// Store one order. Returns { received, reason?, httpStatus? }.
/// The hidden "website" field is a honeypot: real visitors never fill it,
/// so a non-empty value gets a success answer and nothing is stored.
export async function createOrder(body, env, ip) {
  if (body && typeof body.website === 'string' && body.website.trim() !== '') {
    return { received: true };
  }
  const v = validateOrder(body);
  if (!v.ok) return { received: false, reason: v.reason };
  // Per-IP rate limit. Approximate (KV is eventually consistent) and fails
  // open: a KV hiccup must not lose a real order.
  if (ip) {
    try {
      const rlKey = ORDER_RL_PREFIX + ip;
      const count = parseInt((await env.LICENSES.get(rlKey)) || '0', 10) || 0;
      if (count >= ORDER_RL_LIMIT) {
        return {
          received: false,
          reason: 'too many orders, please try again later',
          httpStatus: 429,
        };
      }
      await env.LICENSES.put(rlKey, String(count + 1), { expirationTtl: ORDER_RL_TTL });
    } catch { /* fail open */ }
  }
  const rand = [...crypto.getRandomValues(new Uint8Array(4))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const key = ORDER_PREFIX + Date.now() + '-' + rand;
  const rec = { ...v.order, status: 'pending', created: new Date().toISOString() };
  await env.LICENSES.put(key, JSON.stringify(rec));
  return { received: true };
}
