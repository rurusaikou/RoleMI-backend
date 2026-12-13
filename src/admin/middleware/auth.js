// Cloudflare Access injects a JWT header, but the header is trusted only after
// its signature and claims have been verified against the Access application.
const keyCache = new Map();

// JWT segments use base64url rather than regular base64. Return bytes so the
// same decoder can serve JSON claims and the binary RSA signature.
function decode(s) {
  const value = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = value + "=".repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}
function claims(s) { return JSON.parse(new TextDecoder().decode(decode(s))); }

/** Fetch and import the exact RSA public key named by the JWT kid header. */
async function accessKey(issuer, kid) {
  const cacheKey = `${issuer}|${kid}`;
  const cached = keyCache.get(cacheKey);

  if (cached?.expiresAt > Date.now()) {
    return cached.key;
  }

  try {
    const response = await fetch(
      `${issuer}/cdn-cgi/access/certs`,
      { redirect: "manual" }
    );

    if (!response.ok) return null;

    const { keys } = await response.json();

    if (!Array.isArray(keys)) {
      return null;
    }

    const jwk = keys.find(
      key => key.kid === kid && key.kty === "RSA"
    );

    if (!jwk) return null;

    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256"
      },
      false,
      ["verify"]
    );

    // Access rotates signing keys. A short in-memory cache avoids fetching the
    // certificate set for every request while naturally expiring stale keys.
    keyCache.set(cacheKey, {
      key,
      expiresAt: Date.now() + 5 * 60_000
    });

    return key;
  } catch {
    return null;
  }
}

/**
 * Authorize a production Analytics request.
 *
 * Required conditions: exact Analytics host, valid Access issuer/audience and
 * lifetime, allowlisted email, and a valid RS256 signature. Every error fails
 * closed; a forged CF-Access-Jwt-Assertion header is therefore insufficient.
 */
export async function isAnalyticsAdmin(request, env) {
  // Local Wrangler is intentionally passwordless; production never reaches
  // this branch because APP_ENV is set explicitly in env.production.
  if (env.APP_ENV === 'local') return true;

  // Log only a stable reason code. JWTs, claims, email addresses, and exception
  // text are deliberately excluded from production logs.
  const deny = reason => {
    console.warn('[analytics_auth]', JSON.stringify({ result: 'denied', reason }));
    return false;
  };

  try {
    const team = env.ANALYTICS_ACCESS_TEAM;
    const aud = env.ANALYTICS_ACCESS_AUD;
    const hostname = new URL(request.url).hostname;

    // Reject incomplete deployment configuration before reading any identity.
    if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team || '')) {
      return deny('invalid_team_domain');
    }

    if (!aud) {
      return deny('missing_aud_config');
    }

    if (!env.ANALYTICS_HOST) {
      return deny('missing_host_config');
    }

    if (hostname !== env.ANALYTICS_HOST) {
      return deny('host_mismatch');
    }

    // Bound token size before parsing to avoid oversized untrusted headers.
    const token =
      request.headers.get('CF-Access-Jwt-Assertion') || '';

    if (!token) {
      return deny('missing_jwt_header');
    }

    const parts = token.split('.');

    if (parts.length !== 3 || token.length > 16000) {
      return deny('invalid_jwt_format');
    }

    // Claims are checked before the network request so malformed, expired, or
    // wrong-application tokens fail cheaply. Signature verification below is
    // still mandatory before authorization succeeds.
    const h = claims(parts[0]);
    const p = claims(parts[1]);
    const now = Date.now() / 1000;
    const issuer = `https://${team}`;

    if (h.alg !== 'RS256' || !h.kid) {
      return deny('invalid_jwt_header');
    }

    if (p.iss !== issuer) {
      return deny('issuer_mismatch');
    }

    if (!Array.isArray(p.aud) || !p.aud.includes(aud)) {
      return deny('aud_mismatch');
    }

    if (!Number.isFinite(p.exp) || p.exp <= now) {
      return deny('token_expired_or_invalid');
    }

    if (
      p.nbf != null &&
      (!Number.isFinite(p.nbf) || p.nbf > now)
    ) {
      return deny('token_not_yet_valid');
    }

    // Access may authenticate a valid organization user who is not a RoleMI
    // administrator, so the application-level email allowlist is still required.
    const allowed = String(env.ANALYTICS_ADMIN_EMAILS || '')
      .split(',')
      .map(x => x.trim().toLowerCase())
      .filter(Boolean);

    if (
      typeof p.email !== 'string' ||
      !allowed.includes(p.email.toLowerCase())
    ) {
      return deny('email_not_allowed');
    }

    // Select the key by kid; accepting another key would break key rotation safety.
    const key = await accessKey(issuer, h.kid);

    if (!key) {
      return deny('public_key_not_found');
    }

    // Verify the original encoded header.payload bytes exactly as signed.
    const verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      decode(parts[2]),
      new TextEncoder().encode(parts.slice(0, 2).join('.'))
    );

    if (!verified) {
      return deny('signature_verification_failed');
    }

    return true;

  } catch {
    return deny('unexpected_error');
  } 
}
