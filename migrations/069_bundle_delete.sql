-- 职责：仅在删除组合包时清理其独立派生版本和私有结果。入口是 library_bundles 的行删除。
-- 不改历史数据，不关闭基础包的不可变保护。保留原有 UPDATE 校验及全部来源外键。

-- 与组合删除同事务写入。按原 ID、原版本重放时仅重试未清理的私有副本。
-- pending_jobs 以任务 UUID 为键，只保存归属和离线目录身份，不保存材料、模型配置或回复。
CREATE TABLE ai_distill.library_bundle_deletions (
  bundle_id uuid PRIMARY KEY,
  lock_version bigint NOT NULL CHECK (lock_version > 0),
  deleted_redactions integer NOT NULL CHECK (deleted_redactions >= 0),
  pending_jobs jsonb NOT NULL CHECK (jsonb_typeof(pending_jobs) = 'object'),
  deleted_at timestamptz NOT NULL DEFAULT now()
);

-- 066 的成员外键已有 ON DELETE CASCADE；只有父组合已被删除的级联才能移除成员引用。
CREATE OR REPLACE FUNCTION ai_distill.guard_library_bundle_member_immutability()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1
     AND NOT EXISTS (SELECT 1 FROM ai_distill.library_bundles WHERE id = OLD.bundle_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'library_bundle_members rows are immutable' USING ERRCODE = '55000';
END $$;

-- 直接 DELETE 一律拒绝。嵌套删除还必须命中父触发器刚锁定的唯一派生版本或其文本对象。
CREATE FUNCTION ai_distill.guard_bundle_child_delete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target_revision uuid := NULLIF(current_setting('ai_distill.purge_bundle_revision', true), '')::uuid;
BEGIN
  IF pg_trigger_depth() > 1 AND target_revision IS NOT NULL THEN
    IF TG_TABLE_NAME = 'library_blobs' THEN
      IF OLD.storage_kind = 'database_text'
         AND OLD.id = ANY(NULLIF(current_setting('ai_distill.purge_bundle_texts', true), '')::uuid[]) THEN
        RETURN OLD;
      END IF;
    ELSIF TG_TABLE_NAME = 'library_revisions' THEN
      IF OLD.id = target_revision THEN RETURN OLD; END IF;
    ELSIF OLD.revision_id = target_revision THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = '55000';
END $$;

-- 042/049 的更新校验和 054 的原子任务状态机不变。删除改用单独的受限触发器。
DROP TRIGGER library_blobs_immutable ON ai_distill.library_blobs;
CREATE TRIGGER library_blobs_immutable BEFORE UPDATE ON ai_distill.library_blobs
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_library_immutable_rows();
DROP TRIGGER library_files_immutable ON ai_distill.library_files;
CREATE TRIGGER library_files_immutable BEFORE UPDATE ON ai_distill.library_files
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_library_immutable_rows();
DROP TRIGGER library_documents_immutable ON ai_distill.library_documents;
CREATE TRIGGER library_documents_immutable BEFORE UPDATE ON ai_distill.library_documents
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_library_immutable_rows();
DROP TRIGGER library_redactions_immutable ON ai_distill.library_redactions;
CREATE TRIGGER library_redactions_immutable BEFORE UPDATE ON ai_distill.library_redactions
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_library_immutable_rows();
DROP TRIGGER library_revisions_transition ON ai_distill.library_revisions;
CREATE TRIGGER library_revisions_transition BEFORE UPDATE ON ai_distill.library_revisions
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_library_immutable_rows();
DROP TRIGGER library_jobs_transition ON ai_distill.library_jobs;
CREATE TRIGGER library_jobs_transition BEFORE UPDATE ON ai_distill.library_jobs
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_atomic_library_job();

DO $$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'library_blobs', 'library_files', 'library_documents', 'library_redactions', 'library_revisions', 'library_jobs'
  ] LOOP
    EXECUTE format('CREATE TRIGGER bundle_child_delete_guard BEFORE DELETE ON ai_distill.%I
      FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_bundle_child_delete()', relation_name);
  END LOOP;
END $$;

CREATE FUNCTION ai_distill.delete_bundle_contents() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owned_revision uuid;
  text_ids uuid[];
BEGIN
  SELECT current_revision_id INTO owned_revision FROM ai_distill.library_packages
    WHERE bundle_id = OLD.id AND id = OLD.id FOR UPDATE;
  -- 历史组合只有成员引用，绝不能沿成员的 package_id 或 redaction_id 清理。
  IF NOT FOUND THEN RETURN OLD; END IF;
  PERFORM 1 FROM ai_distill.library_revisions
    WHERE id = owned_revision AND package_id = OLD.id
      AND source_info->>'kind' = 'bundle' AND source_info->>'bundle_id' = OLD.id::text FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM ai_distill.library_revisions
                          WHERE package_id = OLD.id AND id <> owned_revision) THEN
    RAISE EXCEPTION 'invalid derived bundle revision' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM ai_distill.library_jobs
             WHERE package_id = OLD.id AND status IN ('queued', 'running')) THEN
    RAISE EXCEPTION 'bundle has active jobs' USING ERRCODE = '55000';
  END IF;

  -- 只回收脱敏文本；原始文件和提取正文均引用基础包。先按稳定顺序锁住候选，再按剩余引用判断。
  SELECT ARRAY(
    SELECT markdown_blob_id FROM ai_distill.library_redactions WHERE package_id = OLD.id
    UNION SELECT index_blob_id FROM ai_distill.library_redactions WHERE package_id = OLD.id
  ) INTO text_ids;
  PERFORM id FROM ai_distill.library_blobs WHERE id = ANY(text_ids) AND storage_kind = 'database_text'
    ORDER BY content_type DESC, id FOR UPDATE;
  PERFORM set_config('ai_distill.purge_bundle_revision', owned_revision::text, true);
  PERFORM set_config('ai_distill.purge_bundle_texts', text_ids::text, true);
  DELETE FROM ai_distill.library_preparations WHERE package_id = OLD.id;
  DELETE FROM ai_distill.library_load_eligibility WHERE revision_id = owned_revision;
  DELETE FROM ai_distill.library_redactions WHERE package_id = OLD.id;
  DELETE FROM ai_distill.library_documents WHERE revision_id = owned_revision;
  DELETE FROM ai_distill.execution_dispatches d USING ai_distill.library_jobs j
    WHERE d.job_kind = 'library' AND d.job_id = j.id AND j.package_id = OLD.id;
  DELETE FROM ai_distill.library_jobs WHERE package_id = OLD.id;
  DELETE FROM ai_distill.library_files WHERE revision_id = owned_revision;
  UPDATE ai_distill.library_packages SET current_revision_id = NULL WHERE bundle_id = OLD.id;
  DELETE FROM ai_distill.library_revisions WHERE id = owned_revision;
  DELETE FROM ai_distill.library_packages WHERE bundle_id = OLD.id;
  DELETE FROM ai_distill.library_blobs b
    WHERE b.id = ANY(text_ids) AND b.storage_kind = 'database_text'
      AND NOT EXISTS (SELECT 1 FROM ai_distill.library_redactions r
                      WHERE r.markdown_blob_id = b.id OR r.index_blob_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM ai_distill.library_documents d WHERE d.document_blob_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM ai_distill.library_files f WHERE f.blob_id = b.id);
  PERFORM set_config('ai_distill.purge_bundle_revision', '', true);
  PERFORM set_config('ai_distill.purge_bundle_texts', '', true);
  RETURN OLD;
END $$;

CREATE TRIGGER library_bundles_delete_contents BEFORE DELETE ON ai_distill.library_bundles
  FOR EACH ROW EXECUTE FUNCTION ai_distill.delete_bundle_contents();
