import { analyticsHtml, analyticsScript, analyticsStyles } from "../dashboard/src/index.js";
import { isAnalyticsAdmin } from "./admin/middleware/auth.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,31}$/;
const MODULES = new Set([
  "jd_extract", "jd_manual", "favorite", "resume_import", "deep_analysis", "resume_profile",
  "resume_markdown", "resume_match", "resume_revision", "greeting", "excel_export", "quickresume_jump",
]);

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

function utcDay(date) { return date.toISOString().slice(0, 10); }

function queryOptions(url) {
  const today = utcDay(new Date());
  const defaultFrom = utcDay(new Date(Date.now() - 29 * 86400000));
  const from = url.searchParams.get("from") || defaultFrom;
  const to = url.searchParams.get("to") || today;
  const granularity = url.searchParams.get("granularity") || "day";
  const module = url.searchParams.get("module") || null;
  const version = url.searchParams.get("version") || null;
  if (![from,to].every(d => DAY.test(d) && Number.isFinite(Date.parse(d)) && utcDay(new Date(d)) === d) || to > today || from > to || !["day", "week", "month"].includes(granularity) ||
      (module && !MODULES.has(module)) || (version && version !== "unknown" && !VERSION.test(version))) return null;
  const days = Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (days < 1 || days > 366) return null;
  return { from, to, granularity, module, version, days };
}

function bucket(column, granularity) {
  if (granularity === "month") return `substr(${column},1,7)`;
  if (granularity === "week") return `strftime('%Y-W%W', ${column})`;
  return column;
}

async function all(env, sql, ...bindings) {
  return (await env.rolemi_metrics.prepare(sql).bind(...bindings).all()).results;
}

async function first(env, sql, ...bindings) {
  return await env.rolemi_metrics.prepare(sql).bind(...bindings).first();
}

function filters(options, alias = "") {
  const p = alias ? `${alias}.` : "";
  const clauses = [];
  const bindings = [];
  if (options.module) { clauses.push(`${p}module = ?`); bindings.push(options.module); }
  if (options.version) { clauses.push(`COALESCE(${p}plugin_version,'unknown') = ?`); bindings.push(options.version); }
  return { sql: clauses.length ? ` AND ${clauses.join(" AND ")}` : "", bindings };
}

function rates(env) {
  const raw = [env.AI_INPUT_USD_PER_MILLION, env.AI_REASONING_USD_PER_MILLION, env.AI_OUTPUT_USD_PER_MILLION];
  if (raw.some(value => value === undefined || value === null || String(value).trim() === "")) return null;
  const values = raw.map(value => Number(value));
  return values.every(value => Number.isFinite(value) && value >= 0) ? values : null;
}

function estimatedCost(row, configuredRates) {
  if (!configuredRates || !row.calls || row.known_tokens !== row.calls) return null;
  return Number((((row.input_tokens || 0) * configuredRates[0] + (row.reasoning_tokens || 0) * configuredRates[1] +
    ((row.output_tokens || 0) - (row.reasoning_tokens || 0)) * configuredRates[2]) / 1_000_000).toFixed(6));
}

