import { analyticsHtml, analyticsScript, analyticsStyles } from "../dashboard/src/index.js";
import { isAnalyticsAdmin } from "./admin/middleware/auth.js";
import { queryAll, queryFirst } from "./admin/repositories/d1.js";
import { ANALYTICS_GRANULARITIES } from "./admin/types.js";
import { validDateRange } from "./admin/utils/date-range.js";
import { percentage } from "./admin/utils/metrics.js";

const VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,31}$/;
const FILTERABLE_PATHS = new Set([
  "/api/analytics/features",
  "/api/analytics/ai",
  "/api/analytics/feedback",
  "/api/analytics/export",
]);
const MODULES = new Set([
  "jd_extract", "jd_manual", "favorite", "resume_import", "deep_analysis", "resume_profile",
  "resume_markdown", "resume_match", "resume_revision", "greeting", "excel_export", "settings_test",
]);

// Analytics responses must never be stored by a browser or shared proxy because
// they can contain internal metrics and administrator-visible feedback.
function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

function utcDay(date) { return date.toISOString().slice(0, 10); }

/** Parse and validate the common read-only Analytics query contract. */
function queryOptions(url) {
  // API defaults use UTC because D1 timestamps are stored in UTC. The shared
  // validator also rejects impossible dates, reversed ranges, and >366 days.
  const today = utcDay(new Date());
  const defaultFrom = utcDay(new Date(Date.now() - 29 * 86400000));
  const from = url.searchParams.get("from") || defaultFrom;
  const to = url.searchParams.get("to") || today;
  const granularity = url.searchParams.get("granularity") || "day";
  const module = url.searchParams.get("module") || null;
  const version = url.searchParams.get("version") || null;
  if (to > today || !validDateRange(from, to) || !ANALYTICS_GRANULARITIES.includes(granularity) ||
      ((module || version) && !FILTERABLE_PATHS.has(url.pathname)) ||
      (module && !MODULES.has(module)) || (version && version !== "unknown" && !VERSION.test(version))) return null;
  const days = Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  return { from, to, granularity, module, version, days };
}

// Return a SQL expression only from a fixed allowlist. User input is never
// interpolated as a column name or arbitrary SQL fragment.
function bucket(column, granularity) {
  if (granularity === "month") return `substr(${column},1,7)`;
  if (granularity === "week") return `strftime('%Y-W%W', ${column})`;
  return column;
}

/** Build optional module/version filters while keeping all values D1-bound. */
function filters(options, alias = "") {
  const p = alias ? `${alias}.` : "";
  const clauses = [];
  const bindings = [];
  if (options.module) { clauses.push(`${p}module = ?`); bindings.push(options.module); }
  if (options.version) { clauses.push(`COALESCE(${p}plugin_version,'unknown') = ?`); bindings.push(options.version); }
  return { sql: clauses.length ? ` AND ${clauses.join(" AND ")}` : "", bindings };
}

// Cost is intentionally unavailable unless all three rates are configured;
// silently treating a missing rate as zero would understate operating cost.
function rates(env) {
  const raw = [env.AI_INPUT_USD_PER_MILLION, env.AI_REASONING_USD_PER_MILLION, env.AI_OUTPUT_USD_PER_MILLION];
  if (raw.some(value => value === undefined || value === null || String(value).trim() === "")) return null;
  const values = raw.map(value => Number(value));
  return values.every(value => Number.isFinite(value) && value >= 0) ? values : null;
}

/**
 * Estimate cost only when every selected call has valid token data.
 * output_tokens already includes reasoning tokens, so non-reasoning output is
 * output_tokens - reasoning_tokens rather than the full output total.
 */
function estimatedCost(row, configuredRates) {
  if (!configuredRates || !row.calls || row.known_tokens !== row.calls) return null;
  return Number((((row.input_tokens || 0) * configuredRates[0] + (row.reasoning_tokens || 0) * configuredRates[1] +
    ((row.output_tokens || 0) - (row.reasoning_tokens || 0)) * configuredRates[2]) / 1_000_000).toFixed(6));
}

