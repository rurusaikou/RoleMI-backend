export function isMissingAnalyticsColumn(error) {
  return /no such column:\s*(?:plugin_version|workflow_id)|has no column named\s+(?:plugin_version|workflow_id)/i
    .test(String(error?.message || error || ""));
}