export async function overview(env, options) {
  const eventFilter = filters(options, "e");
  const aiFilter = filters(options, "a");
  const feedbackFilter = options.version ? " AND COALESCE(plugin_version,'unknown') = ?" : "";
  const feedbackBindings = options.version ? [options.version] : [];
  const [users, ai, feedback, trend] = await Promise.all([
    first(env, `SELECT
      (SELECT COUNT(*) FROM installations WHERE substr(first_seen_at,1,10)<=?) total_users,
      (SELECT COUNT(*) FROM installations WHERE substr(first_seen_at,1,10) BETWEEN ? AND ?) new_users,
      (SELECT COUNT(*) FROM installations WHERE substr(first_seen_at,1,10)=?) new_today,
      (SELECT COUNT(*) FROM installations WHERE substr(first_seen_at,1,10) BETWEEN date(?,'-6 days') AND ?) new_week,
      (SELECT COUNT(*) FROM installations WHERE substr(first_seen_at,1,10) BETWEEN date(?,'start of month') AND ?) new_month,
      (SELECT COUNT(*) FROM daily_installations WHERE event_date=?) dau,
      (SELECT COUNT(DISTINCT installation_id) FROM daily_installations WHERE event_date BETWEEN date(?,'-6 days') AND ?) wau,
      (SELECT COUNT(DISTINCT installation_id) FROM daily_installations WHERE event_date BETWEEN date(?,'-29 days') AND ?) mau`,
      options.to, options.from, options.to, options.to, options.to, options.to, options.to, options.to,
      options.to, options.to, options.to, options.to, options.to),
    first(env, `SELECT COUNT(*) calls,
      SUM(status='success') successful_calls,
      SUM(CASE WHEN input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND reasoning_tokens IS NOT NULL AND reasoning_tokens<=output_tokens THEN 1 ELSE 0 END) known_tokens, SUM(input_tokens) input_tokens,SUM(reasoning_tokens) reasoning_tokens,SUM(output_tokens) output_tokens
      FROM ai_calls a WHERE a.created_at>=?||'T00:00:00.000Z' AND a.created_at<?||'T00:00:00.000Z'${aiFilter.sql}`,
      options.from, nextDay(options.to), ...aiFilter.bindings),
    first(env, `SELECT COUNT(*) ratings,SUM(type='result_helpful') helpful
      FROM feedback WHERE type IN ('result_helpful','result_unhelpful') AND created_at>=?||'T00:00:00.000Z'
      AND created_at<?||'T00:00:00.000Z'${feedbackFilter}`, options.from, nextDay(options.to), ...feedbackBindings),
    all(env, `WITH days AS (
      SELECT d.event_date day,COUNT(DISTINCT d.installation_id) active_users FROM daily_installations d
      WHERE d.event_date BETWEEN ? AND ? GROUP BY d.event_date
    ), calls AS (
      SELECT substr(a.created_at,1,10) day,COUNT(*) calls FROM ai_calls a
      WHERE substr(a.created_at,1,10) BETWEEN ? AND ?${aiFilter.sql} GROUP BY substr(a.created_at,1,10)
    ) SELECT day,COALESCE(d.active_users,0) active_users,COALESCE(c.calls,0) calls FROM (SELECT day FROM days UNION SELECT day FROM calls) x LEFT JOIN days d USING(day) LEFT JOIN calls c USING(day) ORDER BY day`,
      options.from, options.to, options.from, options.to, ...aiFilter.bindings),
  ]);
  const configuredRates = rates(env);
  return { range: options, cost_configured: Boolean(configuredRates), metrics: {
    total_users: users?.total_users || 0, new_users: users?.new_users || 0,
    new_today: users?.new_today || 0, new_week: users?.new_week || 0, new_month: users?.new_month || 0,
    dau: users?.dau || 0, wau: users?.wau || 0, mau: users?.mau || 0,
    ai_calls: ai?.calls || 0, ai_success_rate: ai?.calls ? 100 * ai.successful_calls / ai.calls : null,
    estimated_cost_usd: estimatedCost(ai || {}, configuredRates), ratings: feedback?.ratings || 0,
    helpful_rate: feedback?.ratings ? 100 * feedback.helpful / feedback.ratings : null,
  }, trend };
}

function nextDay(day) { return utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + 86400000)); }

