-- 扩展 feedback.type CHECK，允许结果页一键“有帮助 / 没帮助”。
-- SQLite/D1 不能直接修改 CHECK，需要重建表并原样迁移历史反馈。
-- 一次性迁移：执行前取得 D1 Time Travel bookmark、导出 feedback，并确认表尚未包含新类型。
-- 整个重建在同一事务中完成；复制后的行数不一致会触发 CHECK 失败并回滚，旧表不会被删除。
-- 重复执行会因临时表/约束状态不符而失败。
PRAGMA foreign_keys = OFF;

BEGIN TRANSACTION;

ALTER TABLE feedback RENAME TO feedback_before_rating_types;

CREATE TABLE feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  installation_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN (
    'function_error', 'analysis_inaccurate', 'suggestion', 'other',
    'result_helpful', 'result_unhelpful'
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
  id, installation_id, type, content, job_id, job_title, jd_content,
  deep_analysis_result, match_result, revision_result, greeting_result, created_at
)
SELECT
  id, installation_id, type, content, job_id, job_title, jd_content,
  deep_analysis_result, match_result, revision_result, greeting_result, created_at
FROM feedback_before_rating_types;

-- 数据保护闸门：只有新旧表行数完全一致才允许继续删除旧表。
-- guard 只接受 1；不一致时 INSERT 写入 0，CHECK 失败并回滚整个事务。
CREATE TEMP TABLE feedback_migration_guard (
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

CREATE INDEX idx_feedback_created_at ON feedback(created_at);
CREATE INDEX idx_feedback_installation_created ON feedback(installation_id, created_at);
CREATE INDEX idx_feedback_type_created ON feedback(type, created_at);

COMMIT;

PRAGMA foreign_keys = ON;
