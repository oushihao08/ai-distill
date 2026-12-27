/**
 * 文件职责：按项目材料后端读取并校验题目冻结的材料来源（兼容单包 version 2/3 与【材料包组合】version 4 多成员独立附件快照）。
 * 关键入口：`readQuestionMaterials()` 返回完整冻结附件及按文书边界整理的可见模型投影，同时在每个附件上携带各自成员的结构化 `prepared_documents`；`library_v1` 缺快照时拒绝旧步骤回退。
 * 使用场景：出题与作答使用过滤隐藏文书后的脱敏/原文投影附件（组合题返回 `附件1..附件K` 及作者单向可见的 `material_bundle` 上下文），评分沿用作答冻结输入；Project Cage 与归档直接消费成员级 `prepared_documents` 生成字节级一致的 `附件1.docx .. 附件K.docx`。
 */
import {createHash} from 'node:crypto';
import {visiblePreparedDocuments,preparationUnits,renderPreparationDocuments,validateSelectedMaterialIndex,visiblePreparationContext,type RedactedDocumentStructure} from '../shared/material-preparation-result';
import {buildAuthoringMaterialBundleContext,type AuthoringMaterialBundleContext} from '../shared/material-bundle';
import {readFile,realpath,stat,mkdir,lstat,writeFile,rename,rm} from 'node:fs/promises';
import {resolve,relative,sep,isAbsolute} from 'node:path';
import type {Pool,PoolClient} from 'pg';
import {HTTPException} from 'hono/http-exception';
import {canonicalJson} from '../shared/workflow-config';
import {documentBlocksToText} from './materials/pdf';
import type {QuestionMaterialOrigin} from '../shared/material-library';
import {resolveMaterialProcessingMode,materialProcessingSourceMode} from '../shared/material-library';
import {storageDirectory} from './paths';
import {logEvent} from './logging';

type Db=Pool|PoolClient;
type MaterialArtifact={id:string;kind:string;attempt_id:string|null;sha256:string;content:string|null};
type SnapshotArtifact=Omit<MaterialArtifact,'content'>&{content?:string|null;storage_path?:string;size_bytes?:number|string};
export type AttachmentPreparedDocument={id:string;title:string;text:string;duplicate_of?:string;document?:RedactedDocumentStructure};
export interface QuestionMaterialAttachment {id:string;sha256:string;content:string;source_names:string[];attempt_id:string|null;prepared_documents?:AttachmentPreparedDocument[]}
export interface QuestionMaterials {origin:QuestionMaterialOrigin;attachments:QuestionMaterialAttachment[];digest:string;model_attachments?:QuestionMaterialAttachment[];material_scope?:{preparation_id:string;result:import('../shared/material-preparation-result').MaterialPreparationResult};material_bundle?:AuthoringMaterialBundleContext}
export interface QuestionMaterialsWithIndex extends QuestionMaterials {snapshot_manifest?:any;parsed_index?:any}

const hash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
const conflict=(message:string)=>new HTTPException(409,{message});
const validSha256=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{64}$/i.test(value);

function filterAttachmentPreparedDocs(raw:unknown):AttachmentPreparedDocument[]|undefined{
 if(!Array.isArray(raw))return undefined;
 const docs:AttachmentPreparedDocument[]=[];
 for(const doc of raw){
  if(!doc||typeof doc.id!=='string'||typeof doc.title!=='string')continue;
  const text=typeof doc.text==='string'?doc.text:doc.document?.pages?.map((p:any)=>documentBlocksToText(p.blocks)).join('\n\n')??'';
  if(!text.trim())continue;
  docs.push({id:doc.id,title:doc.title,text,...(typeof doc.duplicate_of==='string'?{duplicate_of:doc.duplicate_of}:{}),...(doc.document?{document:doc.document}:{})});
 }
 return docs.length?docs:undefined;
}

type LegacyMaterialOrigin=Extract<QuestionMaterialOrigin,{kind:'legacy'}>;
function readLegacyOrigin(value:unknown):LegacyMaterialOrigin{
 if(typeof value!=='string'||!/^[0-9a-f-]{36}$/i.test(value))throw conflict('当前题目没有有效的旧来源脱敏记录');
 return{kind:'legacy',redaction_attempt_id:value};
}