/** Aggregate the small set of KPIs needed for the 30-second overview page. */
export async function overview(env, options) {
  const eventBucket = bucket("d.event_date", options.granularity);
  const installBucket = bucket("substr(first_seen_at,1,10)", options.granularity);
  const [users, ai, feedback, trend, featureRanking, funnel, feedbackBreakdown] = await Promise.all([
    queryFirst(env, `SELECT
      (SELECT COUNT(*) FROM installations WHERE substr(first_seen_at,1,10) BETWEEN ? AND ?) new_users,
      (SELECT COUNT(*) FROM daily_installations WHERE event_date=?) dau`,
      options.from, options.to, options.to),
    queryFirst(env, `SELECT COUNT(*) calls,
      SUM(status='success') successful_calls,
      SUM(CASE WHEN input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND reasoning_tokens IS NOT NULL AND reasoning_tokens<=output_tokens THEN 1 ELSE 0 END) known_tokens, SUM(input_tokens) input_tokens,SUM(reasoning_tokens) reasoning_tokens,SUM(output_tokens) output_tokens
      FROM ai_calls WHERE created_at>=?||'T00:00:00.000Z' AND created_at<?||'T00:00:00.000Z'`,
      options.from, nextDay(options.to)),
    queryFirst(env, `SELECT COUNT(*) ratings,SUM(type='result_helpful') helpful
      FROM feedback WHERE type IN ('result_helpful','result_unhelpful') AND created_at>=?||'T00:00:00.000Z'
      AND created_at<?||'T00:00:00.000Z'`, options.from, nextDay(options.to)),
    queryAll(env, `WITH activity AS (
      SELECT ${eventBucket} period,COUNT(DISTINCT d.installation_id) active_users FROM daily_installations d
      WHERE d.event_date BETWEEN ? AND ? GROUP BY period
    ), new_users AS (
      SELECT ${installBucket} period,COUNT(*) new_users FROM installations
      WHERE substr(first_seen_at,1,10) BETWEEN ? AND ? GROUP BY period
    ) SELECT period,COALESCE(a.active_users,0) active_users,COALESCE(n.new_users,0) new_users
      FROM (SELECT period FROM activity UNION SELECT period FROM new_users) x
      LEFT JOIN activity a USING(period) LEFT JOIN new_users n USING(period) ORDER BY period`,
      options.from, options.to, options.from, options.to),
    queryAll(env, `SELECT module,COUNT(DISTINCT installation_id) users,COUNT(DISTINCT execution_id) usage_count
      FROM events WHERE event='success' AND event_date BETWEEN ? AND ?
      GROUP BY module ORDER BY usage_count DESC LIMIT 6`, options.from, options.to),
    // This is same-day cumulative coverage, not an ordered conversion funnel:
    // offline events can arrive late and the four modules are independently usable.
    queryFirst(env, `WITH flags AS (SELECT installation_id,event_date,
      MAX(module IN ('jd_extract','jd_manual')) jd,
      MAX(module='deep_analysis') analysis,
      MAX(module='resume_match') match_step,
      MAX(module='resume_revision') revision
      FROM events WHERE event='success' AND event_date BETWEEN ? AND ? GROUP BY installation_id,event_date)
      SELECT COALESCE(SUM(jd),0) jd,COALESCE(SUM(jd AND analysis),0) analysis,
      COALESCE(SUM(jd AND analysis AND match_step),0) match_step,
      COALESCE(SUM(jd AND analysis AND match_step AND revision),0) revision FROM flags`, options.from, options.to),
    queryAll(env, `SELECT type,COUNT(*) count FROM feedback
      WHERE substr(created_at,1,10) BETWEEN ? AND ? GROUP BY type ORDER BY count DESC`, options.from, options.to),
  ]);
  return { range: options, metrics: {
    new_users: users?.new_users || 0, dau: users?.dau || 0,
    ai_calls: ai?.calls || 0, ai_success_rate: percentage(ai?.successful_calls || 0, ai?.calls || 0),
    ratings: feedback?.ratings || 0,
    helpful_rate: percentage(feedback?.helpful || 0, feedback?.ratings || 0),
  }, trend, feature_ranking: featureRanking, funnel: funnel || {}, feedback_breakdown: feedbackBreakdown };
}

// SQL time windows are half-open [from, nextDay(to)) so the full end date is
// included without depending on timestamp precision.
function nextDay(day) { return utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + 86400000)); }

