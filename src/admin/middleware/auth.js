// Fail closed: Access headers alone are not authentication.
function decode(s) { return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')), c=>c.charCodeAt(0)); }
function claims(s) { return JSON.parse(new TextDecoder().decode(decode(s))); }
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
    const response = await fetch(`${issuer}/cdn-cgi/access/certs`, {redirect:'error'});
    if (!response.ok) return false;
    const {keys} = await response.json();
    const jwk = keys.find(k=>k.kid===h.kid && k.kty==='RSA');
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,decode(parts[2]),new TextEncoder().encode(parts.slice(0,2).join('.')));
  } catch { return false; }
}