export async function users(env, options) {
  const [summary, growth, frequency, activeDays, retention, silent] = await Promise.all([
    first(env, `SELECT COUNT(DISTINCT installation_id) active_users FROM daily_installations WHERE event_date BETWEEN ? AND ?`, options.from, options.to),
    all(env, `SELECT event_date day,COUNT(*) active_users,
      SUM(event_date = (SELECT substr(i.first_seen_at,1,10) FROM installations i WHERE i.installation_id=daily_installations.installation_id)) new_users
      FROM daily_installations WHERE event_date BETWEEN ? AND ? GROUP BY event_date ORDER BY event_date`, options.from, options.to),
    all(env, `WITH usage AS (SELECT installation_id,COUNT(DISTINCT execution_id) uses FROM events WHERE event='success' AND event_date BETWEEN ? AND ? GROUP BY installation_id)
      SELECT CASE WHEN uses=1 THEN '1' WHEN uses<=5 THEN '2-5' WHEN uses<=10 THEN '6-10' ELSE '11+' END bucket,COUNT(*) users
      FROM usage GROUP BY bucket ORDER BY MIN(uses)`, options.from, options.to),
    all(env, `WITH x AS (SELECT installation_id,COUNT(DISTINCT event_date) days FROM daily_installations WHERE event_date BETWEEN ? AND ? GROUP BY installation_id)
      SELECT CASE WHEN days=1 THEN '1' WHEN days<=3 THEN '2-3' WHEN days<=7 THEN '4-7' ELSE '8+' END bucket,COUNT(*) users FROM x GROUP BY bucket ORDER BY MIN(days)`, options.from, options.to),
    all(env, `WITH cohorts AS (SELECT installation_id,substr(first_seen_at,1,10) cohort FROM installations WHERE substr(first_seen_at,1,10) BETWEEN ? AND ?),
      sizes AS (SELECT cohort,COUNT(*) size FROM cohorts GROUP BY cohort)
      SELECT c.cohort,s.size,
        CASE WHEN date(c.cohort,'+1 days') <= ? AND date(c.cohort,'+1 days') < date('now') THEN ROUND(100.0*COUNT(DISTINCT CASE WHEN julianday(d.event_date)-julianday(c.cohort)=1 THEN c.installation_id END)/s.size,2) END d1,
        CASE WHEN date(c.cohort,'+7 days') <= ? AND date(c.cohort,'+7 days') < date('now') THEN ROUND(100.0*COUNT(DISTINCT CASE WHEN julianday(d.event_date)-julianday(c.cohort)=7 THEN c.installation_id END)/s.size,2) END d7,
        CASE WHEN date(c.cohort,'+30 days') <= ? AND date(c.cohort,'+30 days') < date('now') THEN ROUND(100.0*COUNT(DISTINCT CASE WHEN julianday(d.event_date)-julianday(c.cohort)=30 THEN c.installation_id END)/s.size,2) END d30
      FROM cohorts c JOIN sizes s USING(cohort) LEFT JOIN daily_installations d USING(installation_id) GROUP BY c.cohort ORDER BY c.cohort`, options.from, options.to, options.to, options.to, options.to),
    first(env, `SELECT SUM(julianday(last_seen_at)<julianday('now','-7 days')) silent_7d,SUM(julianday(last_seen_at)<julianday('now','-30 days')) silent_30d FROM installations`),
  ]);
  const headline = await first(env, `SELECT COUNT(*) total_users,SUM(substr(first_seen_at,1,10) BETWEEN ? AND ?) new_users FROM installations WHERE substr(first_seen_at,1,10)<=?`,options.from,options.to,options.to);
  return { range: options, metrics: { ...headline, active_users: summary?.active_users || 0, silent_7d: silent?.silent_7d || 0, silent_30d: silent?.silent_30d || 0 }, growth, frequency, active_days: activeDays, retention };
}