/** Calculate installation growth, repeat use, frequency, and cohort retention. */
export async function users(env, options) {
  const activityBucket = bucket("d.event_date", options.granularity);
  const installBucket = bucket("substr(first_seen_at,1,10)", options.granularity);
  const [summary, growth, frequency, retention] = await Promise.all([
    queryFirst(env, `SELECT COUNT(DISTINCT d.installation_id) active_users,
      COUNT(DISTINCT CASE WHEN substr(i.first_seen_at,1,10)<? THEN d.installation_id END) returning_users
      FROM daily_installations d JOIN installations i USING(installation_id) WHERE d.event_date BETWEEN ? AND ?`, options.from, options.from, options.to),
    queryAll(env, `WITH activity AS (
      SELECT ${activityBucket} period,COUNT(DISTINCT d.installation_id) active_users
      FROM daily_installations d WHERE d.event_date BETWEEN ? AND ? GROUP BY period
    ), new_users AS (
      SELECT ${installBucket} period,COUNT(*) new_users FROM installations
      WHERE substr(first_seen_at,1,10) BETWEEN ? AND ? GROUP BY period
    ) SELECT period,COALESCE(a.active_users,0) active_users,COALESCE(n.new_users,0) new_users
      FROM (SELECT period FROM activity UNION SELECT period FROM new_users) x
      LEFT JOIN activity a USING(period) LEFT JOIN new_users n USING(period) ORDER BY period`, options.from, options.to, options.from, options.to),
    queryAll(env, `WITH usage AS (SELECT installation_id,COUNT(DISTINCT execution_id) uses FROM events WHERE event='success' AND event_date BETWEEN ? AND ? GROUP BY installation_id)
      SELECT CASE WHEN uses=1 THEN '1' WHEN uses<=5 THEN '2-5' WHEN uses<=10 THEN '6-10' ELSE '11+' END bucket,COUNT(*) users
      FROM usage GROUP BY bucket ORDER BY MIN(uses)`, options.from, options.to),
    // A retention cell stays NULL until both the selected end date and today's
    // UTC date have passed the observation day; NULL must not be rendered as 0%.
    queryAll(env, `WITH cohorts AS (SELECT installation_id,substr(first_seen_at,1,10) cohort FROM installations WHERE substr(first_seen_at,1,10) BETWEEN ? AND ?),
      sizes AS (SELECT cohort,COUNT(*) size FROM cohorts GROUP BY cohort)
      SELECT c.cohort,s.size,
        CASE WHEN date(c.cohort,'+1 days') <= ? AND date(c.cohort,'+1 days') < date('now') THEN ROUND(100.0*COUNT(DISTINCT CASE WHEN julianday(d.event_date)-julianday(c.cohort)=1 THEN c.installation_id END)/s.size,2) END d1,
        CASE WHEN date(c.cohort,'+7 days') <= ? AND date(c.cohort,'+7 days') < date('now') THEN ROUND(100.0*COUNT(DISTINCT CASE WHEN julianday(d.event_date)-julianday(c.cohort)=7 THEN c.installation_id END)/s.size,2) END d7,
        CASE WHEN date(c.cohort,'+14 days') <= ? AND date(c.cohort,'+14 days') < date('now') THEN ROUND(100.0*COUNT(DISTINCT CASE WHEN julianday(d.event_date)-julianday(c.cohort)=14 THEN c.installation_id END)/s.size,2) END d14,
        CASE WHEN date(c.cohort,'+30 days') <= ? AND date(c.cohort,'+30 days') < date('now') THEN ROUND(100.0*COUNT(DISTINCT CASE WHEN julianday(d.event_date)-julianday(c.cohort)=30 THEN c.installation_id END)/s.size,2) END d30
      FROM cohorts c JOIN sizes s USING(cohort) LEFT JOIN daily_installations d USING(installation_id) GROUP BY c.cohort ORDER BY c.cohort`, options.from, options.to, options.to, options.to, options.to, options.to),
  ]);
  const headline = await queryFirst(env, `SELECT COUNT(*) total_users,SUM(substr(first_seen_at,1,10) BETWEEN ? AND ?) new_users FROM installations WHERE substr(first_seen_at,1,10)<=?`,options.from,options.to,options.to);
  return { range: options, metrics: { ...headline, active_users: summary?.active_users || 0, returning_users: summary?.returning_users || 0 }, growth, frequency, retention };
}

