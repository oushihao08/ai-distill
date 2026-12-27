-- 原文组包：旧组合保留原有来源。新组合绑定独立整包版本，期次加载时固定整包化名版本。
ALTER TABLE ai_distill.library_bundles ADD COLUMN original_first boolean NOT NULL DEFAULT false;
ALTER TABLE ai_distill.library_bundles ALTER COLUMN original_first SET DEFAULT true;
ALTER TABLE ai_distill.library_bundles ADD CONSTRAINT bundle_original_source
  CHECK (NOT original_first OR (material_mode='original' AND alias_overrides='[]'::jsonb));

ALTER TABLE ai_distill.library_packages
  ADD COLUMN bundle_id uuid UNIQUE REFERENCES ai_distill.library_bundles(id) ON DELETE RESTRICT,
  ADD CONSTRAINT package_bundle_identity CHECK (bundle_id IS NULL OR bundle_id=id);
ALTER TABLE ai_distill.library_bundle_members
  ADD COLUMN extraction_job_id uuid,
  ADD CONSTRAINT bundle_source_extraction FOREIGN KEY (revision_id,extraction_job_id)
    REFERENCES ai_distill.library_jobs(revision_id,id) ON DELETE RESTRICT;
ALTER TABLE ai_distill.project_library_bundles
  ADD COLUMN selected_redaction_id uuid REFERENCES ai_distill.library_redactions(id) ON DELETE RESTRICT;

-- 声明冲突按原件字节身份判断。换包、换版或切换存储端不消除历史声明。
CREATE FUNCTION ai_distill.has_redacted_declaration(source_blob_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM ai_distill.library_blobs source
    JOIN ai_distill.library_blobs same_file ON same_file.storage_kind='file'
      AND same_file.sha256=source.sha256 AND same_file.size_bytes=source.size_bytes
    JOIN ai_distill.library_files f ON f.blob_id=same_file.id
    WHERE source.id=source_blob_id AND source.storage_kind='file'
      AND f.redaction_mode='declared_redacted'
  )
$$;

-- 旧检查点可能只记录失败的上一次尝试，无法追溯原提取；拒绝这种断链和直通导览。
CREATE FUNCTION ai_distill.is_document_extraction(extraction_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE lineage(id) AS (
    SELECT extraction_id
    UNION
    SELECT (src->>'job_id')::uuid
      FROM lineage l JOIN ai_distill.library_jobs job ON job.id=l.id
      CROSS JOIN LATERAL jsonb_array_elements(job.result_summary->'reused_sources') src
  )
  SELECT NOT EXISTS (
    SELECT 1 FROM lineage l
    LEFT JOIN ai_distill.library_jobs job ON job.id=l.id
    LEFT JOIN ai_distill.library_packages pkg ON pkg.id=job.package_id
    WHERE job.id IS NULL OR job.kind<>'extract' OR job.status<>'succeeded'
       OR pkg.id IS NULL OR pkg.bundle_id IS NOT NULL
       OR job.input_snapshot->>'protocol'='direct-raw-passthrough-v1'
  )
$$;

-- 组合只能由原始基础包创建，不能嵌套，也不能绕过成员占用走单包加载。
CREATE FUNCTION ai_distill.guard_bundle_input() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ai_distill.library_packages WHERE id=NEW.package_id AND bundle_id IS NOT NULL) THEN
    RAISE EXCEPTION 'derived bundles cannot be used as base packages' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='library_bundle_members' THEN
    IF NEW.redaction_id IS NOT NULL OR NEW.preparation_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM ai_distill.library_jobs j
      JOIN ai_distill.library_packages p ON p.id=j.package_id AND p.current_revision_id=j.revision_id
      WHERE j.id=NEW.extraction_job_id AND j.revision_id=NEW.revision_id AND j.package_id=NEW.package_id
        AND j.kind='extract' AND j.status='succeeded'
        AND ai_distill.is_document_extraction(j.id)
        AND NOT EXISTS (SELECT 1 FROM ai_distill.library_files f WHERE f.revision_id=j.revision_id
          AND (f.redaction_mode<>'model' OR ai_distill.has_redacted_declaration(f.blob_id)))
    ) THEN
      RAISE EXCEPTION 'bundle requires original extraction' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bundle_input BEFORE INSERT ON ai_distill.library_bundle_members
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_bundle_input();
CREATE TRIGGER base_package_only BEFORE INSERT OR UPDATE OF package_id ON ai_distill.project_library_packages
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_bundle_input();

