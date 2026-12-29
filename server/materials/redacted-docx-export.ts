/**
 * 职责：校验题目冻结的材料输入、归档当前原件副本并生成可选 DOCX，安全下载现行产物。
 * 主要入口：`exportCurrentMaterialDocx()` 按冻结模式归档；`readCurrentMaterialDocx()` 校验指纹后读取；`isLibraryDocxPath()` 供下载与重置共用路径契约。
 * 使用场景：由工作流 API 调用；不派发 worker 任务或写入步骤、尝试、发布与返修状态。
 */
import {nextOfficeVersion,officeContentHash,type OfficeVersion} from '../document-generation/office-properties';
import {priorSystemVersion,sourceOfficeTimes,verifyOfficeCore} from '../document-generation/office-evidence';
import {materialDocxLayout,type MaterialDocxLayout} from '../lifecycle/material-docx';
import {resolveProjectPath,storageDirectory} from '../paths';
import {assertAuthoringMaterialBinding,assertOriginalManifest} from '../publishing/feishu-verification';

import {preparationUnits,validateSelectedMaterialIndex,visiblePreparedDocuments,isHiddenPreparationBlock} from '../../shared/material-preparation-result';
import {canonicalJson} from '../../shared/workflow-config';
import {materialFilenameStem} from '../../shared/material-filenames';
import {createHash,randomUUID} from 'node:crypto';
import {chmod,lstat,mkdir,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import type {Pool,PoolClient} from 'pg';
import {HTTPException} from 'hono/http-exception';
import {redactionInputDigest} from './redaction-jobs';
import {REDACTED_DOCX_RENDERER_VERSION,buildDocx,docxContentSource,preparedTextDocument,type RedactedDocumentStructure} from '../document-generation/docx';
import {documentBlocksToText} from './pdf';
import {readQuestionMaterials,readQuestionMaterialsWithIndex,type QuestionMaterials,type QuestionMaterialsWithIndex} from '../question-materials';
import {readLibraryBlob} from '../material-library/storage';
import {imageDimensions} from '../material-library/image-candidates';
import {cleanScanNoisePages,isStandaloneNumberLine,purifyMaterialText} from '../../shared/scan-noise';

/** 材料导出专属投影，统一复用 shared/scan-noise.ts 清理规则（含 [code]/[json]/[xml] 与独占围栏行），不修改冻结来源；标准成果等非材料DOCX不应用这条过滤规则。 */
export function filterMaterialDocxSource(source:string|RedactedDocumentStructure,preservePageText=false):string|RedactedDocumentStructure{
 if(typeof source==='string'){
  const purified=purifyMaterialText(source,{englishOnlyParagraphs:!preservePageText,stripAllFenceLines:true});
  return preservePageText?purified:purified.split(/(\r\n|\r|\n)/).map(line=>isStandaloneNumberLine(line)?'':line).join('');
 }
 const cleaned=cleanScanNoisePages(
  source.pages.map(page=>({file_id:'docx',page:page.page,blocks:page.blocks})),
  {englishOnlyParagraphs:!preservePageText,stripAllFenceLines:true},
 ).pages;
 return{...source,pages:source.pages.map((page,idx)=>{
  // 有来源页的证据中，独立金额、编号及外文单元格均可能是正文，preservePageText=true 时保留之，仅清除确定扫描与OCR噪声。
  const blocks=cleaned[idx]!.blocks.filter(block=>preservePageText||block.kind==='table'||block.kind==='list'||!isStandaloneNumberLine(block.text));
  return{...page,blocks};
 })};
}

const digest=(bytes:string|Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const beneath=(root:string,path:string)=>{const rel=relative(root,path);return rel!==''&&!rel.startsWith(`..${sep}`)&&rel!=='..'&&!isAbsolute(rel);};
type Source={material_id:string;source_sha256:string;artifact_id:string;artifact_sha256:string;redaction_mode?:'model'|'declared_redacted'};
type Original={id:string;original_name:string;storage_path:string;sha256:string;size_bytes:number|string};
type FileChange={path:string;previous:Buffer|null};
type IndexedDocument={document:RedactedDocumentStructure;structure_sha256:string};
type ExportContext={snapshot_at?:string;redaction_at?:string;question_materials?:QuestionMaterialsWithIndex;sourceOrder?:string[];selected_materials?:boolean;preparation_applied?:boolean;workflow_id:string;project_id:string;project_name:string;parent_name:string|null;phase_name:string|null;title:string;source_key:string|null;attempt_id:string|null;redacted_sha256:string;markdown:string;materialMarkdown:Map<string,string>;materialDocuments:Map<string,IndexedDocument>;originals:Original[];material_origin?:import('@shared/material-library').QuestionMaterialOrigin;material_snapshot_digest?:string;material_mode?:'redacted'|'original';prepared_documents?:{id:string;title:string;text:string;duplicate_of?:string|null;document?:RedactedDocumentStructure}[]};
type ManifestMaterial={material_id:string;source_sha256:string;document_sha256:string;docx_artifact_id:string;docx_sha256:string};
type DocxManifestV1={format:'redacted-docx-manifest-v1';attempt_id:string|null;redacted_sha256:string;renderer_version:string;materials:ManifestMaterial[]};
type DocxManifestV2={format:'redacted-docx-manifest-v2';attempt_id:null;material_origin:import('@shared/material-library').QuestionMaterialOrigin;snapshot_digest:string;redacted_sha256:string;renderer_version:string;materials:ManifestMaterial[]};
type DocxManifestV3={format:'material-docx-manifest-v3';attempt_id:null;material_origin:import('@shared/material-library').QuestionMaterialOrigin;snapshot_digest:string;material_mode:'redacted'|'original';source_sha256:string;renderer_version:string;materials:ManifestMaterial[]};
type MaterialEdition={
 key:string; layout:MaterialDocxLayout; filename:string; sha256:string; renderer:string; office:OfficeVersion;
};
type DocxManifest=(DocxManifestV1|DocxManifestV2|DocxManifestV3)&{
 office_files?:MaterialEdition[];
 source_times?:{material_id:string;sha256:string;created_at:string|null;modified_at:string|null}[];
 snapshot_at?:string; redaction_at?:string;
};
type ArchiveLocation={questionDir:string;originalDir:string;docxPath:string;storagePath:string;archivePath:string};

function safeLabel(value:string,fallback:string){
 const normalized=value.normalize('NFKC').replace(/[\\/\u0000-\u001f<>:"|?*]/g,'_').replace(/\s+/g,' ').replace(/^\.+|\.+$/g,'').trim();
 let label='';for(const character of normalized){if(Buffer.byteLength(label+character)>190)break;label+=character;}label||=fallback;
 return label;
}
/** 同期内仅当 >= 2 道无 source_key 题（含已软删历史题，防止软删前序题导致后续题目录漂移）碰撞出完全相同的 safeLabel 时，对后建题追加 8 位短 ID 消歧；单题或首题保持原目录名不变。 */
export async function resolveWorkflowExportQuestionLabel(
 db:{query(sql:string,values?:any[]):Promise<{rows?:any[]}>},
 workflow:{id:string;project_id:string;phase_name?:string|null;source_key?:string|null;title:string},
):Promise<string>{
 const raw=workflow.phase_name?(workflow.source_key||workflow.title):workflow.title;
 if(typeof workflow.source_key==='string'&&workflow.source_key.trim().length>0)return raw;
 const targetLabel=safeLabel(raw,'题目');
 let rows:Array<{id?:unknown;title?:unknown;source_key?:unknown}>=[];
 try{
  const res=await db.query('SELECT id, title, source_key FROM ai_distill.workflows WHERE project_id = $1 ORDER BY created_at ASC, id ASC',[workflow.project_id]);
  rows=Array.isArray(res?.rows)?res.rows:[];
 }catch{
  return raw;
 }
 const matching=rows.filter(r=>{
  if(!r||typeof r.id!=='string'||typeof r.title!=='string')return false;
  const otherKey=typeof r.source_key==='string'&&r.source_key.trim()?r.source_key:'';
  const otherRaw=workflow.phase_name?(otherKey||r.title):r.title;
  return safeLabel(otherRaw,'题目')===targetLabel;
 });
 if(matching.length<2||String(matching[0]!.id)===workflow.id)return raw;
 const suffix=` [${workflow.id.slice(0,8)}]`;
 let trimmedBase=targetLabel;
 while(Buffer.byteLength(trimmedBase+suffix)>190&&trimmedBase.length>1){
  trimmedBase=trimmedBase.slice(0,-1).trimEnd();
 }
 return `${trimmedBase}${suffix}`;
}
/** 无整理分册时：原文模式去掉源扩展名；脱敏模式严禁回退未脱敏original_name，仅取脱敏标题或通用标签。 */
function fallbackSectionTitle(material:Original,document:RedactedDocumentStructure,materialMode:'redacted'|'original'){
 if(materialMode==='original')return basename(material.original_name).replace(/\.(?:pdf|docx?|ofd|txt|md)$/i,'').trim()||'原文材料';
 for(const page of document.pages)for(const block of page.blocks){
  if(block.kind!=='heading')continue;
  const heading=block.text.replace(/\s+/g,' ').trim();
  if(heading&&heading.length<=80&&!/^【?(?:附件\s*\d+|原附件第\s*\d+\s*页)】?$/.test(heading))return heading;
 }
 return '脱敏材料';
}
/** 分册导出与工作簿完整性核对共用文件名，避免把分册数量误当成原PDF数量。 */
export function preparedDocxFilename(doc:{title:string},index:number){return `${String(index+1).padStart(3,'0')}-${materialFilenameStem(doc.title)}.docx`;}
/** 下载与工作流重置共用附件库契约，同时接受旧项目／题目与新项目／期数／题目路径。 */
export function isLibraryDocxPath(path:string){const segments=path.split('/'),legacy=segments.length===5&&segments[3]==='成果',phased=segments.length===6&&segments[4]==='成果';return segments[0]==='附件库'&&(legacy||phased)&&segments.slice(1,-2).every(Boolean)&&Boolean(segments.at(-1)?.endsWith('.docx'))&&!segments.some(segment=>!segment||segment==='.'||segment==='..'||/[\\\u0000-\u001f]/.test(segment));}
async function ensureDirectory(path:string,restrictAccess=true,allowParentAliases=false){
 await mkdir(path,{recursive:true,mode:0o700});
 let actual:string;try{actual=await realpath(path);}catch{throw new HTTPException(409,{message:'附件库目录不可读取'});}
 let info;try{info=await lstat(path);}catch{throw new HTTPException(409,{message:'附件库目录不可读取'});}
 if((actual!==path&&!allowParentAliases)||info.isSymbolicLink()||!info.isDirectory())throw new HTTPException(409,{message:'附件库目录不能包含符号链接'});
 if(restrictAccess)await chmod(path,0o700);
 return actual;
}
async function archiveLocation(exportRootInput:string,projectName:string,phaseName:string,title:string,materialMode:'redacted'|'original'='redacted'):Promise<ArchiveLocation>{
 const exportRoot=await ensureDirectory(resolve(exportRootInput),false,true);
 const libraryRoot=join(exportRoot,'附件库');await ensureDirectory(libraryRoot);
 const projectDir=join(libraryRoot,safeLabel(projectName,'项目'));await ensureDirectory(projectDir);
 const periodDir=phaseName?join(projectDir,safeLabel(phaseName,'期数')):projectDir;if(phaseName)await ensureDirectory(periodDir);
 const questionDir=join(periodDir,safeLabel(title,'题目'));await ensureDirectory(questionDir);
 const originalDir=join(questionDir,'原件'),resultDir=join(questionDir,'成果');await ensureDirectory(originalDir);await ensureDirectory(resultDir);
 const docxPath=join(resultDir,`${materialMode==='original'?'原文':'脱敏'}材料.docx`);
 if(!beneath(exportRoot,docxPath)||!beneath(questionDir,docxPath))throw new HTTPException(409,{message:'附件库导出路径无效'});
 return{questionDir,originalDir,docxPath,storagePath:relative(exportRoot,docxPath).split(sep).join('/'),archivePath:relative(exportRoot,questionDir).split(sep).join('/')};
}
/** 达标题目的项目交付与材料 DOCX 共用同一成果目录。有期数时题目名与 DOCX 归档一致。 */
export async function questionResultDirectory(exportRoot:string,projectName:string,phaseName:string,questionName:string){
 return dirname((await archiveLocation(exportRoot,projectName,phaseName,questionName)).docxPath);
}

async function safeOriginalBytes(storageRootInput:string,material:Original){
 if(!material.storage_path||isAbsolute(material.storage_path)||material.storage_path.split(/[\\/]/).some(segment=>!segment||segment==='.'||segment==='..'))throw new HTTPException(409,{message:'当前附件原件路径无效'});
 let storageRoot:string;try{storageRoot=await realpath(storageRootInput);}catch{throw new HTTPException(409,{message:'附件原件存储目录不可读取'});}
 const path=resolve(storageRoot,material.storage_path);if(!beneath(storageRoot,path))throw new HTTPException(409,{message:'当前附件原件路径越界'});
 let actual:string,info;try{actual=await realpath(path);info=await lstat(path);}catch{throw new HTTPException(409,{message:'当前附件原件文件缺失'});}
 if(actual!==path||info.isSymbolicLink()||!info.isFile())throw new HTTPException(409,{message:'当前附件原件路径不能包含符号链接'});
 const bytes=await readFile(path);
 if(bytes.byteLength!==Number(material.size_bytes)||digest(bytes)!==material.sha256)throw new HTTPException(409,{message:'当前附件原件指纹校验失败'});
 return bytes;
}

/** 飞书旧快照未登记原件artifact时，按冻结ID/SHA并实读原件验证；新快照缺关联仍拒绝。 */
export async function verifyLibraryOriginalManifest(db:Pool|PoolClient,workflowId:string,originals:Original[],storageRoot:string){
 const rows=(await db.query(`SELECT f->>'material_id' AS id,f->>'source_sha256' AS sha256,
  (f ? 'source_artifact_id') AS artifact_declared,f->>'source_artifact_id' AS source_artifact_id,f->>'original_copy' AS original_copy,COALESCE(s.material_mode,'redacted') AS frozen_mode,b.sha256 AS library_sha256,b.size_bytes AS library_size_bytes,
  a.id AS artifact_id,a.sha256 AS artifact_sha256,a.kind AS artifact_kind,a.size_bytes
  FROM ai_distill.question_library_sources s CROSS JOIN LATERAL jsonb_array_elements(s.snapshot_manifest->'files') f
  LEFT JOIN ai_distill.artifacts a ON a.id=(f->>'source_artifact_id')::uuid AND a.workflow_id=s.workflow_id
  LEFT JOIN ai_distill.library_files lf ON lf.id=(f->>'library_file_id')::uuid AND lf.revision_id=COALESCE(s.revision_id,(f->>'revision_id')::uuid)
  LEFT JOIN ai_distill.library_blobs b ON b.id=lf.blob_id
  WHERE s.workflow_id=$1`,[workflowId])).rows;
 // 先比较完整冻结清单，不能让JOIN丢行后把缺关联误报成附件数量变化。
 assertOriginalManifest(rows.map(row=>({id:row.id,sha256:row.sha256})),originals);
 const verified=new Map<string,Buffer>();
 for(const row of rows){
  const material=originals.find(item=>item.id===row.id)!;
  if(row.source_artifact_id!==null&&row.source_artifact_id!==undefined){
   if(!row.source_artifact_id||row.artifact_id!==row.source_artifact_id||row.artifact_kind!=='source_document'||row.artifact_sha256!==material.sha256||row.size_bytes===null||!Number.isSafeInteger(Number(row.size_bytes))||Number(row.size_bytes)!==Number(material.size_bytes))throw new HTTPException(409,{message:'冻结原件产物关联或大小不匹配'});
  }else if(row.original_copy==='omitted'&&row.frozen_mode==='redacted'){
   if(row.library_sha256!==material.sha256||!Number.isSafeInteger(Number(row.library_size_bytes))||Number(row.library_size_bytes)!==Number(material.size_bytes))throw new HTTPException(409,{message:'未复制原件的冻结来源清单不匹配'});
  }else{
   // 旧快照既可能省略字段，也可能显式存null；无产物ID时必须实读原件验证。
   verified.set(material.id,await safeOriginalBytes(storageRoot,material));
  }
 }
 return verified;
}

/** 仅供原文模式归档：按题目工作流ID读取原件，并要求与冻结来源清单逐项同序匹配。 */
export async function readOriginalFilesForDelivery(db:Pool|PoolClient,workflowId:string,storageRoot:string,expected:{material_id:string;original_name:string;sha256:string}[]){
 if(!Array.isArray(expected)||!expected.length)throw new HTTPException(409,{message:'冻结原件清单缺失'});
 const rows=(await db.query('SELECT id,original_name,storage_path,sha256,size_bytes FROM ai_distill.materials WHERE workflow_id=$1 AND deleted_at IS NULL',[workflowId])).rows as Original[];
 const byId=new Map(rows.map(material=>[material.id,material]));
 if(rows.length!==expected.length||byId.size!==rows.length||expected.some(file=>{const material=byId.get(file.material_id);return !material||material.original_name!==file.original_name;}))throw new HTTPException(409,{message:'题目原件与冻结来源清单不一致'});
 return Promise.all(expected.map(async(file)=>{const material=byId.get(file.material_id)!;return{name:basename(material.original_name),sha256:material.sha256,bytes:await safeOriginalBytes(storageRoot,material),material_id:file.material_id};}));
}

async function installFile(path:string,bytes:Uint8Array,expectedSha256:string,changes:FileChange[]){
 let previous:Buffer|null=null;
 try{
  const info=await lstat(path);if(info.isSymbolicLink()||!info.isFile())throw new HTTPException(409,{message:'附件库目标不是普通文件'});
  previous=await readFile(path);if(digest(previous)===expectedSha256)return;
 }catch(error){if(!(error&&typeof error==='object'&&'code'in error&&error.code==='ENOENT'))throw error;}
 const temporary=join(dirname(path),`.${basename(path)}.${randomUUID()}.tmp`);
 try{await writeFile(temporary,bytes,{mode:0o600,flag:'wx'});await rename(temporary,path);changes.push({path,previous});}
 finally{await rm(temporary,{force:true}).catch(()=>{});}
}
async function restoreFiles(changes:FileChange[]){
 for(const change of [...changes].reverse()){
  if(change.previous===null){await rm(change.path,{force:true});continue;}
  const temporary=join(dirname(change.path),`.${basename(change.path)}.${randomUUID()}.restore`);
  try{await writeFile(temporary,change.previous,{mode:0o600,flag:'wx'});await rename(temporary,change.path);}finally{await rm(temporary,{force:true}).catch(()=>{});}
 }
}

async function readCurrentSources(db:Pool|PoolClient,workflowId:string):Promise<Source[]>{
 const result=await db.query("SELECT DISTINCT ON(m.id) m.id AS material_id,m.sha256 AS source_sha256,m.redaction_mode,ar.id AS artifact_id,ar.sha256 AS artifact_sha256 FROM ai_distill.materials m JOIN ai_distill.artifacts ar ON ar.workflow_id=m.workflow_id AND ar.material_id=m.id AND ar.kind='private_extracted_pages' JOIN ai_distill.step_attempts a ON a.id=ar.attempt_id AND a.status='succeeded' WHERE m.workflow_id=$1 AND m.deleted_at IS NULL ORDER BY m.id,a.finished_at DESC NULLS LAST,ar.created_at DESC,ar.id DESC",[workflowId]);
 const total=Number((await db.query('SELECT count(*)::int AS count FROM ai_distill.materials WHERE workflow_id=$1 AND deleted_at IS NULL',[workflowId])).rows[0]?.count??0);
 if(!total||result.rows.length!==total)throw new HTTPException(409,{message:'当前附件尚无完整入库文本'});
 return result.rows as Source[];
}

/** 复用题目冻结索引校验（library_v1直接复用本地快照缓存已校验的parsed_index，不重复跨网下载大JSON），供DOCX导出和归档结构传递。 */
export async function readCurrentRedactionForDocx(db:Pool|PoolClient,workflowId:string,storageRoot?:string){
 const sourceKind=(await db.query(`SELECT p.material_backend,EXISTS(SELECT 1 FROM ai_distill.question_library_sources s WHERE s.workflow_id=w.id) AS has_library_snapshot FROM ai_distill.workflows w JOIN ai_distill.projects p ON p.id=w.project_id WHERE w.id=$1`,[workflowId])).rows[0];
 if(sourceKind?.material_backend==='library_v1'||sourceKind?.has_library_snapshot){
  const source=await readQuestionMaterialsWithIndex(db,workflowId,storageRoot??storageDirectory());
  if(source.origin.kind!=='library_v1')throw new HTTPException(409,{message:'材料库来源信息无效'});
  const snapshotManifest=source.snapshot_manifest??(await db.query('SELECT snapshot_manifest FROM ai_distill.question_library_sources WHERE workflow_id=$1',[workflowId])).rows[0]?.snapshot_manifest;
  if(snapshotManifest?.version===3){
   let index=source.parsed_index;
   if(!index){
    const indexArtifact=(await db.query('SELECT content,sha256 FROM ai_distill.artifacts WHERE workflow_id=$1 AND id=$2 AND attempt_id IS NULL',[workflowId,snapshotManifest.material_index.artifact_id])).rows[0];
    if(typeof indexArtifact?.content!=='string')throw new HTTPException(409,{message:'选用材料索引缺失'});
    index=JSON.parse(indexArtifact.content);
   }
   const prepared_documents=projectPreparedDocuments(validateSelectedMaterialIndex(index,source.attachments[0]!.content));
   return{question_materials:source,attempt_id:null,redacted_sha256:source.attachments[0]!.sha256,markdown:source.attachments[0]!.content,materialMarkdown:new Map<string,string>(),materialDocuments:new Map<string,IndexedDocument>(),material_origin:source.origin,material_snapshot_digest:source.origin.snapshot_digest,material_mode:source.origin.material_mode,prepared_documents,selected_materials:true};
  }
  if(source.origin.material_mode==='original'){
   let index=source.parsed_index;
   if(!index){
    const indexArtifact=(await db.query("SELECT id,content,sha256 FROM ai_distill.artifacts WHERE workflow_id=$1 AND id=$2 AND kind='source_index' AND attempt_id IS NULL",[workflowId,snapshotManifest?.material_index?.artifact_id])).rows[0];
    try{if(typeof indexArtifact?.content!=='string')throw new Error('invalid index');index=JSON.parse(indexArtifact.content);}catch{throw new HTTPException(409,{message:'材料库原文结构索引缺失或损坏'});}
   }
   if(index.format!=='source-index-v1'||!Array.isArray(index.materials)||!Array.isArray(snapshotManifest?.files)||index.materials.length!==snapshotManifest.files.length)throw new HTTPException(409,{message:'材料库原文索引与冻结来源不匹配'});
   const materialMarkdown=new Map<string,string>(),materialDocuments=new Map<string,IndexedDocument>();
   for(const [position,item] of index.materials.entries()){
    const file=snapshotManifest.files[position];
    if(typeof item?.material_id!=='string'||item.material_id!==file?.material_id||typeof item.markdown!=='string'||!item.document||item.document.version!==1||!Array.isArray(item.document.pages)||materialMarkdown.has(item.material_id))throw new HTTPException(409,{message:'材料库原文附件或MinerU结构无效'});
    const pages=item.document.pages.map((page:any)=>{if(!Number.isSafeInteger(page.page)||!Array.isArray(page.structure))throw new HTTPException(409,{message:'材料库原文页面结构无效'});return{page:page.page,blocks:page.structure,...(Array.isArray(page.issues)&&page.issues.length?{issues:page.issues}:{})};});
    const document:RedactedDocumentStructure={format:'redacted-structure-v1',pages};
    const projected=document.pages.map(page=>documentBlocksToText(page.blocks)).filter(Boolean).join('\n\n');
    if(projected!==item.markdown)throw new HTTPException(409,{message:'材料库原文结构与正文投影不一致'});
    materialMarkdown.set(item.material_id,item.markdown);materialDocuments.set(item.material_id,{document,structure_sha256:digest(JSON.stringify(document))});
   }
   const sources=snapshotManifest.files.map((file:any)=>String(file.material_id));
   if(sources.some((id:string)=>!materialDocuments.has(id)))throw new HTTPException(409,{message:'材料库原文索引缺少附件结构'});
   const projection=preparationDocxProjection(snapshotManifest,index,source);
   const combinedSha=source.attachments.length<=1?(source.attachments[0]?.sha256??''):digest(source.attachments.map(a=>a.sha256).join('|'));
   const combinedMd=(snapshotManifest.version===4&&projection.applied?source.model_attachments??[]:source.attachments).map(a=>a.content).join('\n\n===\n\n');
   return{question_materials:source,attempt_id:null,redacted_sha256:combinedSha,markdown:combinedMd,materialMarkdown,materialDocuments,material_origin:source.origin,material_snapshot_digest:source.origin.snapshot_digest,material_mode:'original' as const,preparation_applied:projection.applied,...projection};
  }
  let index=source.parsed_index;
  if(!index){
   const indexArtifact=(await db.query('SELECT id,content,sha256 FROM ai_distill.artifacts WHERE workflow_id=$1 AND id=$2 AND kind=\'redacted_index\' AND attempt_id IS NULL',[workflowId,(snapshotManifest?.material_index??snapshotManifest?.redacted_index)?.artifact_id])).rows[0];
   try{if(typeof indexArtifact?.content!=='string')throw new Error('invalid index');index=JSON.parse(indexArtifact.content);}catch{throw new HTTPException(409,{message:'材料库脱敏索引缺失或损坏'});}
  }
  if(index.format!=='redacted-index-v2'||!Array.isArray(index.materials)||!Array.isArray(snapshotManifest?.files))throw new HTTPException(409,{message:'材料库脱敏索引与冻结来源不匹配'});
  const materialMarkdown=new Map<string,string>(),materialDocuments=new Map<string,IndexedDocument>();
  for(const item of index.materials){
   if(typeof item?.material_id!=='string'||typeof item.markdown!=='string'||materialMarkdown.has(item.material_id))throw new HTTPException(409,{message:'材料库脱敏附件正文缺失或重复'});
   materialMarkdown.set(item.material_id,item.markdown);
   if(item.document?.format==='redacted-structure-v1'){
    const document=item.document as RedactedDocumentStructure;
    if(!Array.isArray(document.pages)||!document.pages.length||document.pages.some(page=>!Number.isSafeInteger(page.page)||!Array.isArray(page.blocks)))throw new HTTPException(409,{message:'材料库脱敏结构无效'});
    const projected=document.pages.map(page=>documentBlocksToText(page.blocks)).join('\n\n'),structure_sha256=digest(JSON.stringify(document));
    if(projected!==item.markdown)throw new HTTPException(409,{message:'材料库脱敏结构与正文不一致'});
    materialDocuments.set(item.material_id,{document,structure_sha256});
   }
  }
  const sources=snapshotManifest.files.map((file:any)=>({material_id:String(file.material_id),source_sha256:String(file.source_sha256)}));
  if(sources.length!==index.materials.length||sources.some((item:any)=>!materialMarkdown.has(item.material_id)||!materialDocuments.has(item.material_id)))throw new HTTPException(409,{message:'材料库脱敏索引缺少附件或文档结构'});
  const projection=preparationDocxProjection(snapshotManifest,index,source);
  const prepared_documents=projection.applied?projection.prepared_documents:projectPreparedDocuments(index.prepared_documents);
  const combinedSha=source.attachments.length<=1?source.attachments[0]!.sha256:digest(source.attachments.map(a=>a.sha256).join('|'));
  const combinedMd=(snapshotManifest.version===4&&projection.applied?source.model_attachments??[]:source.attachments).map(a=>a.content).join('\n\n===\n\n');
  return{question_materials:source,attempt_id:null,redacted_sha256:combinedSha,markdown:combinedMd,materialMarkdown,materialDocuments,material_origin:source.origin,material_snapshot_digest:source.origin.snapshot_digest,material_mode:'redacted' as const,preparation_applied:projection.applied,prepared_documents};
 }
 const step=(await db.query('SELECT status FROM ai_distill.steps WHERE workflow_id=$1 AND ordinal=9',[workflowId])).rows[0];
 const row=(await db.query("SELECT a.id,a.status,a.input,a.result,ar.id AS artifact_id,ar.content,ar.sha256,a.finished_at AS redaction_at FROM ai_distill.step_attempts a JOIN ai_distill.artifacts ar ON ar.workflow_id=a.workflow_id AND ar.attempt_id=a.id AND ar.kind='redacted_markdown' WHERE a.workflow_id=$1 AND a.ordinal=9 ORDER BY a.attempt DESC LIMIT 1",[workflowId])).rows[0];
 if(step?.status!=='succeeded'||row?.status!=='succeeded'||typeof row.content!=='string')throw new HTTPException(409,{message:'当前脱敏结果未完成'});
 const input=row.input&&typeof row.input==='object'?row.input as {digest?:unknown;materials?:unknown}:{};
 const sources=await readCurrentSources(db,workflowId);
 // 摘要包含附件顺序；按脱敏时冻结的顺序核对当前指纹，避免数据库 ID 排序造成误报。
 const inputMaterials=Array.isArray(input.materials)?input.materials as Source[]:[];
 const sourceOrder=new Map(inputMaterials.map((material,index)=>[material?.material_id,index]));
 sources.sort((a,b)=>(sourceOrder.get(a.material_id)??Number.MAX_SAFE_INTEGER)-(sourceOrder.get(b.material_id)??Number.MAX_SAFE_INTEGER));
 if(!Array.isArray(input.materials)||sources.length!==input.materials.length||sources.some(source=>!inputMaterials.some(item=>item.material_id===source.material_id)))throw new HTTPException(409,{message:'当前脱敏结果与附件ID不一致'});
 if(typeof input.digest!=='string'||input.digest!==redactionInputDigest(sources))throw new HTTPException(409,{message:'当前脱敏结果与附件版本不一致'});
 const indexRow=(await db.query("SELECT content,sha256 FROM ai_distill.artifacts WHERE workflow_id=$1 AND attempt_id=$2 AND kind='redacted_index'",[workflowId,row.id])).rows[0];
 let index:any;try{if(typeof indexRow?.content!=='string')throw new Error('invalid index');index=JSON.parse(indexRow.content);}catch{throw new HTTPException(409,{message:'脱敏附件索引缺失或损坏，请重新脱敏'});}
 if(!Array.isArray(index.materials)||index.materials.length!==sources.length)throw new HTTPException(409,{message:'脱敏附件索引与当前附件不一致'});
 if(typeof index.redacted_sha256==='string'&&index.redacted_sha256!==row.sha256)throw new HTTPException(409,{message:'脱敏附件索引与当前附件不一致'});
 const materialMarkdown=new Map<string,string>(),materialDocuments=new Map<string,IndexedDocument>();
 for(const material of index.materials){
  if(typeof material?.material_id!=='string'||typeof material.markdown!=='string'||materialMarkdown.has(material.material_id))throw new HTTPException(409,{message:'脱敏附件正文缺失或重复'});
  materialMarkdown.set(material.material_id,material.markdown);
  if(material.document?.format==='redacted-structure-v1'){
   const document=material.document as RedactedDocumentStructure;
   if(!Array.isArray(document.pages)||!document.pages.length||document.pages.some(page=>!Number.isSafeInteger(page.page)||!Array.isArray(page.blocks)))throw new HTTPException(409,{message:'脱敏结构与正文投影不一致，请重新脱敏'});
   const projected=document.pages.map(page=>documentBlocksToText(page.blocks)).join('\n\n'),structure_sha256=digest(JSON.stringify(document));
   if(projected!==material.markdown)throw new HTTPException(409,{message:'脱敏结构与正文投影不一致，请重新脱敏'});
   if(typeof material.structure_sha256==='string'&&material.structure_sha256!==structure_sha256)throw new HTTPException(409,{message:'脱敏结构与正文投影不一致，请重新脱敏'});
   materialDocuments.set(material.material_id,{document,structure_sha256});
  }
 }
 if(sources.some(source=>!materialMarkdown.has(source.material_id)))throw new HTTPException(409,{message:'脱敏附件索引与当前附件不一致'});
 if(index.format==='redacted-index-v2'&&sources.some(source=>!materialDocuments.has(source.material_id)))throw new HTTPException(409,{message:'结构化脱敏索引缺少文档结构'});
 return{sourceOrder:sources.map(item=>item.material_id),redaction_at:row.redaction_at,attempt_id:String(row.id),redacted_sha256:String(row.sha256),markdown:String(row.content),materialMarkdown,materialDocuments};
}

/** 冻结分册可能包含清理后的纯空白页；仅省略其导出，不改快照，非空分册仍严格验证。 */
export function projectPreparedDocuments(value:unknown):ExportContext['prepared_documents']{
 if(value===undefined)return undefined;
 if(!Array.isArray(value))throw new HTTPException(409,{message:'冻结分册清单无效'});
 const ids=new Set<string>();
 return value.map((doc:any)=>{
  if(typeof doc?.id!=='string'||!doc.id.trim()||ids.has(doc.id)||typeof doc.title!=='string'||!doc.title.trim()||typeof doc.text!=='string')throw new HTTPException(409,{message:'冻结分册正文无效'});
  ids.add(doc.id);
  if(doc.document&&(doc.document.format!=='redacted-structure-v1'||!Array.isArray(doc.document.pages)||doc.document.pages.some((p:any)=>!Number.isSafeInteger(p.page)||!Array.isArray(p.blocks))||doc.document.pages.map((p:any)=>documentBlocksToText(p.blocks)).join('\n\n')!==doc.text))throw new HTTPException(409,{message:'冻结分册结构无效'});
  return{id:doc.id,title:doc.title,text:doc.text,...(typeof doc.duplicate_of==='string'?{duplicate_of:doc.duplicate_of}:{}),...(doc.document?{document:doc.document}:{})};
 }).filter(doc=>doc.text.trim().length>0);
}

/** 整理快照存在时，DOCX严格按其文书边界和可见状态导出，空列表也不回退全文。 */
export function preparationDocxProjection(manifest:any,index:any,source?:QuestionMaterials){
 if(manifest?.version===4 && (index.format==='redacted-index-v2'||manifest.member_markdowns.some((entry:any)=>entry.material_scope))){
  // v4 的整理按成员冻结。历史原文卷内文书 ID 可能重复，合并前加卷号。
  const docs=source?.model_attachments?.flatMap((attachment,i)=>{
   if(!attachment.prepared_documents?.length)throw new HTTPException(409,{message:'组合材料缺少可见文书'});
   return index.format==='source-index-v1'
    ?attachment.prepared_documents.map(doc=>({...doc,id:`m${i+1}_${doc.id}`}))
    :attachment.prepared_documents;
  });
  if(!docs?.length)throw new HTTPException(409,{message:'组合材料缺少可见文书'});
  return{applied:true as const,prepared_documents:projectPreparedDocuments(docs)};
 }
 const result=manifest?.material_scope?.result;
 if(result?.format!=='material-preparation-v2')return{applied:false as const};
 const docs=visiblePreparedDocuments(result,preparationUnits(index));
 const prepared_documents=projectPreparedDocuments(docs.map(doc=>({id:doc.id,title:doc.title,text:doc.text,document:doc.document})))??[];
 return{applied:true as const,prepared_documents};
}

/** 仅组合显示副本；复用文书首标题，保留同名正文与重复扫描，不改冻结结构。 */
export function combineMaterialSections(sections:ReadonlyArray<{title:string;duplicate_of?:string|null;document:RedactedDocumentStructure}>,includeHeadings=true):RedactedDocumentStructure{
 const counts=new Map<string,number>(),indexes=new Map<string,number>();
 for(const section of sections)counts.set(section.title.trim(),(counts.get(section.title.trim())??0)+1);
 const pages:RedactedDocumentStructure['pages']=[];
 const titleKey=(text:string)=>text.replace(/\s+/g,'');
 for(const [sectionIndex,section] of sections.entries()){
  const title=section.title.trim(),index=(indexes.get(title)??0)+1;indexes.set(title,index);
  const displayTitle=(counts.get(title)??0)>1?`${title}（${section.duplicate_of?'重复件，':''}第${index}份）`:section.duplicate_of?`${title}（重复件）`:title;
  let started=false;
  for(const page of section.document.pages){
   let blocks=page.blocks;
   if(includeHeadings&&!started&&sections.length>1){
    const first=blocks.findIndex(block=>documentBlocksToText([block]).trim());
    if(first>=0){
     started=true;const block=blocks[first]!;
     if((block.kind==='heading'||block.kind==='paragraph')&&titleKey(block.text)===titleKey(title)){
      blocks=blocks.map((item,i)=>i===first?{id:item.id,kind:'heading' as const,text:displayTitle,level:2}:item);
     }else blocks=[...blocks.slice(0,first),{id:`section-${sectionIndex}`,kind:'heading' as const,text:displayTitle,level:2},...blocks.slice(first)];
    }
   }
   pages.push({...page,page:pages.length+1,blocks});
  }
 }
 return{format:'redacted-structure-v1',pages};
}

type VolumeInput = Pick<ExportContext, 'question_materials' | 'selected_materials' | 'preparation_applied' |
 'prepared_documents' | 'materialDocuments' | 'materialMarkdown' | 'sourceOrder'>;

/** 原附件只提供边界和顺序。受限快照只合并已选正文，绝不从全卷补页。 */
export function sourceVolumeSections(input: VolumeInput, mode:'redacted'|'original'='redacted') {
 const manifest = input.question_materials?.snapshot_manifest;
 const members = manifest?.version === 4 ? manifest.member_markdowns : undefined;
 const scoped = manifest?.material_scope || members?.some((m: {material_scope?: unknown}) => m.material_scope);
 if (scoped && !input.preparation_applied)
  throw new HTTPException(409, {message:'冻结选材范围未解析，不能回退原卷'});
 const restricted = input.selected_materials || scoped || (!members && input.preparation_applied);
 if (restricted) {
  const groups = members
   ? input.question_materials?.model_attachments?.map(a => ({id: a.id, docs: a.prepared_documents}))
   : [{id: 'visible-material', docs: input.prepared_documents}];
  if (!groups?.length || (members && groups.length !== members.length))
   throw new HTTPException(409, {message:'冻结选材与可见附件不一致'});
  return groups.map(({id, docs}) => {
   if (!docs?.length) throw new HTTPException(409, {message:'冻结范围内没有可见文书'});
   const sections = docs.map(d => ({title:'', document:d.document ?? preparedTextDocument(d.text, d.id)}));
   return {id, title:'案卷材料', document:combineMaterialSections(sections, false)};
  });
 }
 const ids: string[] | undefined = manifest?.files?.map((file: {material_id: string}) => file.material_id) ?? input.sourceOrder;
 if (!ids?.length || new Set(ids).size !== ids.length || ids.length !== input.materialMarkdown.size)
  throw new HTTPException(409, {message:'冻结原附件顺序缺失或重复'});
 return ids.map((id, index) => {
  const markdown = input.materialMarkdown.get(id);
  if (markdown === undefined) throw new HTTPException(409, {message:'冻结原附件缺少对应正文'});
  const frozen = input.materialDocuments.get(id)?.document;
  const document = frozen ?? preparedTextDocument(markdown, id);
  // 在合册重排页序前保留来源位置。禁止把整理片段或 Markdown 占位页当作来源页。
  const sourcePageLabels = frozen && mode==='redacted'
   ? frozen.pages.map(page => `来源卷${String(index+1).padStart(2,'0')} · 第${page.page}页`)
   : undefined;
  return {id, title:'案卷材料', document, sourcePageLabels};
 });
}

/** 项目布局选定后共用的纯导出计划；逐份直接使用正文，合并时才处理文书边界标题。 */
export function planMaterialDocxExports(sections:ReadonlyArray<{id:string;title:string;duplicate_of?:string|null;document:RedactedDocumentStructure;sourcePageLabels?:string[]}>,layout:MaterialDocxLayout,mode:'redacted'|'original',includeHeadings=true){
 if(layout==='combined'){
  const sourcePageLabels=sections.every(section=>section.sourcePageLabels)
   ?sections.flatMap(section=>section.sourcePageLabels!):undefined;
  return [{id:'combined-material',title:mode==='original'?'原文材料':'脱敏材料',
   filename:mode==='original'?'原文材料.docx':'脱敏材料.docx',
   document:combineMaterialSections(sections,includeHeadings),sourcePageLabels}];
 }
 if(layout==='source')return sections.map((section,index)=>({
  ...section,filename:sections.length===1?'案卷材料.docx':`案卷材料-卷${String(index+1).padStart(2,'0')}.docx`,
 }));
 return sections.map((section,index)=>({...section,filename:preparedDocxFilename(section,index)}));
}

async function contextForExport(db:Pool|PoolClient,workflowId:string,storageRoot?:string):Promise<ExportContext>{
 const workflow=(await db.query('SELECT w.id AS workflow_id,w.project_id,w.title,w.source_key,w.workflow_kind,p.material_backend,EXISTS(SELECT 1 FROM ai_distill.question_library_sources s WHERE s.workflow_id=w.id) AS has_library_snapshot,p.name AS project_name,p.parent_name,p.phase_name,(SELECT s.created_at FROM ai_distill.question_library_sources s WHERE s.workflow_id=w.id) AS snapshot_at FROM ai_distill.workflows w JOIN ai_distill.projects p ON p.id=w.project_id AND p.deleted_at IS NULL WHERE w.id=$1 AND w.deleted_at IS NULL FOR UPDATE OF w',[workflowId])).rows[0];
 if(!workflow)throw new HTTPException(404,{message:'工作流不存在'});
 // 材料导出独立于出题、评分、达标与归档；冻结来源校验仍由下方读取器负责。
 const redaction=await readCurrentRedactionForDocx(db,workflowId,storageRoot);
 if(typeof workflow.project_name!=='string'||typeof workflow.title!=='string')throw new HTTPException(409,{message:'项目或题目名称不完整'});
 const originals=(await db.query('SELECT id,original_name,storage_path,sha256,size_bytes FROM ai_distill.materials WHERE workflow_id=$1 AND deleted_at IS NULL ORDER BY created_at,id',[workflowId])).rows as Original[];
 if(!originals.length)throw new HTTPException(409,{message:'当前题目没有可归档附件'});
 return{...workflow,project_name:workflow.project_name,parent_name:workflow.parent_name??workflow.project_name,phase_name:workflow.phase_name??null,title:workflow.title,...redaction,originals};
}

/** 按项目布局导出逐文书或合并DOCX，使用题目冻结来源；不改变工作流步骤。直接随返回值附带已核验内存 files 供交付复用。 */
export async function exportCurrentMaterialDocx(pool:Pool,workflowId:string,storageRoot:string,projectExportsRoot:string,expectedMode?:'redacted'|'original',options:{allowPublicationInProgress?:boolean;expectedAuthoringInput?:unknown;deliveryLayout?:'combined'}={}){
 const db=await pool.connect();let tx=false;const changes:FileChange[]=[];
 try{
  await db.query('BEGIN');tx=true;
  const context=await contextForExport(db,workflowId,storageRoot);
  let verifiedOriginals=new Map<string,Buffer>();
  // 飞书交付必须与有效出题尝试使用同一来源；普通材料导出仍可在出题前使用。
  if(options.expectedAuthoringInput){
   const source=context.question_materials??await readQuestionMaterials(db,workflowId,storageRoot);
   assertAuthoringMaterialBinding(options.expectedAuthoringInput,source);
   if(source.origin.kind==='library_v1'){
    verifiedOriginals=await verifyLibraryOriginalManifest(db,workflowId,context.originals,storageRoot);
   }else{
    const frozen=(await db.query('SELECT input FROM ai_distill.step_attempts WHERE id=$1 AND workflow_id=$2 AND ordinal=9 AND status=\'succeeded\'',[source.origin.redaction_attempt_id,workflowId])).rows[0]?.input;
    const expected=(frozen?.materials??[]).map((file:any)=>({id:file.material_id,sha256:file.source_sha256}));
    assertOriginalManifest(expected,context.originals);
   }
   // 原件集合按冻结源artifact元数据核对；DOCX实际使用的脱敏正文已由来源读取器校验。
   // 下方原件备份路径继续校验存在文件的实际字节/SHA，保留脱敏跨机器导出的缺件兼容。
  }
  const materialMode=context.material_mode??'redacted',artifactKind=materialMode==='original'?'original_docx':'redacted_docx';
  if(expectedMode&&materialMode!==expectedMode)throw new HTTPException(409,{message:expectedMode==='redacted'?'当前题目冻结为未脱敏材料，请使用材料 DOCX 导出入口':'当前题目冻结为脱敏材料，不能按原文 DOCX 导出'});
  const questionLabel=await resolveWorkflowExportQuestionLabel(db,{id:workflowId,project_id:context.project_id,phase_name:context.phase_name,source_key:context.source_key,title:context.title});
  const location=await archiveLocation(projectExportsRoot,context.parent_name||context.project_name,context.phase_name??'',questionLabel,materialMode);
  const prior=(await db.query("SELECT id,material_id,attempt_id,sha256,storage_path FROM ai_distill.artifacts WHERE workflow_id=$1 AND kind=$2 ORDER BY created_at DESC,id DESC FOR UPDATE",[workflowId,artifactKind])).rows;
  const priorManifestRows=(await db.query("SELECT id,attempt_id,sha256,storage_path,content FROM ai_distill.artifacts WHERE workflow_id=$1 AND kind='redacted_docx_manifest' ORDER BY created_at DESC,id DESC FOR UPDATE",[workflowId])).rows;
  let priorManifest:DocxManifest|undefined;
  for(const row of priorManifestRows){
   try{if(typeof row.content!=='string'||digest(row.content)!==row.sha256)continue;const parsed=JSON.parse(row.content);if(['redacted-docx-manifest-v1','redacted-docx-manifest-v2','material-docx-manifest-v3'].includes(parsed?.format)&&Array.isArray(parsed.materials)){priorManifest=parsed as DocxManifest;break;}}catch(error){if(error instanceof SyntaxError)continue;continue;}
  }
  const artifacts:{artifact_id:string;material_id:string;filename:string;sha256:string;reused:boolean;office:OfficeVersion}[]=[];
  const sourceTimes:NonNullable<DocxManifest['source_times']>=[];
  const exportedFiles:{bytes:Buffer;filename:string}[]=[];
  const manifestMaterials:ManifestMaterial[]=[];
  for(const material of context.originals){
   let bytes:Buffer;
   try{bytes=verifiedOriginals.get(material.id)??await safeOriginalBytes(storageRoot,material);}
   catch(error){
    // 脱敏材料以已核验的冻结正文/结构为来源；缺失的可选原件备份不阻断跨机器导出。
    // 原文模式，以及存在但错配、越界或被改写的原件，仍失败关闭。
    if(materialMode==='redacted'&&error instanceof HTTPException&&error.status===409&&error.message==='当前附件原件文件缺失')continue;
    throw error;
   }
   if(/\.(docx|xlsx|pptx)$/i.test(material.original_name)){
    const times=sourceOfficeTimes(bytes);
    if(times)sourceTimes.push({material_id:material.id,sha256:material.sha256,...times});
   }
   const normalizedName=basename(material.original_name).normalize('NFKC').replace(/[\\/\u0000-\u001f<>:"|?*]/g,'_').replace(/^\.+|\.+$/g,'');let name='';for(const character of normalizedName){if(Buffer.byteLength(name+character)>150)break;name+=character;}name||='附件';
   const target=join(location.originalDir,`${material.id.slice(0,8)}_${name}`);if(!beneath(location.questionDir,target))throw new HTTPException(409,{message:'附件归档路径无效'});
   await installFile(target,bytes,material.sha256,changes);
  }
  const projectLayout=materialDocxLayout(context);
  const bySource=projectLayout==='source';
  const layout=options.deliveryLayout??(context.selected_materials&&!bySource?'separate':projectLayout);
  const renderer=bySource?REDACTED_DOCX_RENDERER_VERSION+'-source-v2':REDACTED_DOCX_RENDERER_VERSION;
  const originalsById=new Map(context.originals.map(item=>[item.id,item]));
  const frozenFiles=context.question_materials?.snapshot_manifest?.files;
  if(bySource && frozenFiles?.length){
   assertOriginalManifest(frozenFiles.map((file:any)=>({id:file.material_id,sha256:file.source_sha256})),context.originals);
  }
  function documentSections(){
   const prepared=context.prepared_documents?.map(doc=>({id:doc.id,title:doc.title,duplicate_of:doc.duplicate_of??null,document:doc.document??preparedTextDocument(doc.text,doc.id)}));
   if(prepared?.length)return prepared;
   if(context.preparation_applied||context.selected_materials)throw new HTTPException(409,{message:'材料整理结果没有可见文书，不能生成DOCX'});
   return context.originals.map(material=>{
    const document=context.materialDocuments.get(material.id)?.document??preparedTextDocument(context.materialMarkdown.get(material.id)!,material.id);
    return {id:material.id,title:fallbackSectionTitle(material,document,materialMode),document};
   });
  }
  const sourceSections=bySource?sourceVolumeSections(context,materialMode):documentSections();
  const exportItems=planMaterialDocxExports(sourceSections,layout,materialMode,!bySource).map(prepared=>({
   material:originalsById.get(prepared.id)??context.originals[0]!,prepared,
  }));
  // 当前清单只索引有效附件。另保留另一布局最近一次的摘要，切换合册不会重置分件历史。
  const oldEditions=priorManifest?.office_files??[];
  const editions=oldEditions.filter(item=>item.layout!==layout);
  const previousByKey=new Map(oldEditions.map(item=>[item.key,item]));
  // 老清单没有逐文书身份，只有整卷来源和本件都一致时才可迁移。
  const legacyMatches=!priorManifest?.office_files && (context.material_origin?.kind==='library_v1'
   ? priorManifest?.format==='material-docx-manifest-v3' && priorManifest.snapshot_digest===context.material_snapshot_digest &&
     priorManifest.material_mode===materialMode && priorManifest.source_sha256===context.redacted_sha256 &&
     canonicalJson(priorManifest.material_origin)===canonicalJson(context.material_origin)
   : priorManifest?.format==='redacted-docx-manifest-v1' && priorManifest.attempt_id===context.attempt_id &&
     priorManifest.redacted_sha256===context.redacted_sha256);
  for(const {material,prepared} of exportItems){
   const filename=prepared.filename,docxPath=join(dirname(location.docxPath),filename),storagePath=location.storagePath.replace(/[^/]+$/,filename);
   const current=prior.find(row=>row.material_id===material.id&&row.storage_path===storagePath);
   const document_sha256=digest(JSON.stringify(prepared.document));
   const {sourcePageLabels}=prepared;
   const source=filterMaterialDocxSource(prepared.document,Boolean(sourcePageLabels));
   const contentHash=officeContentHash(docxContentSource(source,sourcePageLabels));
   const key=digest(JSON.stringify([workflowId,materialMode,layout,prepared.id]));
   const last=previousByKey.get(key);
   const legacy=legacyMatches && current ? priorManifest?.materials.find(item=>
    item.docx_artifact_id===String(current.id) && item.material_id===material.id &&
    item.source_sha256===material.sha256 && item.document_sha256===document_sha256 &&
    item.docx_sha256===current.sha256) : undefined;
   const expected=last?.filename===filename?last.sha256:legacy?.docx_sha256;
   let existing:Buffer|undefined;
   if(expected){
    try{
     const bytes=await readSafeFile(projectExportsRoot,storagePath);
     if(digest(bytes)===expected&&(!last?.office||verifyOfficeCore(bytes,last.office)))existing=bytes;
    }catch(error){
     if(!(error instanceof HTTPException&&error.status===404))throw error;
    }
   }
   const previous=last?.office??(existing?priorSystemVersion(existing):undefined);
   const reuse=existing && previous && previous.content_sha256===contentHash &&
    (last?last.filename===filename && last.renderer===renderer:priorManifest?.renderer_version===renderer)
    ? {bytes:existing,office:previous} : undefined;
   const office=reuse?.office??nextOfficeVersion(contentHash,previous);
   const docx=reuse?.bytes??Buffer.from(await buildDocx(source,{
    materialMath:true,sourcePageLabels,attachment:{name:filename,role:'输入附件',version:office},
   }));
   const sha256=digest(docx);
   if(!reuse)await installFile(docxPath,docx,sha256,changes);
   const artifactId=current?String(current.id):randomUUID();
   if(!current){
    await db.query("INSERT INTO ai_distill.artifacts(id,workflow_id,attempt_id,kind,storage_path,sha256,size_bytes,content,material_id) VALUES($1,$2,$3,$4,$5,$6,$7,NULL,$8)",[artifactId,workflowId,context.attempt_id,artifactKind,storagePath,sha256,docx.byteLength,material.id]);
   }else if(current.attempt_id!==context.attempt_id||current.sha256!==sha256){
    await db.query('UPDATE ai_distill.artifacts SET attempt_id=$2,storage_path=$3,sha256=$4,size_bytes=$5,content=NULL,created_at=now() WHERE id=$1',[artifactId,context.attempt_id,storagePath,sha256,docx.byteLength]);
   }
   editions.push({key,layout,filename,sha256,renderer,office});
   artifacts.push({artifact_id:artifactId,material_id:material.id,filename,sha256,reused:Boolean(reuse),office});
   exportedFiles.push({bytes:docx,filename});
   manifestMaterials.push({material_id:material.id,source_sha256:material.sha256,document_sha256,docx_artifact_id:artifactId,docx_sha256:sha256});
  }
  const allReused=artifacts.length>0&&artifacts.every(artifact=>artifact.reused);
  const manifest:DocxManifest=context.material_origin?.kind==='library_v1'
   ?{format:'material-docx-manifest-v3',attempt_id:null,material_origin:context.material_origin,snapshot_digest:context.material_snapshot_digest!,material_mode:materialMode,source_sha256:context.redacted_sha256,renderer_version:renderer,materials:manifestMaterials}
   :{format:'redacted-docx-manifest-v1',attempt_id:context.attempt_id,redacted_sha256:context.redacted_sha256,renderer_version:renderer,materials:manifestMaterials};
  manifest.office_files=editions;
  if(sourceTimes.length)manifest.source_times=sourceTimes;
  if(context.snapshot_at)manifest.snapshot_at=context.snapshot_at;
  if(context.redaction_at)manifest.redaction_at=context.redaction_at;
  const manifestContent=JSON.stringify(manifest),manifestSha256=digest(manifestContent),manifestFilename=context.material_origin?.kind==='library_v1'?'material-docx-manifest.json':'redacted-docx-manifest.json',manifestPath=join(dirname(location.docxPath),manifestFilename),manifestStoragePath=location.storagePath.replace(/[^/]+$/,manifestFilename),currentManifestRow=priorManifestRows.find(row=>row.content===manifestContent),manifestArtifactId=currentManifestRow?String(currentManifestRow.id):priorManifestRows[0]?String(priorManifestRows[0].id):randomUUID();
  await installFile(manifestPath,Buffer.from(manifestContent),manifestSha256,changes);
  // 若全部DOCX与唯一manifest行均完全一致，跳过无变更UPDATE/DELETE往返以缩短远端事务耗时。
  const skipManifestDbWrites=allReused&&Boolean(currentManifestRow)&&priorManifestRows.length===1&&prior.length===artifacts.length;
  if(!skipManifestDbWrites){
   if(priorManifestRows.length)await db.query('UPDATE ai_distill.artifacts SET attempt_id=$2,storage_path=$3,sha256=$4,size_bytes=$5,content=$6,material_id=NULL,created_at=now() WHERE id=$1',[manifestArtifactId,context.attempt_id,manifestStoragePath,manifestSha256,Buffer.byteLength(manifestContent),manifestContent]);
   else await db.query("INSERT INTO ai_distill.artifacts(id,workflow_id,attempt_id,kind,storage_path,sha256,size_bytes,content,material_id) VALUES($1,$2,$3,'redacted_docx_manifest',$4,$5,$6,$7,NULL)",[manifestArtifactId,workflowId,context.attempt_id,manifestStoragePath,manifestSha256,Buffer.byteLength(manifestContent),manifestContent]);
   await db.query("DELETE FROM ai_distill.artifacts WHERE workflow_id=$1 AND kind IN ('redacted_docx','original_docx') AND NOT(id=ANY($2::uuid[]))",[workflowId,artifacts.map(artifact=>artifact.artifact_id)]);
   await db.query("DELETE FROM ai_distill.artifacts WHERE workflow_id=$1 AND kind='redacted_docx_manifest' AND id<>$2",[workflowId,manifestArtifactId]);
  }
  await db.query('COMMIT');tx=false;
  const oldQuestionDirs=new Set<string>();
  for(const artifact of prior){
   const segments=String(artifact.storage_path??'').split('/');
   if(isLibraryDocxPath(String(artifact.storage_path??''))&&segments[1]?.endsWith(`--${context.project_id.slice(0,8)}`)&&segments[2]?.endsWith(`--${workflowId.slice(0,8)}`))oldQuestionDirs.add(segments.slice(0,3).join('/'));
  }
  try{
   const libraryRoot=await realpath(join(resolve(projectExportsRoot),'附件库'));
   for(const oldDir of oldQuestionDirs){
    const path=resolve(libraryRoot,...oldDir.split('/').slice(1));
    if(path===location.questionDir||!beneath(libraryRoot,path))continue;
    try{const actual=await realpath(path),info=await lstat(path);if(actual===path&&!info.isSymbolicLink()&&info.isDirectory())await rm(path,{recursive:true,force:true});}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')console.error('旧版附件库目录清理失败，请手动核对');}
   }
  }catch{console.error('旧版附件库目录清理失败，请手动核对');}
  return{...artifacts[0]!,artifacts,files:exportedFiles,reused:allReused,archive_path:location.archivePath};
 }catch(error){
  if(tx)try{await db.query('ROLLBACK');tx=false;}catch{console.error('DOCX导出索引事务回滚失败');}
  try{await restoreFiles(changes);}catch{console.error('附件库导出失败后文件恢复失败');}
  throw error;
 }finally{db.release();}
}

/** Compatibility route for callers explicitly requesting a redacted DOCX. */
export async function exportRedactedDocx(pool:Pool,workflowId:string,storageRoot:string,projectExportsRoot:string){
 return exportCurrentMaterialDocx(pool,workflowId,storageRoot,projectExportsRoot,'redacted');
}

async function readSafeFile(rootInput:string,storagePath:string){
 if(!storagePath||isAbsolute(storagePath)||storagePath.split(/[\\/]/).some(segment=>!segment||segment==='.'||segment==='..'))throw new HTTPException(404,{message:'当前 DOCX 路径无效'});
 let root:string;try{root=await realpath(rootInput);}catch{throw new HTTPException(404,{message:'DOCX 文件不存在'});}
 const path=resolve(root,storagePath);if(!beneath(root,path))throw new HTTPException(404,{message:'当前 DOCX 路径无效'});
 try{const actual=await realpath(path),info=await lstat(path);if(actual!==path||info.isSymbolicLink()||!info.isFile())throw new HTTPException(404,{message:'当前 DOCX 路径无效'});return await readFile(path);}catch(error){if(error instanceof HTTPException)throw error;if(error&&typeof error==='object'&&'code'in error&&error.code==='ENOENT')throw new HTTPException(404,{message:'DOCX 文件不存在'});throw error;}
}

/** Read indexed mode-consistent DOCX after source-index, attempt and file-SHA checks; generation manifest reuse checks are separate. */
export async function readCurrentMaterialDocx(pool:Pool|PoolClient,artifactId:string,projectExportsRoot:string,verified?:{workflow_id:string;source:Awaited<ReturnType<typeof readCurrentRedactionForDocx>>}){
 const row=(await pool.query("SELECT ar.id,ar.workflow_id,ar.attempt_id,ar.kind,ar.storage_path,ar.sha256,ar.material_id,w.source_key,p.material_root FROM ai_distill.artifacts ar JOIN ai_distill.workflows w ON w.id=ar.workflow_id AND w.deleted_at IS NULL JOIN ai_distill.projects p ON p.id=w.project_id AND p.deleted_at IS NULL WHERE ar.id=$1 AND ar.kind IN ('redacted_docx','original_docx')",[artifactId])).rows[0];
 if(!row)return null;
 if(verified&&verified.workflow_id!==String(row.workflow_id))throw new HTTPException(404,{message:'当前材料 DOCX 来源不匹配'});
 const redaction=verified?.source??await readCurrentRedactionForDocx(pool,String(row.workflow_id));
 const expectedKind=redaction.material_mode==='original'?'original_docx':'redacted_docx';
 if(row.kind!==expectedKind)throw new HTTPException(404,{message:'当前材料 DOCX 与题目冻结版本不一致'});
 if(row.material_id&&!redaction.materialMarkdown.has(row.material_id))throw new HTTPException(404,{message:'当前脱敏附件已失效'});
 if(redaction.attempt_id!==row.attempt_id)throw new HTTPException(404,{message:'当前材料 DOCX 不存在或已过期'});
 const libraryPrefix='附件库/';let bytes:Buffer;
 if(typeof row.storage_path==='string'&&row.storage_path.startsWith(libraryPrefix)){if(!isLibraryDocxPath(row.storage_path))throw new HTTPException(404,{message:'当前 DOCX 路径无效'});bytes=await readSafeFile(projectExportsRoot,row.storage_path);}
 else{
  if(typeof row.material_root!=='string'||typeof row.source_key!=='string')throw new HTTPException(404,{message:'当前材料 DOCX 路径无效'});
  const questions=await realpath(resolveProjectPath(row.material_root)),projectRoot=await realpath(dirname(questions)),legacyPath=join('outputs',row.source_key,'脱敏材料.docx');
  if(row.storage_path!==legacyPath)throw new HTTPException(404,{message:'当前材料 DOCX 路径无效'});
  bytes=await readSafeFile(projectRoot,legacyPath);
 }
 return{bytes,filename:basename(row.storage_path)};
}

/** Historical name retained for old callers; accepts only the mode-consistent current artifact. */
export const readCurrentRedactedDocx=readCurrentMaterialDocx;

/** 原文题目按冻结整理决定生成独立图文版；不改变现有纯文本DOCX及其artifact。 */
export async function buildCurrentMaterialImageDocx(pool:Pool,workflowId:string,storageRoot:string,previewPreparationId?:string){
 // 默认使用题目快照；显式预览只替换整理结果，并校验版本、来源摘要和项目，绝不回写冻结快照。
 const context=await contextForExport(pool,workflowId,storageRoot);
 if(context.material_origin?.kind!=='library_v1'||context.material_mode!=='original')throw new HTTPException(409,{message:'图文版仅支持冻结原文的材料库题目'});
 const row=(await pool.query('SELECT snapshot_manifest FROM ai_distill.question_library_sources WHERE workflow_id=$1',[workflowId])).rows[0];
 const manifest=row?.snapshot_manifest;let scope=manifest?.material_scope;
 if(previewPreparationId){
  const preview=(await pool.query('SELECT revision_id,source_digest,project_id,extraction_job_id,result FROM ai_distill.library_preparations WHERE id=$1',[previewPreparationId])).rows[0];
  if(!preview||preview.revision_id!==context.material_origin.revision_id||preview.source_digest!==manifest?.origin?.source_digest||preview.project_id!==context.project_id||preview.result?.format!=='material-preparation-v2')throw new HTTPException(409,{message:'预览整理结果与题目来源不一致'});
  scope={preparation_id:previewPreparationId,result:preview.result};
 }
 if(!scope?.preparation_id||!Array.isArray(scope.result?.image_decisions))throw new HTTPException(409,{message:'当前题目未冻结逐图整理结果'});
 if(manifest.version!==2||scope.result.documents?.some((item:any)=>item.visibility==='hidden'))throw new HTTPException(409,{message:'当前图文版无法安全映射选用或隐藏文书'});
 const prepared=(await pool.query('SELECT extraction_job_id,source_digest FROM ai_distill.library_preparations WHERE id=$1 AND revision_id=$2',[scope.preparation_id,context.material_origin.revision_id])).rows[0];
 if(!prepared||prepared.source_digest!==manifest.origin?.source_digest)throw new HTTPException(409,{message:'图片整理来源与题目不一致'});
 const decisions=scope.result.image_decisions.filter((item:any)=>item.keep===true);
 // 正文仍取题目冻结结构，图片则按提取候选ID/摘要回查内容寻址对象；任何缺失或不一致都拒绝导出。
 const pages:RedactedDocumentStructure['pages']=[],imagesByPage=new Map<number,Array<{data:Uint8Array;type:'png'|'jpg';width:number;height:number}>>();let exportableCount=0;
 for(const file of manifest.files??[]){
  const document=context.materialDocuments.get(file.material_id)?.document;
  if(!document)throw new HTTPException(409,{message:'图文版缺少冻结正文结构'});
  const hidden=scope.result.documents?.find((item:any)=>item.id===file.library_file_id)?.hidden_texts;
  const extracted=(await pool.query(`SELECT b.text_content FROM ai_distill.library_documents d JOIN ai_distill.library_blobs b ON b.id=d.document_blob_id
   WHERE d.file_id=$1 AND d.extraction_job_id=$2`,[file.library_file_id,prepared.extraction_job_id])).rows[0];
  const selectedAll=decisions.filter((item:any)=>item.file_id===file.library_file_id);
  const candidates=JSON.parse(extracted?.text_content??'{}').image_candidates;
  if(!Array.isArray(candidates)&&selectedAll.length)throw new HTTPException(409,{message:'图文版缺少图片候选'});
  const available=Array.isArray(candidates)?candidates:[];
  if(selectedAll.some((item:any)=>!available.some((candidate:any)=>candidate.id===item.image_id&&candidate.sha256===item.sha256)))throw new HTTPException(409,{message:'图片决定与提取候选不一致'});
  // 旧PDF候选没有role，不能证明其不是整页扫描图，故也不得作为插图导出。
  const selected=selectedAll.filter((item:any)=>!String(file.original_name??'').toLowerCase().endsWith('.pdf')||available.some((candidate:any)=>candidate.id===item.image_id&&candidate.sha256===item.sha256&&candidate.role==='figure'));
  exportableCount+=selected.length;
  for(const page of document.pages){
   // 页号只作为图片锚点，连续排版由共用DOCX生成器负责；隐藏文字只过滤已核验的独立段落。
   const number=pages.length+1;
   pages.push({page:number,blocks:page.blocks.filter(block=>!isHiddenPreparationBlock(block,hidden))});
   for(const decision of selected.filter((item:any)=>item.page===page.page)){
    const candidate=available.find((item:any)=>item.id===decision.image_id&&item.sha256===decision.sha256);
    const blob=(await pool.query("SELECT sha256,storage_path,content_type FROM ai_distill.library_blobs WHERE id=$1 AND storage_kind='file'",[candidate.blob_id])).rows[0];
    if(!blob||blob.sha256!==candidate.sha256||!['image/png','image/jpeg'].includes(blob.content_type))throw new HTTPException(409,{message:'图片对象来源无效'});
    const bytes=await readLibraryBlob(storageRoot,blob.storage_path,blob.sha256);
    if(digest(bytes)!==blob.sha256)throw new HTTPException(409,{message:'图片对象摘要不匹配'});
    const dimensions=imageDimensions(bytes,blob.content_type);
    const list=imagesByPage.get(number)??[];list.push({data:bytes,type:blob.content_type==='image/png'?'png':'jpg',...dimensions});imagesByPage.set(number,list);
   }
  }
 }
 if(!pages.length)throw new HTTPException(409,{message:'图文版正文为空'});
 if([...imagesByPage.values()].reduce((count,images)=>count+images.length,0)!==exportableCount)throw new HTTPException(409,{message:'图片决定未完整映射到冻结页码'});
 return{bytes:await buildDocx({format:'redacted-structure-v1',pages},{materialMath:true,imagesByPage,attachment:{name:'图文材料.docx',role:'输入附件'}}),filename:'图文材料.docx',image_count:exportableCount};
}