/**
 * Compare feature reach and depth. Attempts are distinct execution IDs with any
 * event; successful uses require a success event, so this is telemetry success
 * rather than a guaranteed end-to-end business conversion rate.
 */
export async function features(env, options) {
  const f = filters(options);
  const rows = await queryAll(env, `SELECT module,
    COUNT(DISTINCT CASE WHEN event='success' THEN execution_id END) usage_count,
    COUNT(DISTINCT CASE WHEN event='success' THEN installation_id END) user_count,
    COUNT(DISTINCT execution_id) attempts
    FROM events WHERE event_date BETWEEN ? AND ?${f.sql} GROUP BY module ORDER BY usage_count DESC`, options.from, options.to, ...f.bindings);
  const active = await queryFirst(env, `SELECT COUNT(DISTINCT installation_id) n FROM daily_installations WHERE event_date BETWEEN ? AND ?`, options.from, options.to);
  rows.forEach(row => {
    row.penetration_rate = percentage(row.user_count, active?.n || 0);
    row.uses_per_user = row.user_count ? Number((row.usage_count / row.user_count).toFixed(2)) : null;
    row.success_rate = percentage(row.usage_count, row.attempts);
  });
  const b = bucket("event_date", options.granularity);
  const trend = await queryAll(env, `SELECT ${b} period,module,COUNT(DISTINCT execution_id) usage_count FROM events
    WHERE event='success' AND event_date BETWEEN ? AND ?${f.sql} GROUP BY period,module ORDER BY period,module`, options.from, options.to, ...f.bindings);
  return { range: options, active_users: active?.n || 0, modules: rows, trend };
}

/**
 * Aggregate gateway reliability, latency, and token usage. Percentiles use the
 * nearest-rank row selected inside D1 and ignore NULL latency observations.
 */
export async function aiPerformance(env, options) {
  const f = filters(options);
  const configuredRates = rates(env);
  const modules = await queryAll(env, `WITH ranked AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY module ORDER BY latency_ms IS NULL, latency_ms) rn,
    COUNT(latency_ms) OVER(PARTITION BY module) n FROM ai_calls WHERE substr(created_at,1,10) BETWEEN ? AND ?${f.sql})
    SELECT module,COUNT(*) calls,SUM(status='success') successful,SUM(status='incomplete') incomplete,SUM(status='failed') failed,
    ROUND(AVG(latency_ms),0) avg_latency_ms,MAX(CASE WHEN rn=CAST((50*n+99)/100 AS INTEGER) THEN latency_ms END) p50_latency_ms,MAX(CASE WHEN rn=CAST((95*n+99)/100 AS INTEGER) THEN latency_ms END) p95_latency_ms,
    SUM(CASE WHEN input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND reasoning_tokens IS NOT NULL AND reasoning_tokens<=output_tokens THEN 1 ELSE 0 END) known_tokens, SUM(input_tokens) input_tokens,SUM(reasoning_tokens) reasoning_tokens,SUM(output_tokens) output_tokens
    FROM ranked GROUP BY module ORDER BY calls DESC`, options.from, options.to, ...f.bindings);
  modules.forEach(row => { row.success_rate = percentage(row.successful, row.calls); row.estimated_cost_usd = estimatedCost(row, configuredRates); });
  const b = bucket("substr(created_at,1,10)", options.granularity);
  const trend = await queryAll(env, `SELECT ${b} period,COUNT(*) calls,SUM(status='success') successful,ROUND(AVG(latency_ms),0) avg_latency_ms
    FROM ai_calls WHERE substr(created_at,1,10) BETWEEN ? AND ?${f.sql} GROUP BY period ORDER BY period`, options.from, options.to, ...f.bindings);
  const recent = await queryAll(env, `SELECT created_at,module,model,status,latency_ms,input_tokens,reasoning_tokens,output_tokens,COALESCE(plugin_version,'unknown') plugin_version
    FROM ai_calls WHERE substr(created_at,1,10) BETWEEN ? AND ?${f.sql} ORDER BY created_at DESC LIMIT 100`, options.from, options.to, ...f.bindings);
  const summary = await queryFirst(env, `WITH ranked AS (
    SELECT latency_ms,ROW_NUMBER() OVER(ORDER BY latency_ms) rn,COUNT(*) OVER() n
    FROM ai_calls WHERE latency_ms IS NOT NULL AND substr(created_at,1,10) BETWEEN ? AND ?${f.sql})
    SELECT MAX(CASE WHEN rn=CAST((50*n+99)/100 AS INTEGER) THEN latency_ms END) p50_latency_ms,
      MAX(CASE WHEN rn=CAST((95*n+99)/100 AS INTEGER) THEN latency_ms END) p95_latency_ms FROM ranked`,options.from,options.to,...f.bindings);
  return { range: options, cost_configured: Boolean(configuredRates), summary: summary || {}, modules, trend, recent };
}

