/**
 * 职责：将一个组合包的固定版本按原始成员边界投射为建题用的独立附件。
 * 入口：readBundleVolumes。只读组合自己的原文或化名索引、同版整理，返回值不写回材料库。
 */
import { createHash } from 'node:crypto';
import { HTTPException } from 'hono/http-exception';
import type { PoolClient } from 'pg';
import { preparationBlocks, preparationUnits, type MaterialPreparationResult } from '../../shared/material-preparation-result';
import { findMatchingPreparation, readPreparationSource } from './preparation';

type Selection = {
  package_id: string;
  revision_id: string;
  extraction_job_id: string;
  redaction_id: string | null;
  files: Array<{file_id: string; source_file_id: string; member_position: number}>;
};
type Volume = {
  parsed_index: any;
  markdown: string;
  material_scope?: { preparation_id: string; result: MaterialPreparationResult };
};

const conflict = (message: string) => new HTTPException(409, {message});
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

async function selectedIndex(db: Pick<PoolClient, 'query'>, selection: Selection) {
  if (!selection.redaction_id) {
    const source = await readPreparationSource(db, selection.revision_id, {extraction_job_id: selection.extraction_job_id});
    return source.index;
  }
  const row = (await db.query(
    `SELECT i.text_content AS index_text, i.sha256 AS index_sha, m.text_content AS markdown, m.sha256 AS markdown_sha
     FROM ai_distill.library_redactions r
     JOIN ai_distill.library_blobs i ON i.id=r.index_blob_id
     JOIN ai_distill.library_blobs m ON m.id=r.markdown_blob_id
     WHERE r.id=$1 AND r.package_id=$2 AND r.revision_id=$3 AND r.extraction_job_id=$4`,
    [selection.redaction_id, selection.package_id, selection.revision_id, selection.extraction_job_id],
  )).rows[0];
  if (!row || hash(row.index_text) !== row.index_sha || hash(row.markdown) !== row.markdown_sha) {
    throw conflict('组合包化名正文或索引摘要不匹配');
  }
  const index = JSON.parse(row.index_text);
  if (index.format !== 'redacted-index-v2' || index.redacted_sha256 !== row.markdown_sha ||
      !Array.isArray(index.prepared_documents) || !index.prepared_documents.length) {
    throw conflict('组合包缺少可按卷读取的化名索引');
  }
  return index;
}

export async function readBundleVolumes(db: Pick<PoolClient, 'query'>, selection: Selection, projectId: string) {
  const [index, prep] = await Promise.all([
    selectedIndex(db, selection),
    findMatchingPreparation(db, selection, projectId),
  ]);
  const files = new Map(selection.files.map(file => [file.file_id, file]));
  function source(id: string) {
    const file = files.get(id);
    if (!file) throw conflict('组合包文件与来源映射不一致');
    return file;
  }
  if (index.materials.length !== files.size ||
      new Set(index.materials.map((item: any) => item.material_id)).size !== files.size) {
    throw conflict('组合包文件索引不完整');
  }
  const volumes = new Map<number, Volume>();
  for (const item of index.materials) {
    const file = source(item.material_id);
    let volume = volumes.get(file.member_position);
    if (!volume) {
      volume = {parsed_index: {format: index.format, materials: [], pages: [], prepared_documents: []}, markdown: ''};
      volumes.set(file.member_position, volume);
    }
    volume.parsed_index.materials.push({...item, material_id: file.source_file_id});
  }
  for (const page of index.pages ?? []) {
    const file = source(page.material_id);
    volumes.get(file.member_position)!.parsed_index.pages.push({...page, material_id: file.source_file_id});
  }
  for (const doc of index.prepared_documents ?? []) {
    const owner = source(doc.segments?.[0]?.file_id).member_position;
    const segments = doc.segments.map((segment: {file_id: string}) => {
      const file = source(segment.file_id);
      if (file.member_position !== owner) throw conflict('化名文书跨越基础包边界，请重新整包脱敏');
      return {...segment, file_id: file.source_file_id};
    });
    volumes.get(owner)!.parsed_index.prepared_documents.push({...doc, segments});
  }

  // 整理块位置以整包为坐标。按同一个文书单元的原顺序映射为附件内坐标，保留隐藏标记。
  const blocks = prep ? preparationBlocks(preparationUnits(index)) : [];
  for (const volume of volumes.values()) {
    const docs = volume.parsed_index.prepared_documents;
    if (selection.redaction_id) {
      if (!docs.length) throw conflict('组合包化名结果缺少成员文书');
      volume.markdown = docs.map((doc: {text:string}) => doc.text).join('\n\n');
    }
    if (!prep) continue;
    const localUnits = preparationUnits(volume.parsed_index);
    const sourceUnits = new Set(localUnits.map(unit => selection.redaction_id ? unit.id :
      selection.files.find(file => file.source_file_id === unit.id)?.file_id));
    const original = blocks.filter(block => sourceUnits.has(block.unit_id));
    const local = preparationBlocks(localUnits);
    if (original.length !== local.length) throw conflict('组合包整理坐标无法映射到成员');
    const ids = new Map(original.map((block, i) => [block.id, local[i]!.id]));
    const documents = prep.result.documents.flatMap(doc => {
      const mapped = doc.block_ids.flatMap(id => ids.get(id) ?? []);
      if (!mapped.length) return [];
      if (mapped.length !== doc.block_ids.length) throw conflict('组合包整理文书跨越成员边界');
      return [{...doc, block_ids: mapped}];
    });
    if (!documents.some(doc => doc.visibility !== 'hidden')) throw conflict('组合包整理后成员无可见文书');
    volume.material_scope = {
      preparation_id: prep.id,
      result: {format: 'material-preparation-v2', package_summary: '', documents, combinations: [], warnings: []},
    };
  }
  return volumes;
}