export async function features(env, options) {
  const f = filters(options);
  const rows = await all(env, `SELECT module,COUNT(DISTINCT execution_id) usage_count,COUNT(DISTINCT installation_id) user_count,
    ROUND(1.0*COUNT(DISTINCT execution_id)/COUNT(DISTINCT installation_id),2) uses_per_user
    FROM events WHERE event='success' AND event_date BETWEEN ? AND ?${f.sql} GROUP BY module ORDER BY usage_count DESC`, options.from, options.to, ...f.bindings);
  const active = await first(env, `SELECT COUNT(DISTINCT installation_id) n FROM daily_installations WHERE event_date BETWEEN ? AND ?`, options.from, options.to);
  rows.forEach(row => { row.penetration_rate = active?.n ? 100 * row.user_count / active.n : null; });
  const b = bucket("event_date", options.granularity);
  const trend = await all(env, `SELECT ${b} period,module,COUNT(DISTINCT execution_id) usage_count FROM events
    WHERE event='success' AND event_date BETWEEN ? AND ?${f.sql} GROUP BY period,module ORDER BY period,module`, options.from, options.to, ...f.bindings);
  const funnel = await all(env, `WITH flags AS (SELECT installation_id,event_date,
    MAX(module IN ('jd_extract','jd_manual')) jd,MAX(module='deep_analysis') analysis,MAX(module='resume_match') match_step,
    MAX(module='resume_revision') revision,MAX(module='quickresume_jump') quickresume
    FROM events WHERE event='success' AND event_date BETWEEN ? AND ? GROUP BY installation_id,event_date)
    SELECT SUM(jd) jd,SUM(jd AND analysis) analysis,SUM(jd AND analysis AND match_step) match_step,
      SUM(jd AND analysis AND match_step AND revision) revision,SUM(jd AND analysis AND match_step AND revision AND quickresume) quickresume FROM flags`, options.from, options.to);
  // Receipt order is not client action order; report workflow coverage, not strict sequence.
  const workflows = await first(env, `WITH flags AS (SELECT installation_id,workflow_id,
    MAX(module IN ('jd_extract','jd_manual')) jd,MAX(module='deep_analysis') analysis,
    MAX(module='resume_match') match_step,MAX(module='resume_revision') revision,MAX(module='quickresume_jump') quickresume
    FROM events WHERE event='success' AND workflow_id IS NOT NULL AND event_date BETWEEN ? AND ? GROUP BY installation_id,workflow_id)
    SELECT COUNT(*) workflows,COALESCE(SUM(jd),0) jd,COALESCE(SUM(jd AND analysis),0) analysis,
    COALESCE(SUM(jd AND analysis AND match_step),0) match_step,
    COALESCE(SUM(jd AND analysis AND match_step AND revision),0) revision,
    COALESCE(SUM(jd AND analysis AND match_step AND revision AND quickresume),0) quickresume FROM flags`, options.from, options.to);
  return { workflow_coverage: workflows, range: options, active_users: active?.n || 0, modules: rows, trend, approximate_funnel: funnel[0] || {} };
}

export async function aiPerformance(env, options) {
  const f = filters(options);
  const configuredRates = rates(env);
  const modules = await all(env, `WITH ranked AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY module ORDER BY latency_ms IS NULL, latency_ms) rn,
    COUNT(latency_ms) OVER(PARTITION BY module) n FROM ai_calls WHERE substr(created_at,1,10) BETWEEN ? AND ?${f.sql})
    SELECT module,COUNT(*) calls,SUM(status='success') successful,SUM(status='incomplete') incomplete,SUM(status='failed') failed,
    ROUND(AVG(latency_ms),0) avg_latency_ms,MAX(CASE WHEN rn=CAST((50*n+99)/100 AS INTEGER) THEN latency_ms END) p50_latency_ms,MAX(CASE WHEN rn=CAST((95*n+99)/100 AS INTEGER) THEN latency_ms END) p95_latency_ms,
    SUM(CASE WHEN input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND reasoning_tokens IS NOT NULL AND reasoning_tokens<=output_tokens THEN 1 ELSE 0 END) known_tokens, SUM(input_tokens) input_tokens,SUM(reasoning_tokens) reasoning_tokens,SUM(output_tokens) output_tokens
    FROM ranked GROUP BY module ORDER BY calls DESC`, options.from, options.to, ...f.bindings);
  modules.forEach(row => { row.success_rate = row.calls ? 100 * row.successful / row.calls : null; row.estimated_cost_usd = estimatedCost(row, configuredRates); });
  const b = bucket("substr(created_at,1,10)", options.granularity);
  const trend = await all(env, `SELECT ${b} period,COUNT(*) calls,SUM(status='success') successful,ROUND(AVG(latency_ms),0) avg_latency_ms
    FROM ai_calls WHERE substr(created_at,1,10) BETWEEN ? AND ?${f.sql} GROUP BY period ORDER BY period`, options.from, options.to, ...f.bindings);
  const recent = await all(env, `SELECT created_at,module,model,status,latency_ms,input_tokens,reasoning_tokens,output_tokens,COALESCE(plugin_version,'unknown') plugin_version
    FROM ai_calls WHERE substr(created_at,1,10) BETWEEN ? AND ?${f.sql} ORDER BY created_at DESC LIMIT 100`, options.from, options.to, ...f.bindings);
  const models = await all(env, `SELECT model,COUNT(*) calls,SUM(status='success') successful,ROUND(AVG(latency_ms)) avg_latency_ms FROM ai_calls WHERE substr(created_at,1,10) BETWEEN ? AND ?${f.sql} GROUP BY model`,options.from,options.to,...f.bindings);
  return { range: options, cost_configured: Boolean(configuredRates), modules, trend, recent, models };
}

