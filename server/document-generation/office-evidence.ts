/**
 * 只读已校验文件的 OOXML 固定属性。源件时间仅供内部溯源，不能替代系统创建时间。
 * 核对当前归档回执记录的创建/修改时间与修订号，并兼容读取历史旧生成件版本摘要，不采集人员身份。
 */
import {listZipEntries} from '../materials/raw-package-inspector';
import {legacyOfficeGenerator,OFFICE_PROPERTIES_VERSION,type OfficeVersion} from './office-properties';

function readCore(bytes:Buffer) {
  const core=listZipEntries(bytes,256*1024).get('docProps/core.xml')?.().toString('utf8');
  if (!core || core.includes('<!') || !core.includes('xmlns:dcterms="http://purl.org/dc/terms/"')) return;
  return core;
}

function timestamp(text?:string) {
  if (!text || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(text)) return null;
  const date=new Date(text);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

function coreTimes(xml:string) {
  const created_at=timestamp(xml.match(/<dcterms:created\b[^>]*>([^<]+)<\/dcterms:created>/)?.[1]);
  const modified_at=timestamp(xml.match(/<dcterms:modified\b[^>]*>([^<]+)<\/dcterms:modified>/)?.[1]);
  return {created_at,modified_at};
}

/** 可选原件属性缺失、加密、超限或格式不明时保持未知，不以复制时间填充。 */
export function sourceOfficeTimes(bytes:Buffer) {
  try {
    const xml=readCore(bytes);
    if (!xml) return null;
    const times=coreTimes(xml);
    return times.created_at || times.modified_at ? times : null;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return null;
  }
}

/** 读取办公软件实际保存的版本，源文件时间查询不受此处修订号要求影响。 */
export function savedOfficeVersion(bytes:Buffer) {
  const xml=readCore(bytes);
  if(!xml)return;
  const revision=Number(xml.match(/<cp:revision>(\d+)<\/cp:revision>/)?.[1]);
  const {created_at,modified_at}=coreTimes(xml);
  if(created_at && modified_at && modified_at>=created_at && Number.isSafeInteger(revision) && revision>0){
    const app=listZipEntries(bytes,256*1024).get('docProps/app.xml')?.().toString('utf8');
    const totalMatch=app && !app.includes('<!') ? app.match(/<TotalTime>(\d+)<\/TotalTime>/) : null;
    const editingMinutes=totalMatch ? Number(totalMatch[1]) : undefined;
    const hasEditingMinutes=editingMinutes!==undefined && Number.isSafeInteger(editingMinutes) && editingMinutes>=0;
    return {created_at,modified_at,revision,...(hasEditingMinutes?{editing_minutes:editingMinutes}:{})};
  }
}

/** 核对归档字节内 core.xml 的修订号与创建/修改时间同清单回执一致。 */
export function verifyOfficeCore(bytes:Buffer, expected:OfficeVersion, propertiesVersion=OFFICE_PROPERTIES_VERSION):boolean {
  const xml=readCore(bytes);
  if (!xml) return false;
  const revision=Number(xml.match(/<cp:revision>(\d+)<\/cp:revision>/)?.[1]);
  const {created_at,modified_at}=coreTimes(xml);
  if (created_at!==expected.created_at || modified_at!==expected.modified_at || revision!==expected.revision) return false;
  if (expected.editing_minutes!==undefined) {
    const app=listZipEntries(bytes,256*1024).get('docProps/app.xml')?.().toString('utf8');
    if (!app || app.includes('<!') || !app.includes(`<TotalTime>${expected.editing_minutes}</TotalTime>`)) return false;
  }
  // 历史回执中的来源时间须与旧版文件吻合。v3 起仅在私有回执保存。
  if (propertiesVersion<3 && expected.source_finished_at!==undefined) {
    const custom=listZipEntries(bytes,256*1024).get('docProps/custom.xml')?.().toString('utf8');
    const property=`<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="来源版本完成时间"><vt:filetime>${expected.source_finished_at}</vt:filetime></property>`;
    if (!custom?.includes(property)) return false;
  }
  const legacySha=xml.match(/<dc:description>系统生成，内容版本 SHA-256：([a-f0-9]{64})<\/dc:description>/)?.[1];
  return !legacySha || legacySha===expected.content_sha256;
}

/** 兼容历史带摘要标记的旧系统生成件；新生成件由清单 office_versions 承载 content_sha256，绝不把源件当作版本基线。 */
export function priorSystemVersion(bytes:Buffer):OfficeVersion|undefined {
  const xml=readCore(bytes);
  if (!xml?.includes(`<dc:creator>${legacyOfficeGenerator}</dc:creator>`)) return;
  const content_sha256=xml.match(/<dc:description>系统生成，内容版本 SHA-256：([a-f0-9]{64})<\/dc:description>/)?.[1];
  const revision=Number(xml.match(/<cp:revision>(\d+)<\/cp:revision>/)?.[1]);
  const {created_at,modified_at}=coreTimes(xml);
  if (!created_at || !modified_at || !content_sha256 || !Number.isSafeInteger(revision) || revision<1) return;
  return {created_at,modified_at,content_sha256,revision,packaged_at:modified_at};
}