async function readLegacyMaterials(db:Db,workflowId:string):Promise<QuestionMaterials>{
 const redaction=(await db.query(`SELECT a.id,a.input FROM ai_distill.step_attempts a
  JOIN ai_distill.steps s ON s.workflow_id=a.workflow_id AND s.ordinal=9 AND s.status='succeeded'
  WHERE a.workflow_id=$1 AND a.ordinal=9 AND a.status='succeeded' ORDER BY a.attempt DESC LIMIT 1`,[workflowId])).rows[0];
 const origin=readLegacyOrigin(redaction?.id);
 const rows=(await db.query(`SELECT id,kind,attempt_id,sha256,content FROM ai_distill.artifacts
  WHERE workflow_id=$1 AND attempt_id=$2 AND kind='redacted_markdown' ORDER BY created_at,id`,[workflowId,origin.redaction_attempt_id])).rows as MaterialArtifact[];
 if(!rows.length)throw conflict('当前题目没有可用的脱敏附件');
 const inputMaterials=Array.isArray(redaction.input?.materials)?redaction.input.materials:[];
 const sourceNames=inputMaterials.flatMap((item:any)=>typeof item?.original_name==='string'&&item.original_name?[item.original_name]:[]);
 const attachments=rows.map(row=>{
  if(row.attempt_id!==origin.redaction_attempt_id||typeof row.content!=='string')throw conflict('旧来源脱敏附件缺失或摘要校验失败');
  return{id:row.id,sha256:row.sha256,content:row.content,source_names:sourceNames,attempt_id:row.attempt_id};
 });
 return{origin,attachments,digest:hash(canonicalJson(attachments.map(({id,sha256})=>({id,sha256}))))};
}

/** 本机副本只作内容缓存：数据库身份/摘要仍是依据，缺失、越界或损坏均回读数据库。 */
async function readLocalSnapshot(root:string,workflowId:string,artifact:SnapshotArtifact):Promise<string|undefined>{
 if(typeof artifact.storage_path!=='string'||!Number.isSafeInteger(Number(artifact.size_bytes))||Number(artifact.size_bytes)<0)return undefined;
 const inside=(base:string,path:string)=>{const part=relative(base,path);return part!==''&&part!=='..'&&!part.startsWith(`..${sep}`)&&!isAbsolute(part);};
 const path=resolve(root,artifact.storage_path);
 if(!inside(resolve(root,workflowId),path))return undefined;
 try{
  const [realRoot,actualPath]=await Promise.all([realpath(root),realpath(path)]);
  if(!inside(resolve(realRoot,workflowId),actualPath))return undefined;
  if((await stat(actualPath)).size!==Number(artifact.size_bytes))return undefined;
  const bytes=await readFile(actualPath);
  if(bytes.length!==Number(artifact.size_bytes)||hash(bytes)!==artifact.sha256)return undefined;
  const content=bytes.toString('utf8');
  return hash(content)===artifact.sha256?content:undefined;
 }catch{
  // 本地文件不是唯一副本；I/O失败不能使原有数据库读取路径不可用。
  return undefined;
 }
}