export async function feedback(env, options) {
  const versionSql = options.version ? " AND COALESCE(plugin_version,'unknown')=?" : "";
  const bindings = options.version ? [options.version] : [];
  const ratings = await all(env, `SELECT CASE WHEN content IN ('quick_rating:deep_analysis','quick_rating:resume_match','quick_rating:resume_revision','quick_rating:greeting') THEN substr(content,14) ELSE 'unknown' END module,COUNT(*) ratings,SUM(type='result_helpful') helpful
    FROM feedback WHERE type IN ('result_helpful','result_unhelpful') AND substr(created_at,1,10) BETWEEN ? AND ?${versionSql}
    GROUP BY module ORDER BY ratings DESC`, options.from, options.to, ...bindings);
  for (const row of ratings) {
    row.helpful_rate = row.ratings ? 100 * row.helpful / row.ratings : null;
    // No result identifier: submissions cannot be deduplicated or matched to eligible results.
    row.participation_rate = null;
  }
  const trend = await all(env, `SELECT substr(created_at,1,10) day,COUNT(*) ratings,SUM(type='result_helpful') helpful
    FROM feedback WHERE type IN ('result_helpful','result_unhelpful') AND substr(created_at,1,10) BETWEEN ? AND ?${versionSql}
    GROUP BY day ORDER BY day`, options.from, options.to, ...bindings);
  const types = await all(env, `SELECT type,COUNT(*) count FROM feedback WHERE substr(created_at,1,10) BETWEEN ? AND ?${versionSql} GROUP BY type ORDER BY count DESC`, options.from, options.to, ...bindings);
  const issues = await all(env, `SELECT created_at,type,substr(content,1,2000) content FROM feedback WHERE type NOT IN ('result_helpful','result_unhelpful') AND substr(created_at,1,10) BETWEEN ? AND ?${versionSql} ORDER BY created_at DESC LIMIT 100`,options.from,options.to,...bindings);
  return { range: options, modules: ratings, trend, types, issues };
}

export async function versions(env, options) {
  const rows = await all(env, `WITH activity AS (
      SELECT COALESCE(plugin_version,'unknown') version,COUNT(DISTINCT installation_id) active_users,COUNT(DISTINCT execution_id) usage_count
      FROM events WHERE event_date BETWEEN ? AND ? GROUP BY version),
    ai AS (SELECT COALESCE(plugin_version,'unknown') version,COUNT(*) calls,SUM(status='success') successful,ROUND(AVG(latency_ms),0) avg_latency_ms
      FROM ai_calls WHERE substr(created_at,1,10) BETWEEN ? AND ? GROUP BY version),
    ratings AS (SELECT COALESCE(plugin_version,'unknown') version,COUNT(*) ratings,SUM(type='result_helpful') helpful FROM feedback
      WHERE type IN ('result_helpful','result_unhelpful') AND substr(created_at,1,10) BETWEEN ? AND ? GROUP BY version)
    SELECT v.version,COALESCE(active_users,0) active_users,COALESCE(usage_count,0) usage_count,COALESCE(calls,0) calls,
      CASE WHEN calls>0 THEN ROUND(100.0*successful/calls,2) END success_rate,avg_latency_ms,COALESCE(ratings,0) ratings,
      CASE WHEN ratings>0 THEN ROUND(100.0*helpful/ratings,2) END helpful_rate
    FROM (SELECT version FROM activity UNION SELECT version FROM ai UNION SELECT version FROM ratings) v LEFT JOIN activity USING(version) LEFT JOIN ai USING(version) LEFT JOIN ratings USING(version) ORDER BY active_users DESC`,
    options.from, options.to, options.from, options.to, options.from, options.to);
  const trend = await all(env, `SELECT ${bucket('event_date',options.granularity)} period,COALESCE(plugin_version,'unknown') version,COUNT(DISTINCT installation_id) active_users FROM events WHERE event_date BETWEEN ? AND ? GROUP BY period,version ORDER BY period,version`,options.from,options.to);
  return { range: options, versions: rows, trend, note: "历史未上报版本的数据统一标记为 unknown；版本间差异不代表因果关系。" };
}

