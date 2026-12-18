-- 职责：更新新库的系统 Agent 和出题初始值，兼容 021 已插入的系统记录。保留其他模型及任务快照。
ALTER TABLE ai_distill.system_codex_config
  ALTER COLUMN model SET DEFAULT 'gpt-6.3-astra',
  ALTER COLUMN reasoning_effort SET DEFAULT 'medium',
  ALTER COLUMN authoring_defaults SET DEFAULT '{"model":"gpt-6.3-astra","reasoning_effort":"medium"}'::jsonb;

UPDATE ai_distill.system_codex_config
SET model = 'gpt-6.3-astra', reasoning_effort = 'medium', updated_at = now()
WHERE id = 1 AND model = 'gpt-6.1-sol';

UPDATE ai_distill.system_codex_config
SET authoring_defaults = authoring_defaults || '{"model":"gpt-6.3-astra","reasoning_effort":"medium"}'::jsonb,
    updated_at = now()
WHERE id = 1 AND authoring_defaults->>'model' = 'gpt-6.1-sol';