-- 即使通过导入或补提接口，已封版的组合也不能被换卷或重提。
CREATE FUNCTION ai_distill.guard_bundle_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ai_distill.library_packages WHERE id=NEW.package_id AND bundle_id IS NOT NULL
               AND current_revision_id IS NOT NULL) THEN
    RAISE EXCEPTION 'bundle source revision is sealed' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fixed_bundle_revision BEFORE INSERT ON ai_distill.library_revisions
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_bundle_source();
CREATE TRIGGER fixed_bundle_extraction BEFORE INSERT ON ai_distill.library_jobs
  FOR EACH ROW WHEN (NEW.kind IN ('intake','extract')) EXECUTE FUNCTION ai_distill.guard_bundle_source();

CREATE FUNCTION ai_distill.guard_bundle_selection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.selected_redaction_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ai_distill.library_packages p
      JOIN ai_distill.library_redactions r ON r.package_id=p.id AND r.revision_id=p.current_revision_id
      JOIN ai_distill.library_jobs j ON j.id=r.redaction_job_id
      WHERE p.bundle_id=NEW.bundle_id AND r.id=NEW.selected_redaction_id AND j.status='succeeded'
        AND r.validation_report->>'usable_for_question'='true'
        AND r.validation_report->>'material_processing_mode'='aliases'
        AND (j.result_summary->'latest_program_validation'->>'valid') IS DISTINCT FROM 'false'
  ) THEN
    RAISE EXCEPTION 'invalid whole-bundle redaction' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bundle_selection BEFORE INSERT OR UPDATE OF selected_redaction_id,bundle_id ON ai_distill.project_library_bundles
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_bundle_selection();

-- 沿用 066 的单包和历史组合校验，新组合的题目模式及脱敏身份以期次加载时的选版为准。
CREATE OR REPLACE FUNCTION ai_distill.validate_question_library_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  backend text;
  workflow_kind text;
  markdown_kind text;
  index_kind text;
  expected_markdown_kind text;
  expected_index_kind text;
  package_deleted timestamptz;
  bundle_deleted timestamptz;
  bundle_mode text;
  relation_removed timestamptz;
  project_deleted timestamptz;
  selected_revision uuid;
  selected_redaction uuid;
  usable boolean;
  actual_source_digest text;
  extraction_job uuid;
  expected_files integer;
  actual_files integer;
  member_count integer;
  invalid_members integer;
  member_artifact jsonb;
  member_art_kind text;
