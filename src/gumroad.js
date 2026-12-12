// Jarvis Pro keys bought on Gumroad, verified against Gumroad's license API.
//
// The app only ever talks to this Worker. A buyer gets a Gumroad license
// key in their receipt/Library and pastes it into Jarvis Settings; the app
// sends it to POST /license/verify like an own-issued JARVIS- key, and
// verifyLicense() in license.js routes non-JARVIS-shaped keys here.
//
// Gumroad verify: POST https://api.gumroad.com/v2/licenses/verify with
// form fields product_id, license_key, increment_uses_count=false. No
// access token is required. success:true alone is not enough: refunded,
// chargebacked, disputed and the subscription end timestamps decide.
//
// subscription_ended_at / subscription_cancelled_at /
// subscription_failed_at are membership END dates (not the date cancel was
// requested), so a future date means access runs until then, and a past
// date means it is over. Renewing/restarting resets them to null.
//
// Machine limit: same 2-computer rule as own keys. The raw buyer key is
// never a KV key name; KV record `gumroad-license:<sha256-hex>` holds
// { machines, maxMachines, plan, lastVerifiedAt, saleId, subscriptionId }.

const GUMROAD_VERIFY_URL = 'https://api.gumroad.com/v2/licenses/verify';
const DEFAULT_PRODUCT_ID = 'I83Wmeh_oDWXU0T-Lt1T_w=='; // Jarvis on tayyabuzone
const KV_PREFIX = 'gumroad-license:';
const MAX_MACHINES = 2;
const RECHECK_DAYS = 14;

function parseDate(v) {
  if (!v || typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t);
}

/// Map a Gumroad `purchase` object to our verify envelope.
/// Pure, so it is unit-tested with mocked responses.
export function mapGumroadPurchase(purchase, now = new Date()) {
  if (!purchase || typeof purchase !== 'object') {
    return { valid: false, reason: 'unknown key' };
  }
  if (purchase.refunded) return { valid: false, reason: 'refunded' };
  if (purchase.chargebacked) return { valid: false, reason: 'chargebacked' };
  if (purchase.disputed && !purchase.dispute_won) {
    return { valid: false, reason: 'disputed' };
  }
  const plan = purchase.recurrence;
  if (plan !== 'monthly' && plan !== 'yearly') {
    return { valid: false, reason: 'unknown plan' };
  }
  const ends = [
    parseDate(purchase.subscription_ended_at),
    parseDate(purchase.subscription_cancelled_at),
    parseDate(purchase.subscription_failed_at),
  ].filter(Boolean);
  if (ends.some((d) => d <= now)) {
    return { valid: false, reason: 'subscription ended' };
  }
  let expires;
  if (ends.length) {
    // Cancelled/ending but still inside the paid or trial period.
    expires = new Date(Math.min(...ends.map((d) => d.getTime()))).toISOString();
  } else {
    // Active/trialing with no end date given: short recheck horizon, so a
    // later cancel/refund takes effect within RECHECK_DAYS even if the app
    // only re-verifies against its cached expiry.
    expires = new Date(now.getTime() + RECHECK_DAYS * 86400_000).toISOString();
  }
  return { valid: true, plan, expires };
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/// Look a Gumroad key up without binding any machine. Returns
/// { ok: true, purchase } or { ok: false, reason }.
export async function lookupGumroadPurchase(key, env, fetchImpl = fetch) {
  const k = String(key || '').trim();
  if (k.length < 8 || k.length > 200 || /\s/.test(k)) {
    return { ok: false, reason: 'bad key' };
  }
  const productId = (env && env.GUMROAD_PRODUCT_ID) || DEFAULT_PRODUCT_ID;
  let data;
  try {
    const res = await fetchImpl(GUMROAD_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        product_id: productId,
        license_key: k,
        increment_uses_count: 'false',
      }).toString(),
    });
    if (res.status === 404) return { ok: false, reason: 'unknown key' };
    data = await res.json().catch(() => null);
    if (!res.ok || !data) return { ok: false, reason: 'verification unavailable' };
  } catch {
    return { ok: false, reason: 'verification unavailable' };
  }
  if (!data.success) return { ok: false, reason: 'unknown key' };
  return { ok: true, purchase: data.purchase || {} };
}

export const GUMROAD_KV_PREFIX = KV_PREFIX;
export const GUMROAD_MAX_MACHINES = MAX_MACHINES;

/// Verify a Gumroad license key for one machine. Binds the machine on
/// first valid use (up to MAX_MACHINES). Returns { valid, plan, expires }
/// or { valid: false, reason }.
export async function verifyGumroadLicense(key, machineId, env, fetchImpl = fetch) {
  const k = String(key || '').trim();
  const looked = await lookupGumroadPurchase(k, env, fetchImpl);
  if (!looked.ok) return { valid: false, reason: looked.reason };
  const data = { purchase: looked.purchase };

  const mapped = mapGumroadPurchase(data.purchase);
  if (!mapped.valid) return mapped;

  // Valid purchase: enforce the 2-computer limit. Machines are only bound
  // for valid keys, never for refunded/ended ones.
  const machine = String(machineId || '').trim();
  if (machine && env && env.LICENSES) {
    const kvKey = KV_PREFIX + (await sha256Hex(k));
    let rec = null;
    try {
      const raw = await env.LICENSES.get(kvKey);
      if (raw) rec = JSON.parse(raw);
    } catch { /* treat as no record */ }
    const machines = rec && Array.isArray(rec.machines) ? rec.machines : [];
    if (!machines.includes(machine)) {
      if (machines.length >= MAX_MACHINES) {
        return { valid: false, reason: 'too many machines' };
      }
      machines.push(machine);
    }
    const purchase = data.purchase || {};
    await env.LICENSES.put(kvKey, JSON.stringify({
      machines,
      maxMachines: MAX_MACHINES,
      plan: mapped.plan,
      lastVerifiedAt: new Date().toISOString(),
      saleId: purchase.sale_id || purchase.id || null,
      subscriptionId: purchase.subscription_id || null,
    }));
  }
  return mapped;
}
