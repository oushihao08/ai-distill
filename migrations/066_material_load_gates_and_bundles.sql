-- 066: 项目级材料加载准入策略与一等公民【材料包组合】（library_bundles）契约

ALTER TABLE ai_distill.projects
  ADD COLUMN IF NOT EXISTS material_load_policy jsonb
  CHECK (material_load_policy IS NULL OR jsonb_typeof(material_load_policy) = 'object');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'library_preparations_package_revision_id_unique'
  ) THEN
    ALTER TABLE ai_distill.library_preparations
      ADD CONSTRAINT library_preparations_package_revision_id_unique UNIQUE (package_id, revision_id, id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS ai_distill.library_bundles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_key uuid UNIQUE,
  request_digest text CHECK (request_digest IS NULL OR request_digest ~ '^[a-f0-9]{64}$'),
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
  tags text[] NOT NULL DEFAULT '{}'::text[],
  material_mode text NOT NULL CHECK (material_mode IN ('redacted', 'original')),
  processing_mode text NOT NULL CHECK (processing_mode IN ('aliases', 'original')),
  template_key text NOT NULL DEFAULT 'custom' CHECK (btrim(template_key) <> '' AND char_length(template_key) <= 80),
  blueprint jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(blueprint) = 'object'),
  alias_overrides jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(alias_overrides) = 'array'),
  member_count integer NOT NULL CHECK (member_count >= 2 AND member_count <= 12),
  estimated_page_count integer CHECK (estimated_page_count IS NULL OR estimated_page_count >= 0),
  bundle_digest text NOT NULL CHECK (bundle_digest ~ '^[a-f0-9]{64}$'),
  lock_version bigint NOT NULL DEFAULT 1 CHECK (lock_version > 0),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT library_bundles_mode_pair CHECK (
    (material_mode = 'redacted' AND processing_mode = 'aliases')
    OR (material_mode = 'original' AND processing_mode = 'original')
  )
);

