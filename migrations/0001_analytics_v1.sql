-- RoleMI Analytics Phase 3 埋点字段，无损一次性迁移。
-- 执行前取得 D1 Time Travel bookmark；已存在任一字段时不要重复执行。
ALTER TABLE events ADD COLUMN plugin_version TEXT;
ALTER TABLE events ADD COLUMN workflow_id TEXT;
ALTER TABLE ai_calls ADD COLUMN plugin_version TEXT;
ALTER TABLE feedback ADD COLUMN plugin_version TEXT;

CREATE INDEX IF NOT EXISTS idx_events_version_date ON events(plugin_version, event_date);
CREATE INDEX IF NOT EXISTS idx_events_workflow ON events(workflow_id);
CREATE INDEX IF NOT EXISTS idx_ai_calls_version_created ON ai_calls(plugin_version, created_at);
CREATE INDEX IF NOT EXISTS idx_feedback_version_created ON feedback(plugin_version, created_at);