/**
 * Separate binary result ratings from free-form issue reports. A module filter
 * maps to quick_rating:<module>; detailed reports currently have no module key.
 */
export async function feedback(env, options) {
  const clauses = [], bindings = [];
  if (options.version) { clauses.push("COALESCE(plugin_version,'unknown')=?"); bindings.push(options.version); }
  if (options.module) { clauses.push("content=?"); bindings.push(`quick_rating:${options.module}`); }
  const filterSql = clauses.length ? ` AND ${clauses.join(" AND ")}` : "";
  const ratings = await queryAll(env, `SELECT CASE WHEN content IN ('quick_rating:deep_analysis','quick_rating:resume_match','quick_rating:resume_revision','quick_rating:greeting') THEN substr(content,14) ELSE 'unknown' END module,COUNT(*) ratings,SUM(type='result_helpful') helpful
    FROM feedback WHERE type IN ('result_helpful','result_unhelpful') AND substr(created_at,1,10) BETWEEN ? AND ?${filterSql}
    GROUP BY module ORDER BY ratings DESC`, options.from, options.to, ...bindings);
  for (const row of ratings) {
    row.helpful_rate = percentage(row.helpful, row.ratings);
    // No result identifier: submissions cannot be deduplicated or matched to eligible results.
    row.participation_rate = null;
  }
  const types = await queryAll(env, `SELECT type,COUNT(*) count FROM feedback WHERE substr(created_at,1,10) BETWEEN ? AND ?${filterSql} GROUP BY type ORDER BY count DESC`, options.from, options.to, ...bindings);
  const issues = await queryAll(env, `SELECT created_at,type,substr(content,1,2000) content FROM feedback WHERE type NOT IN ('result_helpful','result_unhelpful') AND substr(created_at,1,10) BETWEEN ? AND ?${filterSql} ORDER BY created_at DESC LIMIT 100`,options.from,options.to,...bindings);
  return { range: options, modules: ratings, types, issues };
}

/**
 * Provide lightweight data-pipeline health, not infrastructure monitoring.
 * Table totals are global; failure rows alone follow the selected date range.
 */
export async function system(env, options) {
  const [tables, freshness, failures, schema] = await Promise.all([
    queryFirst(env, `SELECT
      (SELECT COUNT(*) FROM installations) installations,
      (SELECT COUNT(*) FROM events) events,
      (SELECT COUNT(*) FROM ai_calls) ai_calls,
      (SELECT COUNT(*) FROM feedback) feedback`),
    queryFirst(env, `SELECT
      (SELECT MAX(created_at) FROM events) latest_event_at,
      (SELECT MAX(created_at) FROM ai_calls) latest_ai_call_at,
      (SELECT MAX(created_at) FROM feedback) latest_feedback_at`),
    queryAll(env, `SELECT module,status,COUNT(*) count FROM ai_calls
      WHERE status!='success' AND substr(created_at,1,10) BETWEEN ? AND ?
      GROUP BY module,status ORDER BY count DESC`, options.from, options.to),
    queryAll(env, `SELECT name,type FROM pragma_table_info('events') WHERE name IN ('plugin_version','workflow_id')
      UNION ALL SELECT name,type FROM pragma_table_info('ai_calls') WHERE name='plugin_version'
      UNION ALL SELECT name,type FROM pragma_table_info('feedback') WHERE name='plugin_version'`),
  ]);
  return {
    range: options,
    environment: env.APP_ENV === "production" ? "Production" : "Local",
    automatic_cleanup: false,
    tables: tables || {},
    freshness: freshness || {},
    failures,
    analytics_schema_fields: schema.length,
    analytics_schema_ready: schema.length === 4,
  };
}

