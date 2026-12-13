/**
 * 用户反馈入口：保存反馈正文及用户主动关联岗位的 JD/工作流结果快照。
 * 不接收简历原文或附件；反馈记录用于 Bad Case 与 Prompt 效果分析。
 */
import { readJson } from "./request.js";
import { isMissingAnalyticsColumn } from "./schema-compat.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// 前四项来自详细反馈表单；后两项来自结果页一键评价。此白名单必须与 D1 feedback.type CHECK 同步升级。
const TYPES = new Set(["function_error", "analysis_inaccurate", "suggestion", "other", "result_helpful", "result_unhelpful"]);
const MAX_CONTENT = 500;
const MAX_JOB_TITLE = 300;
const MAX_JOB_ID = 200;
const MAX_JD = 20000;
const MAX_RESULT = 120000;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,31}$/;
const ALLOWED = new Set([
  "installation_id", "type", "content", "job_id", "job_title", "jd_content",
  "deep_analysis_result", "match_result", "revision_result", "greeting_result", "plugin_version"
]);

function jsonError(status, code) {
  return Response.json({ error: { code } }, { status });
}

function nullableText(value, max) {
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "string" && value.length <= max ? value : undefined;
}

function resultText(value) {
  // D1 以 TEXT 保存可选快照；统一序列化并在入库前限制单字段大小，避免反馈接口绕过请求体预算。
  if (value === null || value === undefined) return null;
  let text;
  try { text = typeof value === "string" ? value : JSON.stringify(value); } catch { return undefined; }
  return text.length <= MAX_RESULT ? text : undefined;
}

export async function handleFeedback(request, env) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const parsed = await readJson(request, 512 * 1024);
  if (parsed.response) return parsed.response;
  const body = parsed.body;
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !ALLOWED.has(key))) {
    return jsonError(400, "invalid_feedback");
  }

  const installationId = body.installation_id;
  const type = body.type;
  const content = typeof body.content === "string" ? body.content.trim() : "";
  const jobId = nullableText(body.job_id, MAX_JOB_ID);
  const jobTitle = nullableText(body.job_title, MAX_JOB_TITLE);
  const jdContent = nullableText(body.jd_content, MAX_JD);
  const deepAnalysis = resultText(body.deep_analysis_result);
  const match = resultText(body.match_result);
  const revision = resultText(body.revision_result);
  const greeting = resultText(body.greeting_result);

  if (!UUID.test(installationId || "") || !TYPES.has(type) || !content || content.length > MAX_CONTENT ||
      (body.plugin_version !== undefined && (typeof body.plugin_version !== "string" || !VERSION.test(body.plugin_version))) ||
      jobId === undefined || jobTitle === undefined || jdContent === undefined || deepAnalysis === undefined ||
      match === undefined || revision === undefined || greeting === undefined) {
    return jsonError(400, "invalid_feedback");
  }

  // 详细表单可携带完整工作流；一键评价由 content 标识模块。任何岗位/结果快照都必须绑定 job_id，纯文字或纯评价允许不绑定岗位。
  if (!jobId && (jobTitle || jdContent || deepAnalysis || match || revision || greeting)) {
    return jsonError(400, "invalid_feedback");
  }

  const now = new Date().toISOString();
  try {
    const values = [installationId, type, content, jobId, jobTitle, jdContent, deepAnalysis, match, revision, greeting];
    let result;
    try {
      result = await env.rolemi_metrics.prepare(`
        INSERT INTO feedback (
          installation_id, type, content, job_id, job_title, jd_content,
          deep_analysis_result, match_result, revision_result, greeting_result, plugin_version, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(...values, body.plugin_version ?? null, now).run();
    } catch (error) {
      if (!isMissingAnalyticsColumn(error)) throw error;
      result = await env.rolemi_metrics.prepare(`
        INSERT INTO feedback (
          installation_id, type, content, job_id, job_title, jd_content,
          deep_analysis_result, match_result, revision_result, greeting_result, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(...values, now).run();
    }
    console.info(`[USER ${installationId.slice(0, 8)}] [FEEDBACK] ${type.toUpperCase()} id=${result.meta?.last_row_id ?? "?"}`);
    return Response.json({ success: true, id: result.meta?.last_row_id ?? null });
  } catch {
    // 不向客户端暴露 D1 表结构或 SQL 错误；部署时应通过日志区分约束未迁移与临时数据库故障。
    return jsonError(503, "feedback_unavailable");
  }
}