/** 缓存独立于原快照路径，按本题、artifact身份和数据库摘要寻址；不回写业务表或跨题共享。 */
function cachedSnapshot(workflowId:string,artifact:SnapshotArtifact):SnapshotArtifact{
 return{...artifact,storage_path:`${workflowId}/.snapshot-cache/${hash(artifact.id)}-${artifact.sha256}`};
}
async function cacheSnapshot(root:string,workflowId:string,artifact:SnapshotArtifact){
 if(typeof artifact.content!=='string'||!/^[0-9a-f-]{36}$/i.test(workflowId)||!/^[0-9a-f]{64}$/i.test(artifact.sha256)||
  Buffer.byteLength(artifact.content)!==Number(artifact.size_bytes)||hash(artifact.content)!==artifact.sha256)return;
 let temporary:string|undefined;
 try{
  await mkdir(root,{recursive:true,mode:0o700});
  let directory=await realpath(root);
  for(const part of [workflowId,'.snapshot-cache']){
   directory=resolve(directory,part);
   try{await mkdir(directory,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
   const info=await lstat(directory);if(!info.isDirectory()||info.isSymbolicLink())return;
  }
  const target=resolve(directory,`${hash(artifact.id)}-${artifact.sha256}`);
  temporary=`${target}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary,artifact.content,{flag:'wx',mode:0o600});
  await rename(temporary,target);
 }catch{
  logEvent('material.snapshot.cache_failed',{level:'warn',component:'question_materials',workflow_id:workflowId,reason_code:'snapshot_cache_write_failed'});
 }finally{
  if(temporary)try{await rm(temporary,{force:true});}catch{logEvent('material.snapshot.cache_cleanup_failed',{level:'warn',component:'question_materials',workflow_id:workflowId,reason_code:'snapshot_cache_cleanup_failed'});}
 }
}

async function hydrateArtifacts(db:Db,workflowId:string,root:string,artifacts:SnapshotArtifact[]):Promise<{missingIds:string[];databaseBytes:number}>{
 await Promise.all(artifacts.map(async artifact=>{artifact.content=await readLocalSnapshot(root,workflowId,artifact)??await readLocalSnapshot(root,workflowId,cachedSnapshot(workflowId,artifact));}));
 const missingIds=artifacts.filter(artifact=>typeof artifact.content!=='string').map(artifact=>artifact.id);
 let databaseBytes=0;
 if(missingIds.length){
  const remote=(await db.query(`SELECT id,content FROM ai_distill.artifacts
   WHERE workflow_id=$1 AND id=ANY($2::uuid[])`,[workflowId,missingIds])).rows as {id:string;content:string|null}[];
  databaseBytes=remote.reduce((sum,artifact)=>sum+Buffer.byteLength(artifact.content??''),0);
  for(const artifact of artifacts)if(missingIds.includes(artifact.id)){
   const matches=remote.filter(value=>value.id===artifact.id),content=matches[0]?.content;
   if(matches.length!==1||typeof content!=='string'||hash(content)!==artifact.sha256){
    throw conflict('library_v1 题目正文或索引与来源快照不匹配');
   }
   if(Number.isSafeInteger(Number(artifact.size_bytes))&&Number(artifact.size_bytes)>=0&&Buffer.byteLength(content)!==Number(artifact.size_bytes)){
    throw conflict('library_v1 题目正文或索引与来源快照不匹配');
   }
   artifact.content=content;
  }
 }
 return{missingIds,databaseBytes};
}

async function readBundleLibraryMaterials(db:Db,workflowId:string,root:string,row:any,manifest:any,mode:'original'|'redacted',started:number,includeIndex:boolean):Promise<QuestionMaterialsWithIndex>{
 const rowBundleId=row.bundle_id??manifest?.origin?.bundle_id;
 const markdownEntry=manifest?.material_markdown,indexEntry=manifest?.material_index;
 if(!rowBundleId||manifest?.origin?.bundle_id!==rowBundleId||(manifest.origin.material_mode??'redacted')!==mode||
    markdownEntry?.artifact_id!==row.markdown_artifact_id||indexEntry?.artifact_id!==row.index_artifact_id||
    !Array.isArray(manifest.member_markdowns)||manifest.member_markdowns.length<2||!Array.isArray(manifest.files)){
  throw conflict('library_v1 组合题目材料来源快照结构或摘要无效');
 }
 if(!validSha256(row.snapshot_digest)||hash(canonicalJson(manifest))!==row.snapshot_digest){
  throw conflict('library_v1 组合题目材料来源快照摘要校验失败');
 }
 const expectedMarkdownKind=mode==='original'?'source_markdown':'redacted_markdown',expectedIndexKind=mode==='original'?'source_index':'redacted_index';
 const memberEntries=[...manifest.member_markdowns].sort((a:any,b:any)=>Number(a.position)-Number(b.position));
 const wantedIds=[...memberEntries.map((m:any)=>String(m.artifact_id)),String(row.index_artifact_id)];
 const artifacts=(await db.query(`SELECT id,kind,attempt_id,sha256,storage_path,size_bytes FROM ai_distill.artifacts
  WHERE workflow_id=$1 AND id=ANY($2::uuid[])`,[workflowId,wantedIds])).rows as SnapshotArtifact[];
 if(artifacts.length!==wantedIds.length)throw conflict('library_v1 组合题目成员正文或索引缺失');
 const indexArt=artifacts.find(a=>a.id===row.index_artifact_id);
 if(!indexArt||indexArt.kind!==expectedIndexKind||indexArt.attempt_id!==null||!validSha256(indexArt.sha256)||indexArt.sha256!==indexEntry.sha256){
  throw conflict('library_v1 组合题目结构索引不匹配');
 }
 for(const mEntry of memberEntries){
  const mArt=artifacts.find(a=>a.id===mEntry.artifact_id);
  if(!mArt||mArt.kind!==expectedMarkdownKind||mArt.attempt_id!==null||!validSha256(mArt.sha256)||mArt.sha256!==mEntry.sha256){
   throw conflict('library_v1 组合题目成员附件与来源快照不匹配');
  }
 }
 const {missingIds,databaseBytes}=await hydrateArtifacts(db,workflowId,root,artifacts);
 let parsedIndex:any;
 try{parsedIndex=JSON.parse(String(indexArt.content));}catch{throw conflict('library_v1 组合题目材料索引格式无效');}
 if(mode==='original'){
  if(parsedIndex?.format!=='source-index-v1'||!Array.isArray(parsedIndex.materials)||parsedIndex.materials.length!==manifest.files.length){
   throw conflict('library_v1 组合题目原文索引与文件清单不匹配');
  }
 }else if(parsedIndex?.format!=='redacted-index-v2'||!Array.isArray(parsedIndex.materials)){
  throw conflict('library_v1 组合题目脱敏索引与正文不匹配');
 }

 let processingMode:ReturnType<typeof resolveMaterialProcessingMode>|undefined;
 if(manifest.origin.material_processing_mode!==undefined){
  try{processingMode=resolveMaterialProcessingMode(manifest.origin);}catch{throw conflict('组合题目冻结的材料处理方式无效');}
  if(materialProcessingSourceMode(processingMode)!==mode)throw conflict('组合题目冻结的处理方式与正文来源不一致');
 }

 await Promise.all(artifacts.filter(a=>missingIds.includes(a.id)).map(a=>cacheSnapshot(root,workflowId,a)));
 logEvent('material.snapshot.read',{level:'info',component:'question_materials',workflow_id:workflowId,state:missingIds.length?'database_fallback':'local_snapshot',material_count:artifacts.length,input_bytes:databaseBytes,duration_ms:Math.round(performance.now()-started)});

 const attachments:QuestionMaterialAttachment[]=[];
 const modelAttachments:QuestionMaterialAttachment[]=[];
 const visibleTitles=new Map<number,string[]>();
 for(const mEntry of memberEntries){
  const pos=Number(mEntry.position);
  const mArt=artifacts.find(a=>a.id===mEntry.artifact_id)!;
  const memberMaterials=(parsedIndex.materials??[]).filter((item:any)=>Number(item.member_position)===pos);
  const memberPreparedRaw=Array.isArray(parsedIndex.prepared_documents)?parsedIndex.prepared_documents.filter((d:any)=>Number(d.member_position)===pos):[];
  const subIndex=mode==='original'
   ?{format:'source-index-v1',materials:memberMaterials}
   :{format:'redacted-index-v2',materials:memberMaterials,...(memberPreparedRaw.length?{prepared_documents:memberPreparedRaw}:{})};
  const allUnits=preparationUnits(subIndex).map(unit=>({id:unit.id,title:unit.title,text:unit.pages.map(p=>documentBlocksToText(p.blocks)).join('\n\n'),document:{format:'redacted-structure-v1' as const,pages:unit.pages},source_refs:unit.source_refs??[]}));
  const fullPreparedDocs=filterAttachmentPreparedDocs(memberPreparedRaw.length?memberPreparedRaw:allUnits);
  const baseAtt:QuestionMaterialAttachment={
   id:mArt.id,
   sha256:mArt.sha256,
   content:String(mArt.content),
   source_names:Array.isArray(mEntry.source_names)?mEntry.source_names.map(String).filter(Boolean):[],
   attempt_id:null,
   ...(fullPreparedDocs?{prepared_documents:fullPreparedDocs}:{}),
  };
  attachments.push(baseAtt);

  if(mEntry.material_scope?.result?.format==='material-preparation-v2'){
   const visibleDocs=visiblePreparedDocuments(mEntry.material_scope.result,preparationUnits(subIndex));
   const visiblePreparedDocs=filterAttachmentPreparedDocs(visibleDocs);
   if(!visiblePreparedDocs)throw conflict(`组合包第 ${pos} 个成员在过滤隐藏文书后无可见正文，无法用于出题或作答`);
   const modelContent=renderPreparationDocuments(visibleDocs.filter(doc=>doc.text.trim()));
   const titles=visiblePreparedDocs.map(doc=>doc.title);
   visibleTitles.set(pos,titles);
   modelAttachments.push({...baseAtt,sha256:hash(modelContent),content:modelContent,source_names:titles,prepared_documents:visiblePreparedDocs});
  }else{
   const modelContent=allUnits.length?renderPreparationDocuments(allUnits):String(mArt.content);
   if(!modelContent.trim())throw conflict(`组合包第 ${pos} 个成员无可用正文`);
   modelAttachments.push({...baseAtt,sha256:hash(modelContent),content:modelContent,prepared_documents:fullPreparedDocs});
  }
 }

 const origin:QuestionMaterialOrigin={
  kind:'library_v1',
  material_mode:mode,
  ...(processingMode?{material_processing_mode:processingMode}:{}),
  bundle_id:String(rowBundleId),
  package_id:null,
  revision_id:null,
  redaction_id:null,
  snapshot_digest:String(row.snapshot_digest),
 };
 const bundleCtx=manifest.bundle?buildAuthoringMaterialBundleContext(manifest.bundle):undefined;
 // 历史 v4 的组合清单可能列出隐藏文书，按附件位置复用本次可见投影。
 for(const member of bundleCtx?.attachments??[]){
  const titles=visibleTitles.get(member.member_position);
  if(titles)member.document_titles=titles;
 }
 const extra=includeIndex?{snapshot_manifest:manifest,parsed_index:parsedIndex}:{};
 return{
  origin,
  attachments,
  model_attachments:modelAttachments,
  digest:String(row.snapshot_digest),
  ...(bundleCtx?{material_bundle:bundleCtx}:{}),
  ...extra,
 };
}

async function readLibraryMaterials(db:Db,workflowId:string,root:string,includeIndex=false):Promise<QuestionMaterialsWithIndex>{
 const started=performance.now();
 const row=(await db.query(`SELECT project_id,package_id,revision_id,redaction_id,material_mode,source_digest,snapshot_manifest,snapshot_digest,markdown_artifact_id,index_artifact_id,to_jsonb(q)->>'bundle_id' AS bundle_id,to_jsonb(q)->>'project_bundle_id' AS project_bundle_id FROM ai_distill.question_library_sources q WHERE workflow_id=$1`,[workflowId])).rows[0];
 if(!row)throw conflict('library_v1 题目缺少来源快照');
 const manifest=row.snapshot_manifest;
 const mode=row.material_mode==='original'?'original':'redacted';
 if(manifest?.version===4){
  return readBundleLibraryMaterials(db,workflowId,root,row,manifest,mode,started,includeIndex);
 }
 const markdownEntry=manifest?.material_markdown??manifest?.redacted_markdown,indexEntry=manifest?.material_index??manifest?.redacted_index;
 if(!manifest||typeof manifest!=='object'||Array.isArray(manifest)||![2,3].includes(manifest.version)||!manifest.origin||manifest.origin.kind!=='library_v1'||
   manifest.origin.package_id!==row.package_id||manifest.origin.revision_id!==row.revision_id||manifest.origin.redaction_id!==(row.redaction_id??null)||
   (manifest.origin.material_mode??'redacted')!==mode||markdownEntry?.artifact_id!==row.markdown_artifact_id||indexEntry?.artifact_id!==row.index_artifact_id||
   !Array.isArray(manifest.files)){
  throw conflict('library_v1 题目材料来源快照结构或摘要无效');
 }
 if(!validSha256(row.snapshot_digest)||hash(canonicalJson(manifest))!==row.snapshot_digest){
  throw conflict('library_v1 题目材料来源快照结构或摘要无效');
 }
 const artifacts=(await db.query(`SELECT id,kind,attempt_id,sha256,storage_path,size_bytes FROM ai_distill.artifacts
  WHERE workflow_id=$1 AND id=ANY($2::uuid[])`,[workflowId,[row.markdown_artifact_id,row.index_artifact_id]])).rows as SnapshotArtifact[];
 if(artifacts.length!==2)throw conflict('library_v1 题目正文或索引缺失');
 const markdown=artifacts.find(item=>item.id===row.markdown_artifact_id),index=artifacts.find(item=>item.id===row.index_artifact_id);
 const expectedMarkdownKind=mode==='original'?'source_markdown':'redacted_markdown',expectedIndexKind=mode==='original'?'source_index':'redacted_index';
 if(markdown?.kind!==expectedMarkdownKind||index?.kind!==expectedIndexKind||markdown.attempt_id!==null||index.attempt_id!==null){
  throw conflict('library_v1 题目正文或索引与来源快照不匹配');
 }
 if(!validSha256(markdown.sha256)||!validSha256(index.sha256)||markdownEntry.sha256!==markdown.sha256||indexEntry.sha256!==index.sha256){
  throw conflict('library_v1 题目正文或索引与来源快照不匹配');
 }
 const {missingIds,databaseBytes}=await hydrateArtifacts(db,workflowId,root,artifacts);
 if(typeof markdown.content!=='string'||typeof index.content!=='string')throw conflict('library_v1 题目正文或索引与来源快照不匹配');
 let parsedIndex:any;
 try{parsedIndex=JSON.parse(index.content);}catch{throw conflict('library_v1 题目材料索引格式无效');}
 let selectedPreparedDocs:AttachmentPreparedDocument[]|undefined;
 if(manifest.version===3){
  try{
   const docs=validateSelectedMaterialIndex(parsedIndex,markdown.content,false);
   if(!manifest.selection?.preparation_id||JSON.stringify(docs.map((d:any)=>d.source_document_id))!==JSON.stringify(manifest.selection.document_ids))throw new Error('selection mismatch');
   selectedPreparedDocs=filterAttachmentPreparedDocs(docs);
  }catch{throw conflict('选用材料快照缺失或损坏；不会恢复隐藏材料');}
 }else if(mode==='original'){
  if(parsedIndex?.format!=='source-index-v1'||!Array.isArray(parsedIndex.materials)||parsedIndex.materials.length!==manifest.files.length||
    parsedIndex.materials.some((item:any,index:number)=>{
     const file=manifest.files[index],document=item?.document;
     if(typeof item?.material_id!=='string'||item.material_id!==file?.material_id||typeof item.markdown!=='string'||!document||document.version!==1||!Array.isArray(document.pages))return true;
     const pageTexts:string[]=[];
     for(const page of document.pages){if(!Number.isSafeInteger(page.page)||typeof page.text!=='string'||!Array.isArray(page.structure)||documentBlocksToText(page.structure)!==page.text)return true;pageTexts.push(page.text);}
     const projected=pageTexts.filter(Boolean).join('\n\n');
     return projected!==item.markdown;
    }))throw conflict('library_v1 题目原文索引与正文不匹配');
  const projected=parsedIndex.materials.map((item:any,index:number)=>`# ${String(manifest.files[index]?.original_name??'')}\n\n${item.markdown}`).join('\n\n---\n\n');
  if(projected!==markdown.content)throw conflict('library_v1 题目原文索引投影与正文不匹配');
 }else if(parsedIndex?.format!=='redacted-index-v2'||!Array.isArray(parsedIndex.materials))throw conflict('library_v1 题目脱敏索引与正文不匹配');
 let processingMode:ReturnType<typeof resolveMaterialProcessingMode>|undefined;
 if(manifest.origin.material_processing_mode!==undefined){
  try{processingMode=resolveMaterialProcessingMode(manifest.origin);}catch{throw conflict('题目冻结的材料处理方式无效');}
  if(materialProcessingSourceMode(processingMode)!==mode)throw conflict('题目冻结的处理方式与正文来源不一致');
 }
 const origin:QuestionMaterialOrigin={kind:'library_v1',material_mode:mode,...(processingMode?{material_processing_mode:processingMode}:{}),package_id:String(row.package_id),revision_id:String(row.revision_id),redaction_id:row.redaction_id===null?null:String(row.redaction_id),snapshot_digest:String(row.snapshot_digest)};
 await Promise.all(artifacts.filter(artifact=>missingIds.includes(artifact.id)).map(artifact=>cacheSnapshot(root,workflowId,artifact)));
 logEvent('material.snapshot.read',{level:'info',component:'question_materials',workflow_id:workflowId,state:missingIds.length?'database_fallback':'local_snapshot',material_count:artifacts.length,input_bytes:databaseBytes,duration_ms:Math.round(performance.now()-started)});
 const rawPreparedDocs=selectedPreparedDocs??filterAttachmentPreparedDocs(parsedIndex.prepared_documents);
 const attachment:QuestionMaterialAttachment={id:markdown.id,sha256:markdown.sha256,content:markdown.content,source_names:manifest.files.map((file:any)=>String(file.original_name??'')).filter(Boolean),attempt_id:null,...(rawPreparedDocs?{prepared_documents:rawPreparedDocs}:{})};
 const prepared=manifest.material_scope?.result?.format==='material-preparation-v2'&&typeof manifest.material_scope.preparation_id==='string'
  ?{preparation_id:String(manifest.material_scope.preparation_id),result:manifest.material_scope.result as import('../shared/material-preparation-result').MaterialPreparationResult}:undefined;
 const extra=includeIndex?{snapshot_manifest:manifest,parsed_index:parsedIndex}:{};
 if(!prepared){
  if(manifest.version===3)return{origin,attachments:[attachment],digest:String(row.snapshot_digest),...extra};
  const docs=preparationUnits(parsedIndex).map(unit=>({id:unit.id,title:unit.title,text:unit.pages.map(p=>documentBlocksToText(p.blocks)).join('\n\n'),document:{format:'redacted-structure-v1' as const,pages:unit.pages},source_refs:unit.source_refs??[]}));
  if(!docs.length)return{origin,attachments:[attachment],digest:String(row.snapshot_digest),...extra};
  const content=renderPreparationDocuments(docs);
  const unitPreparedDocs=rawPreparedDocs??filterAttachmentPreparedDocs(docs);
  return{origin,attachments:[attachment],model_attachments:content.trim()?[{...attachment,content,sha256:hash(content),...(unitPreparedDocs?{prepared_documents:unitPreparedDocs}:{}) }]:[],digest:String(row.snapshot_digest),...extra};
 }
 const modelDocuments=visiblePreparedDocuments(prepared.result,preparationUnits(parsedIndex));
 const content=renderPreparationDocuments(modelDocuments);
 const visibleDocs=filterAttachmentPreparedDocs(modelDocuments);
 const modelAttachment:QuestionMaterialAttachment={...attachment,sha256:hash(content),content,prepared_documents:visibleDocs};
 return{origin,attachments:[attachment],model_attachments:[...(content.trim()?[modelAttachment]:[])],digest:String(row.snapshot_digest),material_scope:{preparation_id:prepared.preparation_id,result:visiblePreparationContext(prepared.result)},...extra};
}

export async function readQuestionMaterials(db:Db,workflowId:string,root=storageDirectory()):Promise<QuestionMaterials>{
 const row=(await db.query(`SELECT p.material_backend,EXISTS(SELECT 1 FROM ai_distill.question_library_sources s WHERE s.workflow_id=w.id) AS has_library_snapshot FROM ai_distill.workflows w
  JOIN ai_distill.projects p ON p.id=w.project_id AND p.deleted_at IS NULL WHERE w.id=$1 AND w.deleted_at IS NULL`,[workflowId])).rows[0];
 if(!row)throw new HTTPException(404,{message:'工作流不存在'});
 if(row.material_backend==='library_v1'||row.has_library_snapshot)return readLibraryMaterials(db,workflowId,root,false);
 if(row.material_backend!=='legacy')throw conflict('题目材料后端无效');
 return readLegacyMaterials(db,workflowId);
}

export async function readQuestionMaterialsWithIndex(db:Db,workflowId:string,root=storageDirectory()):Promise<QuestionMaterialsWithIndex>{
 const row=(await db.query(`SELECT p.material_backend,EXISTS(SELECT 1 FROM ai_distill.question_library_sources s WHERE s.workflow_id=w.id) AS has_library_snapshot FROM ai_distill.workflows w
  JOIN ai_distill.projects p ON p.id=w.project_id AND p.deleted_at IS NULL WHERE w.id=$1 AND w.deleted_at IS NULL`,[workflowId])).rows[0];
 if(!row)throw new HTTPException(404,{message:'工作流不存在'});
 if(row.material_backend==='library_v1'||row.has_library_snapshot)return readLibraryMaterials(db,workflowId,root,true);
 if(row.material_backend!=='legacy')throw conflict('题目材料后端无效');
 return readLegacyMaterials(db,workflowId);
}
