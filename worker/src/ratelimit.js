// Limitation des abus via KV. L'adresse IP n'est jamais stockée : seule une
// empreinte SHA-256 salée sert de clé, et les clés expirent automatiquement.
// KV est à cohérence éventuelle : la limite est approximative, ce qui suffit ici.

export async function hashIp(ip, salt) {
  const data = new TextEncoder().encode(`${salt || "portfolio"}:${ip || "inconnue"}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Incrémente le compteur `key` si la limite n'est pas atteinte.
// Renvoie true si la requête est autorisée.
export async function consume(kv, key, limit, ttlSeconds) {
  const current = parseInt((await kv.get(key)) || "0", 10);
  if (current >= limit) return false;
  await kv.put(key, String(current + 1), { expirationTtl: Math.max(60, ttlSeconds) });
  return true;
}

export async function peek(kv, key) {
  return parseInt((await kv.get(key)) || "0", 10);
}

export function hourBucket(now = Date.now()) {
  return Math.floor(now / 3_600_000);
}

export function dayBucket(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}