function csvCell(value) {
  let text = value == null ? "" : String(value);
  // Prefix spreadsheet formula characters to prevent CSV injection when an
  // administrator opens exported data in Excel or Google Sheets.
  if (/^[\s]*[=+@-]/.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Export a bounded, allowlisted dataset without exposing feedback body text. */
async function exportCsv(env, url, options) {
  const dataset = url.searchParams.get("dataset");
  const f = filters(options);
  let rows;
  if (dataset === "ai_calls") rows = await queryAll(env, `SELECT created_at,module,model,status,latency_ms,input_tokens,reasoning_tokens,output_tokens,COALESCE(plugin_version,'unknown') plugin_version FROM ai_calls WHERE substr(created_at,1,10) BETWEEN ? AND ?${f.sql} ORDER BY created_at DESC LIMIT 10000`, options.from, options.to, ...f.bindings);
  else if (dataset === "events") rows = await queryAll(env, `SELECT event_date,module,mode,event,COUNT(DISTINCT execution_id) executions,COUNT(DISTINCT installation_id) users,COALESCE(plugin_version,'unknown') plugin_version FROM events WHERE event_date BETWEEN ? AND ?${f.sql} GROUP BY event_date,module,mode,event,plugin_version ORDER BY event_date DESC LIMIT 10000`, options.from, options.to, ...f.bindings);
  else if (dataset === "feedback") {
    const clauses = [], bindings = [];
    if (options.version) { clauses.push("COALESCE(plugin_version,'unknown')=?"); bindings.push(options.version); }
    if (options.module) { clauses.push("content=?"); bindings.push(`quick_rating:${options.module}`); }
    const filterSql = clauses.length ? ` AND ${clauses.join(" AND ")}` : "";
    rows = await queryAll(env, `SELECT created_at,type,COALESCE(plugin_version,'unknown') plugin_version FROM feedback WHERE substr(created_at,1,10) BETWEEN ? AND ?${filterSql} ORDER BY created_at DESC LIMIT 10000`, options.from, options.to, ...bindings);
  }
  else return json({ error: { code: "invalid_dataset" } }, 400);
  const columns = rows.length ? Object.keys(rows[0]) : [];
  const body = [columns.join(","), ...rows.map(row => columns.map(column => csvCell(row[column])).join(","))].join("\n");
  return new Response(body, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="rolemi-${dataset}-${options.from}-${options.to}.csv"`, "Cache-Control": "private, no-store" } });
}

/**
 * Route the embedded dashboard and its read-only APIs behind one authorization
 * gate. No Analytics route performs INSERT, UPDATE, DELETE, or schema changes.
 */
export async function handleAnalytics(request, env, url) {
  // Authenticate static assets and APIs alike; otherwise app.js or a JSON API
  // could be fetched through an unprotected path on the same Worker.
  if (!(await isAnalyticsAdmin(request, env))) return json({ error: { code: "analytics_unauthorized" } }, 401);
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
  if (url.pathname === "/analytics" || url.pathname === "/analytics/") return new Response(analyticsHtml, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" } });
  if (url.pathname === "/analytics/app.js") return new Response(analyticsScript, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "private, no-store" } });
  if (url.pathname === "/analytics/styles.css") return new Response(analyticsStyles, { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "private, no-store" } });
  const options = queryOptions(url);
  if (!options) return json({ error: { code: "invalid_analytics_query" } }, 400);
  try {
    if (url.pathname === "/api/analytics/overview") return json(await overview(env, options));
    if (url.pathname === "/api/analytics/users") return json(await users(env, options));
    if (url.pathname === "/api/analytics/features") return json(await features(env, options));
    if (url.pathname === "/api/analytics/ai") return json(await aiPerformance(env, options));
    if (url.pathname === "/api/analytics/feedback") return json(await feedback(env, options));
    if (url.pathname === "/api/analytics/system") return json(await system(env, options));
    if (url.pathname === "/api/analytics/export") return await exportCsv(env, url, options);
  } catch (error) {
    console.error(`[ANALYTICS] QUERY_FAILED name=${error?.name || "unknown"} message=${String(error?.message || "unknown").slice(0, 300)}`);
    return json({ error: { code: /no such (column|table)/i.test(String(error?.message)) ? "analytics_schema_upgrade_required" : "analytics_unavailable" } }, 503);
  }
  return json({ error: { code: "not_found" } }, 404);
}