BEGIN
  expected_markdown_kind := CASE WHEN NEW.material_mode = 'original' THEN 'source_markdown' ELSE 'redacted_markdown' END;
  expected_index_kind := CASE WHEN NEW.material_mode = 'original' THEN 'source_index' ELSE 'redacted_index' END;

  IF NEW.bundle_id IS NULL THEN
    SELECT p.material_backend, w.workflow_kind, lp.deleted_at, l.removed_at, p.deleted_at, l.selected_revision_id, l.selected_redaction_id
      INTO backend, workflow_kind, package_deleted, relation_removed, project_deleted, selected_revision, selected_redaction
      FROM ai_distill.projects p
      JOIN ai_distill.workflows w ON w.project_id = p.id
      JOIN ai_distill.project_library_packages l ON l.id = NEW.project_material_id AND l.project_id = p.id AND l.package_id = NEW.package_id
      JOIN ai_distill.library_packages lp ON lp.id = l.package_id
      WHERE p.id = NEW.project_id AND w.id = NEW.workflow_id;
    IF backend IS NULL OR workflow_kind IS DISTINCT FROM 'question' THEN
      RAISE EXCEPTION 'library source requires an active project question workflow' USING ERRCODE = '23514';
    END IF;
    IF package_deleted IS NOT NULL OR relation_removed IS NOT NULL OR project_deleted IS NOT NULL THEN
      RAISE EXCEPTION 'new question source cannot use archived package or removed link' USING ERRCODE = '23514';
    END IF;
    IF selected_revision IS DISTINCT FROM NEW.revision_id OR selected_redaction IS DISTINCT FROM NEW.redaction_id THEN
      RAISE EXCEPTION 'question source must match currently selected revision and redaction' USING ERRCODE = '23514';
    END IF;

    IF NEW.material_mode = 'redacted' THEN
      SELECT validation_report->>'usable_for_question' = 'true', output_digest INTO usable, actual_source_digest
        FROM ai_distill.library_redactions WHERE id = NEW.redaction_id AND revision_id = NEW.revision_id;
      IF usable IS DISTINCT FROM true OR actual_source_digest IS DISTINCT FROM NEW.source_digest THEN
        RAISE EXCEPTION 'question source requires usable matching redaction' USING ERRCODE = '23514';
      END IF;
    ELSE
      IF NEW.redaction_id IS NOT NULL OR NEW.source_digest !~ '^[a-f0-9]{64}$' THEN
        RAISE EXCEPTION 'original question source requires an extraction digest without a redaction' USING ERRCODE = '23514';
      END IF;
      SELECT r.file_count, j.id INTO expected_files, extraction_job
        FROM ai_distill.library_revisions r
        JOIN ai_distill.library_jobs j ON j.revision_id = r.id AND j.kind = 'extract' AND j.status = 'succeeded'
        WHERE r.id = NEW.revision_id AND r.package_id = NEW.package_id AND r.state = 'ready'
        ORDER BY j.finished_at DESC, j.id DESC LIMIT 1;
      SELECT count(*)::integer INTO actual_files FROM ai_distill.library_documents
        WHERE revision_id = NEW.revision_id AND extraction_job_id = extraction_job;
      IF extraction_job IS NULL OR expected_files IS NULL OR expected_files < 1 OR actual_files <> expected_files THEN
        RAISE EXCEPTION 'question source requires complete successful extraction' USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSE
    SELECT p.material_backend, w.workflow_kind, lb.deleted_at, CASE WHEN plb.selected_redaction_id IS NOT NULL THEN 'redacted' ELSE lb.material_mode END,
           lb.bundle_digest, plb.removed_at, p.deleted_at
      INTO backend, workflow_kind, bundle_deleted, bundle_mode, actual_source_digest, relation_removed, project_deleted
      FROM ai_distill.projects p
      JOIN ai_distill.workflows w ON w.project_id = p.id
      JOIN ai_distill.project_library_bundles plb ON plb.id = NEW.project_bundle_id AND plb.project_id = p.id AND plb.bundle_id = NEW.bundle_id
      JOIN ai_distill.library_bundles lb ON lb.id = plb.bundle_id
      WHERE p.id = NEW.project_id AND w.id = NEW.workflow_id
        AND plb.selected_redaction_id IS NOT DISTINCT FROM (NEW.snapshot_manifest#>>'{origin,bundle_redaction_id}')::uuid;
    IF backend IS NULL OR workflow_kind IS DISTINCT FROM 'question' THEN
      RAISE EXCEPTION 'bundle question source requires an active project question workflow' USING ERRCODE = '23514';
    END IF;
    IF bundle_deleted IS NOT NULL OR relation_removed IS NOT NULL OR project_deleted IS NOT NULL THEN
      RAISE EXCEPTION 'new bundle question source cannot use archived bundle or removed link' USING ERRCODE = '23514';
    END IF;
    IF bundle_mode IS DISTINCT FROM NEW.material_mode OR actual_source_digest IS DISTINCT FROM NEW.source_digest THEN
      RAISE EXCEPTION 'bundle question source mode or digest mismatch' USING ERRCODE = '23514';
    END IF;
    SELECT count(*)::integer,
           count(*) FILTER (WHERE lp.deleted_at IS NOT NULL OR lr.state IS DISTINCT FROM 'ready')::integer
      INTO member_count, invalid_members
      FROM ai_distill.library_bundle_members bm
      JOIN ai_distill.library_packages lp ON lp.id = bm.package_id
      JOIN ai_distill.library_revisions lr ON lr.id = bm.revision_id AND lr.package_id = bm.package_id
      WHERE bm.bundle_id = NEW.bundle_id;
    IF member_count < 2 OR invalid_members > 0 THEN
      RAISE EXCEPTION 'bundle question source requires active ready member packages' USING ERRCODE = '23514';
    END IF;
    IF jsonb_typeof(NEW.snapshot_manifest->'member_markdowns') IS DISTINCT FROM 'array'
       OR jsonb_array_length(NEW.snapshot_manifest->'member_markdowns') <> member_count THEN
      RAISE EXCEPTION 'bundle question source requires per-member markdown artifacts' USING ERRCODE = '23514';
    END IF;
    FOR member_artifact IN SELECT * FROM jsonb_array_elements(NEW.snapshot_manifest->'member_markdowns') LOOP
      SELECT kind INTO member_art_kind
        FROM ai_distill.artifacts
        WHERE workflow_id = NEW.workflow_id AND id = (member_artifact->>'artifact_id')::uuid;
      IF member_art_kind IS DISTINCT FROM expected_markdown_kind THEN
        RAISE EXCEPTION 'bundle member markdown artifact missing or kind mismatch' USING ERRCODE = '23514';
      END IF;
    END LOOP;
  END IF;

  SELECT kind INTO markdown_kind FROM ai_distill.artifacts WHERE workflow_id = NEW.workflow_id AND id = NEW.markdown_artifact_id;
  SELECT kind INTO index_kind FROM ai_distill.artifacts WHERE workflow_id = NEW.workflow_id AND id = NEW.index_artifact_id;
  IF markdown_kind IS DISTINCT FROM expected_markdown_kind OR index_kind IS DISTINCT FROM expected_index_kind THEN
    RAISE EXCEPTION 'question source requires matching private markdown and index artifacts' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
