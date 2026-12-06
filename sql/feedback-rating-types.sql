-- 扩展 feedback.type CHECK，支持结果页点赞、点踩。
-- SQLite/D1 不支持直接修改 CHECK，因此通过重建表迁移。
-- 执行前备份 feedback 表并取得 D1 Time Travel bookmark。
-- 本脚本为一次性迁移，不应重复执行。
-- 远程文件导入的事务由 D1 管理。

ALTER TABLE feedback RENAME TO feedback_before_rating_types;

CREATE TABLE feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  installation_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN (
    'function_error',
    'analysis_inaccurate',
    'suggestion',
    'other',
    'result_helpful',
    'result_unhelpful'
  )),
  content TEXT NOT NULL,
  job_id TEXT,
  job_title TEXT,
  jd_content TEXT,
  deep_analysis_result TEXT,
  match_result TEXT,
  revision_result TEXT,
  greeting_result TEXT,
  created_at TEXT NOT NULL
);

INSERT INTO feedback (
  id,
  installation_id,
  type,
  content,
  job_id,
  job_title,
  jd_content,
  deep_analysis_result,
  match_result,
  revision_result,
  greeting_result,
  created_at
)
SELECT
  id,
  installation_id,
  type,
  content,
  job_id,
  job_title,
  jd_content,
  deep_analysis_result,
  match_result,
  revision_result,
  greeting_result,
  created_at
FROM feedback_before_rating_types;

-- 数据保护：确认新旧表记录数量一致。
CREATE TABLE feedback_migration_guard (
  rows_match INTEGER NOT NULL CHECK (rows_match = 1)
);

INSERT INTO feedback_migration_guard (rows_match)
SELECT CASE
  WHEN (SELECT COUNT(*) FROM feedback) =
       (SELECT COUNT(*) FROM feedback_before_rating_types)
  THEN 1 ELSE 0
END;

DROP TABLE feedback_migration_guard;

DROP TABLE feedback_before_rating_types;

CREATE INDEX idx_feedback_created_at
  ON feedback(created_at);

CREATE INDEX idx_feedback_installation_created
  ON feedback(installation_id, created_at);

CREATE INDEX idx_feedback_type_created
  ON feedback(type, created_at);