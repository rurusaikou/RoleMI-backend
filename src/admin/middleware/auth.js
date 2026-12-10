/** Cloudflare Access 身份头 + 单管理员白名单。生产路由必须同时满足两项。 */
export function isAnalyticsAdmin(request, env) {
  if (env.APP_ENV !== "production") return true;
  const allowed = String(env.ANALYTICS_ADMIN_EMAILS || "")
    .split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
  const email = request.headers.get("CF-Access-Authenticated-User-Email")?.trim().toLowerCase();
  return Boolean(request.headers.get("CF-Access-Jwt-Assertion") && email && allowed.includes(email));
}