CREATE INDEX IF NOT EXISTS library_bundles_active_created_idx
  ON ai_distill.library_bundles(created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS ai_distill.library_bundle_members (
  bundle_id uuid NOT NULL REFERENCES ai_distill.library_bundles(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 1 AND position <= 12),
  package_id uuid NOT NULL REFERENCES ai_distill.library_packages(id) ON DELETE RESTRICT,
  revision_id uuid NOT NULL,
  redaction_id uuid,
  preparation_id uuid,
  member_label text NOT NULL DEFAULT '' CHECK (char_length(member_label) <= 200),
  member_role text NOT NULL DEFAULT '' CHECK (char_length(member_role) <= 1000),
  estimated_page_count integer CHECK (estimated_page_count IS NULL OR estimated_page_count >= 0),
  PRIMARY KEY (bundle_id, position),
  CONSTRAINT library_bundle_members_bundle_package_unique UNIQUE (bundle_id, package_id),
  CONSTRAINT library_bundle_members_package_revision_fk FOREIGN KEY (package_id, revision_id)
    REFERENCES ai_distill.library_revisions(package_id, id) ON DELETE RESTRICT,
  CONSTRAINT library_bundle_members_revision_redaction_fk FOREIGN KEY (revision_id, redaction_id)
    REFERENCES ai_distill.library_redactions(revision_id, id) ON DELETE RESTRICT,
  CONSTRAINT library_bundle_members_package_preparation_fk FOREIGN KEY (package_id, revision_id, preparation_id)
    REFERENCES ai_distill.library_preparations(package_id, revision_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS library_bundle_members_package_idx
  ON ai_distill.library_bundle_members(package_id);

CREATE OR REPLACE FUNCTION ai_distill.guard_library_bundle_member_immutability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'library_bundle_members rows are immutable' USING ERRCODE = '55000';
END $$;

DROP TRIGGER IF EXISTS library_bundle_members_immutable ON ai_distill.library_bundle_members;
CREATE TRIGGER library_bundle_members_immutable
  BEFORE UPDATE OR DELETE ON ai_distill.library_bundle_members
  FOR EACH ROW EXECUTE FUNCTION ai_distill.guard_library_bundle_member_immutability();

CREATE OR REPLACE FUNCTION ai_distill.validate_library_bundle_member() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b_mode text;
  b_deleted timestamptz;
  p_deleted timestamptz;
  r_state text;
  usable boolean;
  prep_redaction uuid;
  prep_status text;
BEGIN
  SELECT material_mode, deleted_at INTO b_mode, b_deleted
    FROM ai_distill.library_bundles WHERE id = NEW.bundle_id;
  IF b_mode IS NULL OR b_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'bundle member requires an active library bundle' USING ERRCODE = '23514';
  END IF;
  SELECT deleted_at INTO p_deleted FROM ai_distill.library_packages WHERE id = NEW.package_id;
  SELECT state INTO r_state FROM ai_distill.library_revisions WHERE id = NEW.revision_id AND package_id = NEW.package_id;
  IF p_deleted IS NOT NULL OR r_state IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'bundle member requires an active package and ready revision' USING ERRCODE = '23514';
  END IF;
  IF b_mode = 'redacted' THEN
    IF NEW.redaction_id IS NULL THEN
      RAISE EXCEPTION 'redacted bundle member requires redaction_id' USING ERRCODE = '23514';
    END IF;
    SELECT validation_report->>'usable_for_question' = 'true' INTO usable
      FROM ai_distill.library_redactions WHERE id = NEW.redaction_id AND revision_id = NEW.revision_id;
    IF usable IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'redacted bundle member requires a usable redaction' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.redaction_id IS NOT NULL THEN
    RAISE EXCEPTION 'original bundle member cannot carry redaction_id' USING ERRCODE = '23514';
  END IF;
  IF NEW.preparation_id IS NOT NULL THEN
    SELECT p.redaction_id, j.status INTO prep_redaction, prep_status
      FROM ai_distill.library_preparations p
      JOIN ai_distill.library_jobs j ON j.id = p.job_id
      WHERE p.id = NEW.preparation_id AND p.package_id = NEW.package_id AND p.revision_id = NEW.revision_id;
    IF prep_status IS DISTINCT FROM 'succeeded' OR prep_redaction IS DISTINCT FROM NEW.redaction_id THEN
      RAISE EXCEPTION 'bundle member preparation must be succeeded and match member source' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS library_bundle_members_validate ON ai_distill.library_bundle_members;
CREATE TRIGGER library_bundle_members_validate
  BEFORE INSERT ON ai_distill.library_bundle_members
  FOR EACH ROW EXECUTE FUNCTION ai_distill.validate_library_bundle_member();

CREATE TABLE IF NOT EXISTS ai_distill.project_library_bundles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES ai_distill.projects(id) ON DELETE RESTRICT,
  bundle_id uuid NOT NULL REFERENCES ai_distill.library_bundles(id) ON DELETE RESTRICT,
  position integer NOT NULL CHECK (position > 0),
  lock_version bigint NOT NULL DEFAULT 1 CHECK (lock_version > 0),
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_library_bundles_id_project_bundle_unique UNIQUE (id, project_id, bundle_id),
  CONSTRAINT project_library_bundles_id_bundle_unique UNIQUE (id, bundle_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS project_library_bundles_active_unique
  ON ai_distill.project_library_bundles(project_id, bundle_id)
  WHERE removed_at IS NULL;

CREATE INDEX IF NOT EXISTS project_library_bundles_project_position
  ON ai_distill.project_library_bundles(project_id, position, id)
  WHERE removed_at IS NULL;

CREATE TABLE IF NOT EXISTS ai_distill.project_library_bundle_uses (
  project_bundle_id uuid NOT NULL,
  bundle_id uuid NOT NULL,
  package_id uuid NOT NULL,
  material_use_id uuid NOT NULL REFERENCES ai_distill.project_material_uses(id) ON DELETE RESTRICT,
  PRIMARY KEY (project_bundle_id, package_id),
  CONSTRAINT project_library_bundle_uses_loaded_fk FOREIGN KEY (project_bundle_id, bundle_id)
    REFERENCES ai_distill.project_library_bundles(id, bundle_id) ON DELETE CASCADE,
  CONSTRAINT project_library_bundle_uses_member_fk FOREIGN KEY (bundle_id, package_id)
    REFERENCES ai_distill.library_bundle_members(bundle_id, package_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS project_library_bundle_uses_use_idx
  ON ai_distill.project_library_bundle_uses(material_use_id);

CREATE OR REPLACE FUNCTION ai_distill.validate_project_library_bundle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p_deleted timestamptz;
  b_deleted timestamptz;
  archived_members integer;
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.removed_at IS NULL
     AND NEW.removed_at IS NOT NULL
     AND NEW.project_id = OLD.project_id
     AND NEW.bundle_id = OLD.bundle_id THEN
    RETURN NEW;
  END IF;
  SELECT deleted_at INTO p_deleted FROM ai_distill.projects WHERE id = NEW.project_id;
  SELECT deleted_at INTO b_deleted FROM ai_distill.library_bundles WHERE id = NEW.bundle_id;
  SELECT count(*)::integer INTO archived_members
    FROM ai_distill.library_bundle_members bm
    JOIN ai_distill.library_packages lp ON lp.id = bm.package_id
    WHERE bm.bundle_id = NEW.bundle_id AND lp.deleted_at IS NOT NULL;
  IF p_deleted IS NOT NULL OR b_deleted IS NOT NULL OR archived_members > 0 THEN
    RAISE EXCEPTION 'active project bundle link requires active project, bundle, and member packages' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS project_library_bundles_validate ON ai_distill.project_library_bundles;
CREATE TRIGGER project_library_bundles_validate
  BEFORE INSERT OR UPDATE ON ai_distill.project_library_bundles
  FOR EACH ROW EXECUTE FUNCTION ai_distill.validate_project_library_bundle();

ALTER TABLE ai_distill.question_library_sources
  ALTER COLUMN project_material_id DROP NOT NULL,
  ALTER COLUMN package_id DROP NOT NULL,
  ALTER COLUMN revision_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS bundle_id uuid REFERENCES ai_distill.library_bundles(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS project_bundle_id uuid;

ALTER TABLE ai_distill.question_library_sources
  DROP CONSTRAINT IF EXISTS question_library_sources_material_mode_pair,
  DROP CONSTRAINT IF EXISTS question_library_sources_origin_shape,
  DROP CONSTRAINT IF EXISTS question_library_sources_loaded_bundle_fk;

ALTER TABLE ai_distill.question_library_sources
  ADD CONSTRAINT question_library_sources_loaded_bundle_fk
    FOREIGN KEY (project_bundle_id, project_id, bundle_id)
    REFERENCES ai_distill.project_library_bundles(id, project_id, bundle_id) ON DELETE RESTRICT,
  ADD CONSTRAINT question_library_sources_origin_shape CHECK (
    (project_material_id IS NOT NULL
     AND package_id IS NOT NULL
     AND revision_id IS NOT NULL
     AND bundle_id IS NULL
     AND project_bundle_id IS NULL
     AND ((material_mode = 'redacted' AND redaction_id IS NOT NULL)
          OR (material_mode = 'original' AND redaction_id IS NULL)))
    OR
    (project_material_id IS NULL
     AND package_id IS NULL
     AND revision_id IS NULL
     AND redaction_id IS NULL
     AND bundle_id IS NOT NULL
     AND project_bundle_id IS NOT NULL)
  );

CREATE INDEX IF NOT EXISTS question_library_sources_bundle
  ON ai_distill.question_library_sources(bundle_id)
  WHERE bundle_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS question_library_sources_project_bundle
  ON ai_distill.question_library_sources(project_id, bundle_id)
  WHERE bundle_id IS NOT NULL;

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
    SELECT p.material_backend, w.workflow_kind, lb.deleted_at, lb.material_mode, lb.bundle_digest, plb.removed_at, p.deleted_at
      INTO backend, workflow_kind, bundle_deleted, bundle_mode, actual_source_digest, relation_removed, project_deleted
      FROM ai_distill.projects p
      JOIN ai_distill.workflows w ON w.project_id = p.id
      JOIN ai_distill.project_library_bundles plb ON plb.id = NEW.project_bundle_id AND plb.project_id = p.id AND plb.bundle_id = NEW.bundle_id
      JOIN ai_distill.library_bundles lb ON lb.id = plb.bundle_id
      WHERE p.id = NEW.project_id AND w.id = NEW.workflow_id;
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

CREATE OR REPLACE FUNCTION ai_distill.protect_project_group_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.project_group_id IS DISTINCT FROM OLD.project_group_id AND (
    EXISTS(SELECT 1 FROM ai_distill.workflows WHERE project_id = OLD.id)
    OR EXISTS(SELECT 1 FROM ai_distill.project_material_uses WHERE owner_phase_id = OLD.id)
    OR EXISTS(SELECT 1 FROM ai_distill.project_library_packages WHERE project_id = OLD.id)
    OR EXISTS(SELECT 1 FROM ai_distill.project_library_bundles WHERE project_id = OLD.id)
  ) THEN
    RAISE EXCEPTION 'a used phase cannot move to another project' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
