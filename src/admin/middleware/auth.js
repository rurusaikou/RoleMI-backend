// Fail closed: Access headers alone are not authentication.
const keyCache = new Map();
function decode(s) {
  const value = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = value + "=".repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}
function claims(s) { return JSON.parse(new TextDecoder().decode(decode(s))); }

async function accessKey(issuer, kid) {
  const cacheKey = `${issuer}|${kid}`;
  const cached = keyCache.get(cacheKey);
  if (cached?.expiresAt > Date.now()) return cached.key;
  const response = await fetch(`${issuer}/cdn-cgi/access/certs`, { redirect: "error" });
  if (!response.ok) return null;
  const { keys } = await response.json();
  const jwk = keys?.find(key => key.kid === kid && key.kty === "RSA");
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  keyCache.set(cacheKey, { key, expiresAt: Date.now() + 5 * 60_000 });
  return key;
}

export async function isAnalyticsAdmin(request, env) {
  if (env.APP_ENV === 'local') return true;
  try {
    const team = env.ANALYTICS_ACCESS_TEAM;
    const aud = env.ANALYTICS_ACCESS_AUD;
    if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team || '') || !aud || !env.ANALYTICS_HOST || new URL(request.url).hostname !== env.ANALYTICS_HOST) return false;
    const token = request.headers.get('CF-Access-Jwt-Assertion') || '';
    const parts = token.split('.');
    if (parts.length !== 3 || token.length > 16000) return false;
    const h = claims(parts[0]), p = claims(parts[1]), now = Date.now()/1000;
    const issuer = `https://${team}`;
    if (h.alg !== 'RS256' || !h.kid || p.iss !== issuer || !Array.isArray(p.aud) || !p.aud.includes(aud) || !Number.isFinite(p.exp) || p.exp <= now || (p.nbf != null && (!Number.isFinite(p.nbf) || p.nbf > now))) return false;
    const allowed = String(env.ANALYTICS_ADMIN_EMAILS || '').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);
    if (typeof p.email !== 'string' || !allowed.includes(p.email.toLowerCase())) return false;
    const key = await accessKey(issuer, h.kid);
    if (!key) return false;
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,decode(parts[2]),new TextEncoder().encode(parts.slice(0,2).join('.')));
  } catch { return false; }
}
