-- 职责：为全局基础材料包补充克制的结构化来源批次、入库分级与多维筛选画像字段，支持按批次与分级高效检索，不回写历史材料包。
ALTER TABLE ai_distill.library_packages
  ADD COLUMN IF NOT EXISTS source_batch text,
  ADD COLUMN IF NOT EXISTS material_grade text,
  ADD COLUMN IF NOT EXISTS package_profile jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE ai_distill.library_packages
  DROP CONSTRAINT IF EXISTS library_packages_source_batch_check,
  ADD CONSTRAINT library_packages_source_batch_check CHECK (
    source_batch IS NULL OR (btrim(source_batch) <> '' AND char_length(source_batch) <= 120)
  );

ALTER TABLE ai_distill.library_packages
  DROP CONSTRAINT IF EXISTS library_packages_material_grade_check,
  ADD CONSTRAINT library_packages_material_grade_check CHECK (
    material_grade IS NULL OR material_grade IN ('L1', 'L2', 'L3', 'L4', 'L4+', 'L4-C+', 'L5')
  );

ALTER TABLE ai_distill.library_packages
  DROP CONSTRAINT IF EXISTS library_packages_package_profile_check,
  ADD CONSTRAINT library_packages_package_profile_check CHECK (
    jsonb_typeof(package_profile) = 'object'
  );

CREATE INDEX IF NOT EXISTS idx_library_packages_source_batch
  ON ai_distill.library_packages(source_batch)
  WHERE source_batch IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_library_packages_material_grade
  ON ai_distill.library_packages(material_grade)
  WHERE material_grade IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_library_packages_profile_gin
  ON ai_distill.library_packages USING gin(package_profile)
  WHERE deleted_at IS NULL;