function csvCell(value) {
  let text = value == null ? "" : String(value);
  if (/^[\s]*[=+@-]/.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

async function exportCsv(env, url, options) {
  const dataset = url.searchParams.get("dataset");
  let rows;
  if (dataset === "ai_calls") rows = await all(env, `SELECT created_at,module,model,status,latency_ms,input_tokens,reasoning_tokens,output_tokens,COALESCE(plugin_version,'unknown') plugin_version FROM ai_calls WHERE substr(created_at,1,10) BETWEEN ? AND ? ORDER BY created_at DESC LIMIT 10000`, options.from, options.to);
  else if (dataset === "events") rows = await all(env, `SELECT event_date,module,mode,event,COUNT(DISTINCT execution_id) executions,COUNT(DISTINCT installation_id) users,COALESCE(plugin_version,'unknown') plugin_version FROM events WHERE event_date BETWEEN ? AND ? GROUP BY event_date,module,mode,event,plugin_version ORDER BY event_date DESC LIMIT 10000`, options.from, options.to);
  else if (dataset === "feedback") rows = await all(env, `SELECT created_at,type,COALESCE(plugin_version,'unknown') plugin_version FROM feedback WHERE substr(created_at,1,10) BETWEEN ? AND ? ORDER BY created_at DESC LIMIT 10000`, options.from, options.to);
  else return json({ error: { code: "invalid_dataset" } }, 400);
  const columns = rows.length ? Object.keys(rows[0]) : [];
  const body = [columns.join(","), ...rows.map(row => columns.map(column => csvCell(row[column])).join(","))].join("\n");
  return new Response(body, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="rolemi-${dataset}-${options.from}-${options.to}.csv"`, "Cache-Control": "private, no-store" } });
}

export async function handleAnalytics(request, env, url) {
  if (!(await isAnalyticsAdmin(request, env))) return json({ error: { code: "analytics_unauthorized" } }, 401);
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
  if (url.pathname === "/analytics" || url.pathname === "/analytics/") return new Response(analyticsHtml, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" } });
  if (url.pathname === "/analytics/app.js") return new Response(analyticsScript, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "private, no-store" } });
  if (url.pathname === "/analytics/styles.css") return new Response(analyticsStyles, { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "private, no-store" } });
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
  const options = queryOptions(url);
  if (!options) return json({ error: { code: "invalid_analytics_query" } }, 400);
  try {
    if (url.pathname === "/api/analytics/overview") return json(await overview(env, options));
    if (url.pathname === "/api/analytics/users") return json(await users(env, options));
    if (url.pathname === "/api/analytics/features") return json(await features(env, options));
    if (url.pathname === "/api/analytics/ai") return json(await aiPerformance(env, options));
    if (url.pathname === "/api/analytics/feedback") return json(await feedback(env, options));
    if (url.pathname === "/api/analytics/versions") return json(await versions(env, options));
    if (url.pathname === "/api/analytics/export") return await exportCsv(env, url, options);
  } catch (error) {
    console.error(`[ANALYTICS] QUERY_FAILED name=${error?.name || "unknown"} message=${String(error?.message || "unknown").slice(0, 300)}`);
    return json({ error: { code: /no such (column|table)/i.test(String(error?.message)) ? "analytics_schema_upgrade_required" : "analytics_unavailable" } }, 503);
  }
  return json({ error: { code: "not_found" } }, 404);
}
