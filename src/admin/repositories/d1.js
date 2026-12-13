// Keep D1 access behind two small helpers so metric functions consistently bind
// values instead of interpolating user-controlled values into SQL.
export async function queryAll(env, sql, ...bindings) {
  return (await env.rolemi_metrics.prepare(sql).bind(...bindings).all()).results;
}

export async function queryFirst(env, sql, ...bindings) {
  return env.rolemi_metrics.prepare(sql).bind(...bindings).first();
}
