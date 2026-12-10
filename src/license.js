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
    return { valid: false, reason: 'bad key' };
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
