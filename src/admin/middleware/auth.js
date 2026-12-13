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

  if (cached?.expiresAt > Date.now()) {
    return cached.key;
  }

  let stage = "init";

  try {
    stage = "fetch_certs";

    const response = await fetch(
      `${issuer}/cdn-cgi/access/certs`,
      { redirect: "manual" }
    );

    console.info("[analytics_auth_key]", {
      stage,
      status: response.status
    });

    if (!response.ok) return null;

    stage = "parse_certs";

    const { keys } = await response.json();

    if (!Array.isArray(keys)) {
      console.warn("[analytics_auth_key]", {
        reason: "invalid_keys_format"
      });

      return null;
    }

    stage = "find_jwk";

    const jwk = keys.find(
      key => key.kid === kid && key.kty === "RSA"
    );

    console.info("[analytics_auth_key]", {
      stage,
      keyCount: keys.length,
      matched: Boolean(jwk)
    });

    if (!jwk) return null;

    stage = "import_jwk";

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

    stage = "cache_key";

    keyCache.set(cacheKey, {
      key,
      expiresAt: Date.now() + 5 * 60_000
    });

    console.info("[analytics_auth_key]", {
      stage: "success"
    });

    return key;

  } catch (error) {
    console.error("[analytics_auth_key_error]", {
      stage,
      name: error?.name,
      message: error?.message
    });

    throw error;
  }
}

export async function isAnalyticsAdmin(request, env) {
  if (env.APP_ENV === 'local') return true;

  const deny = (reason, details = {}) => {
    console.warn('[analytics_auth]', JSON.stringify({
      result: 'denied',
      reason,
      ...details
    }));
    return false;
  };

  try {
    const team = env.ANALYTICS_ACCESS_TEAM;
    const aud = env.ANALYTICS_ACCESS_AUD;
    const hostname = new URL(request.url).hostname;

    // 1. 环境变量检查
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
      return deny('host_mismatch', {
        actual: hostname,
        expected: env.ANALYTICS_HOST
      });
    }

    // 2. JWT 请求头检查
    const token =
      request.headers.get('CF-Access-Jwt-Assertion') || '';

    if (!token) {
      return deny('missing_jwt_header');
    }

    const parts = token.split('.');

    if (parts.length !== 3 || token.length > 16000) {
      return deny('invalid_jwt_format');
    }

    // 3. JWT Claims 检查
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

    // 4. 管理员邮箱检查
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

    // 5. 公钥检查
    const key = await accessKey(issuer, h.kid);

    if (!key) {
      return deny('public_key_not_found');
    }

    // 6. 签名验证
    const verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      decode(parts[2]),
      new TextEncoder().encode(parts.slice(0, 2).join('.'))
    );

    if (!verified) {
      return deny('signature_verification_failed');
    }

    console.info('[analytics_auth] authorized');

    return true;

  } catch (error) {
    return deny('unexpected_error', {
      errorType: error?.name || 'UnknownError',
      message: error?.message,
      stack: error?.stack
    });
  } 
}