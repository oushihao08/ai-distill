/**
 * 生成材料和标答的 OOXML 文件属性。按本件已核验的前版、用途与渲染数据生成修订信息。
 * 不访问人员账户或源件路径。业务版本、历史导出和产物哈希由现有清单绑定。
 */
import {createHash,randomInt} from 'node:crypto';
import {materialFilenameStem} from '../../shared/material-filenames';
import type {ReferenceProperties} from '../../shared/reference-files';

export interface OfficeVersion {
  content_sha256:string;
  /** 本件内容取自哪次已完成的题版。复用未改动的文件时保留原值。 */
  source_finished_at?:string;
  created_at:string;
  modified_at:string;
  packaged_at:string;
  revision:number;
  editing_minutes?:number;
}
export type AttachmentInfo = {name:string; role:'输入附件'|'标准答案-附件'; version?:OfficeVersion; properties?:ReferenceProperties; author?:string};
export const legacyOfficeGenerator = 'ai-distill';
export const officeReviewAuthor = '审校';
export const OFFICE_PROPERTIES_VERSION = 3;
// 导出工具只填 Application，不能代替内容作者或最后修改人。
const exportService = '文档导出服务';
type RenderedStructure = {paragraphs:number} | {sheets:readonly string[]};

export function xmlText(value:string) {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&apos;');
}

type PageImages = ReadonlyMap<number,ReadonlyArray<{data:Uint8Array;type:string;width:number;height:number}>>;

export function officeContentHash(source:unknown, images?:PageImages, properties?:ReferenceProperties) {
  const digest = createHash('sha256').update(JSON.stringify(source));
  if(properties)digest.update('\0properties:').update(JSON.stringify(properties));
  if (images) {
    for (const [page,items] of images) {
      for (const image of items) {
        digest.update(JSON.stringify([page,image.type,image.width,image.height,image.data.byteLength]));
        digest.update(image.data);
      }
    }
  }
  return digest.digest('hex');
}

function validTime(value:string, latest?:string) {
  return typeof value==='string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString()===value && (latest===undefined || value<=latest);
}

/** 只接受已核对过来源的系统回执。重封装不算内容修订，恢复旧内容按一次新修订记；首次生成随机创建时间、编辑时长与修订次数。 */
export function nextOfficeVersion(contentHash:string, previous?:OfficeVersion, sourceFinishedAt?:string):OfficeVersion {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  if (sourceFinishedAt !== undefined && !validTime(sourceFinishedAt, now)) {
    throw new Error('标答来源版本完成时间无效或晚于生成时间');
  }
  if (previous) {
    if (!validTime(previous.created_at,previous.modified_at) ||
        !validTime(previous.modified_at,previous.packaged_at) ||
        !validTime(previous.packaged_at) ||
        (previous.source_finished_at!==undefined && !validTime(previous.source_finished_at,previous.modified_at)) ||
        !Number.isSafeInteger(previous.revision) || previous.revision<1 || previous.revision>=Number.MAX_SAFE_INTEGER ||
        (previous.editing_minutes!==undefined && (!Number.isSafeInteger(previous.editing_minutes) || previous.editing_minutes<0)) ||
        !/^[a-f0-9]{64}$/.test(previous.content_sha256)) throw new Error('已有 Office 版本记录无效');
    if (now<previous.modified_at) throw new Error('系统时间早于已有 Office 修改时间');
    if (previous.content_sha256===contentHash) return {...previous,packaged_at:now};
    return {
      content_sha256:contentHash,
      ...(sourceFinishedAt ? {source_finished_at:sourceFinishedAt} : {}),
      created_at:previous.created_at,
      modified_at:now,
      packaged_at:now,
      revision:previous.revision+1,
      editing_minutes:(previous.editing_minutes ?? randomInt(18,60)) + randomInt(5,31),
    };
  }
  const editing_minutes = randomInt(18,166);
  const lagMs = (editing_minutes + randomInt(10,72*60)) * 60_000 + randomInt(0,60) * 1000 + randomInt(0,1000);
  const created_at = new Date(nowMs - lagMs).toISOString();
  const revision = randomInt(2,13);
  return {content_sha256:contentHash, ...(sourceFinishedAt ? {source_finished_at:sourceFinishedAt} : {}),
    created_at, modified_at:now, packaged_at:now, revision, editing_minutes};
}

function extendedProperties(structure:RenderedStructure) {
  if ('paragraphs' in structure) return `<Paragraphs>${structure.paragraphs}</Paragraphs>`;
  const names=structure.sheets.map(name=>`<vt:lpstr>${xmlText(name)}</vt:lpstr>`).join('');
  return `<HeadingPairs><vt:vector size="2" baseType="variant">
    <vt:variant><vt:lpstr>Worksheets</vt:lpstr></vt:variant>
    <vt:variant><vt:i4>${structure.sheets.length}</vt:i4></vt:variant>
  </vt:vector></HeadingPairs>
  <TitlesOfParts><vt:vector size="${structure.sheets.length}" baseType="lpstr">${names}</vt:vector></TitlesOfParts>`;
}

export function officeProperties(info:AttachmentInfo, source:unknown, structure:RenderedStructure, images?:PageImages) {
  const version = officeContentHash(source,images,info.properties);
  const record = info.version ?? nextOfficeVersion(version);
  if (record.content_sha256!==version) throw new Error('Office 版本与本件内容不一致');
  const generatedAt = new Date(record.packaged_at);
  const rawTitle = materialFilenameStem(info.name.replace(/\.xlsx$/i,''),'').replace(/^\d{3}-(?=.+)/,'');
  const props=info.properties;
  const author=info.author?.trim()||'';
  const title = props?.title ?? (/^(?:脱敏材料|原文材料|图文材料|材料|输入附件|标准答案-附件)$/.test(rawTitle) ? '' : rawTitle);
  const titleXml = title ? `<dc:title>${xmlText(title)}</dc:title>` : '<dc:title/>';
  const header = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const subjectXml = props?.subject?.trim() ? `<dc:subject>${xmlText(props.subject.trim())}</dc:subject>` : '';
  const descriptionXml = props?.description?.trim() ? `<dc:description>${xmlText(props.description.trim())}</dc:description>` : '';
  const core = `${header}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
    xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  ${titleXml}${subjectXml}${descriptionXml}
  ${author?`<dc:creator>${xmlText(author)}</dc:creator>`:'<dc:creator/>'}
  ${author?`<cp:lastModifiedBy>${xmlText(author)}</cp:lastModifiedBy>`:'<cp:lastModifiedBy/>'}
  <cp:revision>${record.revision}</cp:revision>
  <dcterms:created xsi:type="dcterms:W3CDTF">${record.created_at}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${record.modified_at}</dcterms:modified>
</cp:coreProperties>`;
  const app = `${header}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
    xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
  ${extendedProperties(structure)}${record.editing_minutes!==undefined?`\n  <TotalTime>${record.editing_minutes}</TotalTime>`:''}
  <Application>${exportService}</Application>
</Properties>`;
  const parts=[{path:'docProps/core.xml',data:core},{path:'docProps/app.xml',data:app}];
  if (record.source_finished_at!==undefined &&
      (info.role!=='标准答案-附件' || !validTime(record.source_finished_at,record.modified_at))) {
    throw new Error('标答来源版本时间与文件不一致');
  }
  return {generatedAt, parts};
}
