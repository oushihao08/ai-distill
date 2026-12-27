/**
 * 文件职责：创建、领取、取消和结束独立材料库任务，冻结任务输入/设置并校验租约。
 * 关键入口：`enqueueLibraryJob()` 冻结任务；`assertLibraryExtractionUsable()` 在派发和执行前检查提取完整性；`claimLibraryJob()` 在 worker 持有资源槽后领取；终态更新须匹配 lease_token。
 * 使用场景：材料库 routes 与现有 worker API/Agent/材料消费池；本模块不创建项目步骤或 step_attempt。
 */
import {notifyLocalBusinessCommit,supersedeForeignPending,releaseRolledBackRegistrations,forgetLocalRegistrations,registerLocalJob,localClaimSql,localQueueEnabled,localCancellationRequested,hasActiveLocalExecution,isTransientCommitFailure} from '../execution-queue/runtime';
import {projectStepExecution} from '../execution-queue/status';
import {createHash,randomUUID} from 'node:crypto';
import type {Pool,QueryConfig} from 'pg';
import {currentTaskSignal} from '../task-signal';
import {AsyncLocalStorage} from 'node:async_hooks';
import {HTTPException} from 'hono/http-exception';
import {canonicalJson} from '../../shared/workflow-config';
import {AGENT_TEXT_REDACTION_PROTOCOL} from '../../shared/agent-material-plan';
import type {CreateLibraryJobRequest,LibraryExecutionTarget,LibraryExecutorKind,LibraryJobKind} from '../../shared/material-library';
import {readLibraryProcessingSettings} from './settings';
import {resolveLibraryTemplate} from './templates';
import {isRegisteredAgentProvider,readAgentDefaults,validateAgentModelSettings} from '../agent';
import {resolveModelApiConfig} from '../llm-api';
import {validateWebAgentSettings} from '../../shared/web-agent';
import {readProjectMaterialProcessingMode,projectRedactionTemplate} from './processing-policy';
import {MINERU_OCR_VERSION} from '../materials/pdf-extraction/mineru-cli';
import {GLM_OCR_VERSION} from '../materials/pdf-extraction/glm-ocr';
import {mineruToken} from '../materials/pdf-extraction/mineru-credentials';
import {availableOcrPoolProviders,readActiveOcrProvider} from '../materials/pdf-extraction/ocr-pool';

const conflict=(message:string)=>new HTTPException(409,{message});
const hash=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const LIBRARY_JOB_LEASE_MS=120_000;
export const LIBRARY_JOB_HEARTBEAT_MS=15_000;
// 外部提取按需逐文件执行：每份最多30分钟，整包累计但不超过24小时。
export const LIBRARY_EXTERNAL_EXTRACTION_FILE_TIMEOUT_MS=30*60*1000;
export const LIBRARY_EXTERNAL_EXTRACTION_MAX_TIMEOUT_MS=24*60*60*1000;
export function libraryExternalExtractionTimeoutMs(fileCount:number){
 const count=Math.max(1,Math.min(100,Math.floor(fileCount)||1));
 return Math.min(LIBRARY_EXTERNAL_EXTRACTION_MAX_TIMEOUT_MS,count*LIBRARY_EXTERNAL_EXTRACTION_FILE_TIMEOUT_MS);
}

/** 检查文件/正文可处理性；整包至少含一份非空正文即放行，单份纯图/空白附件保留 empty_page 提示而不连坐整包，整包全空则在调用前拒绝。 */
export function assertLibraryExtractionUsable(documents:Array<{issues:unknown;page_count?:number;pages?:Array<{text:string}>}>){
 const withPages=documents.filter(document=>document.pages!==undefined);
 if(!documents.length||documents.some(document=>!Array.isArray(document.issues)||
  (document.page_count!==undefined&&(!Number.isInteger(document.page_count)||document.page_count<1))||
  (document.pages!==undefined&&!document.pages.length))||
  (withPages.length>0&&withPages.every(document=>document.pages!.every(page=>!page.text.trim())))){
  throw Object.assign(conflict('提取结果缺少有效文件、页数或正文，请先完成文本识别再执行脱敏'),{reason_code:'library_extraction_not_usable'});
 }
}

export async function hasLibraryQueueWork(pool:Pool,executor:LibraryExecutorKind,target:LibraryExecutionTarget){
 const schema=await pool.query("SELECT to_regclass('ai_distill.library_jobs') IS NOT NULL AS available");
 if(schema.rows[0]?.available!==true)return false;
 const result=await pool.query(`SELECT EXISTS(
  SELECT 1 FROM ai_distill.library_jobs
  WHERE executor_kind=$1 AND execution_target=$2 AND (status='queued' OR (status='running' AND lease_expires_at<now()))
 ) AS pending`,[executor,target]);
 return result.rows[0]?.pending===true;
}

export function validateLibraryJobRequest(value:unknown):CreateLibraryJobRequest{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new HTTPException(400,{message:'材料处理任务参数无效'});
 const body=value as Record<string,unknown>,allowed=['kind','request_key','execution_target','pdf_provider','extraction_job_id','previous_job_id','template_id','project_id','agent_settings','api_settings','web_settings','execution_timeout_ms','no_timeout'];
 if(Object.keys(body).some(key=>!allowed.includes(key))||!['intake','extract','redact'].includes(String(body.kind))||typeof body.request_key!=='string'||!uuidPattern.test(body.request_key)||!['local','server'].includes(String(body.execution_target)))throw new HTTPException(400,{message:'材料处理任务参数无效'});
 if(body.no_timeout!==undefined&&typeof body.no_timeout!=='boolean')throw new HTTPException(400,{message:'no_timeout 须为布尔值'});
 if(body.no_timeout===true&&body.execution_timeout_ms!==undefined&&body.execution_timeout_ms!==null&&body.execution_timeout_ms!==0)throw new HTTPException(400,{message:'no_timeout=true 不能与正数 execution_timeout_ms 同时指定'});
 let executionTimeoutMs:number|undefined;
 if(body.no_timeout===true||body.execution_timeout_ms===0||body.execution_timeout_ms===null){
  executionTimeoutMs=0;
 }else if(body.execution_timeout_ms!==undefined){
  if(typeof body.execution_timeout_ms!=='number'||!Number.isSafeInteger(body.execution_timeout_ms)||body.execution_timeout_ms<1000||body.execution_timeout_ms>2147483647)throw new HTTPException(400,{message:'材料处理执行时限须为 0（不超时）或 1000 至 2147483647 毫秒'});
  executionTimeoutMs=body.execution_timeout_ms;
 }
 if(body.kind==='redact'&&(typeof body.extraction_job_id!=='string'||!uuidPattern.test(body.extraction_job_id)))throw new HTTPException(400,{message:'脱敏任务必须明确指定成功的文本提取任务'});
 if(body.kind!=='redact'&&body.extraction_job_id!==undefined)throw new HTTPException(400,{message:'仅脱敏任务可以指定文本提取任务'});
 if(body.pdf_provider!==undefined&&(body.kind!=='extract'||!['mineru-api','mineru-cli','glm-ocr'].includes(String(body.pdf_provider))))throw new HTTPException(400,{message:'仅提取任务可指定支持的PDF OCR provider'});
 if(body.previous_job_id!==undefined&&(typeof body.previous_job_id!=='string'||!uuidPattern.test(body.previous_job_id)))throw new HTTPException(400,{message:'重试来源任务 ID 无效'});
 if(body.template_id!==undefined&&(body.kind!=='redact'||typeof body.template_id!=='string'||! /^[a-z][a-z0-9_-]{0,47}$/.test(body.template_id)))throw new HTTPException(400,{message:'仅脱敏任务可指定有效模板'});
 if(body.project_id!==undefined&&(typeof body.project_id!=='string'||!uuidPattern.test(body.project_id)))throw new HTTPException(400,{message:'材料处理期次标识无效'});
 if(body.api_settings!==undefined&&(body.kind!=='redact'||body.agent_settings!==undefined))throw new HTTPException(400,{message:'API设置仅用于脱敏且不能同时指定Agent设置'});
 let apiSettings:CreateLibraryJobRequest['api_settings'];
 if(body.api_settings!==undefined){try{apiSettings=resolveModelApiConfig(body.api_settings);}catch(error){throw new HTTPException(400,{message:'脱敏API模型配置无效',cause:error});}}
 let agentSettings:CreateLibraryJobRequest['agent_settings'];
 if(body.agent_settings!==undefined){
  if(body.kind!=='redact'||!body.agent_settings||typeof body.agent_settings!=='object'||Array.isArray(body.agent_settings)||Object.keys(body.agent_settings).some(key=>!['model','reasoning_effort'].includes(key)))throw new HTTPException(400,{message:'仅化名脱敏任务可指定本次Agent模型设置'});
  agentSettings=validateAgentModelSettings(body.agent_settings);
 }
 let webSettings:CreateLibraryJobRequest['web_settings'];
 if(body.web_settings!==undefined){
  if(body.kind!=='redact'||body.agent_settings!==undefined||body.api_settings!==undefined)throw new HTTPException(400,{message:'网页设置仅用于脱敏离线作业台，且不能与Agent/API设置同时指定'});
  try{webSettings=validateWebAgentSettings(body.web_settings);}catch(error){throw new HTTPException(400,{message:error instanceof Error?error.message:'网页Agent设置无效'});}
  if(webSettings.mode!=='offline')throw new HTTPException(400,{message:'脱敏不支持自动网页Agent，仅支持离线作业台（mode=offline）'});
  if(body.execution_target!=='local')throw new HTTPException(409,{message:'离线作业台脱敏只能在本机执行'});
 }
 return{...(apiSettings?{api_settings:apiSettings}:{}),...(agentSettings?{agent_settings:agentSettings}:{}),...(webSettings?{web_settings:webSettings}:{}),...(executionTimeoutMs!==undefined?{execution_timeout_ms:executionTimeoutMs}:{}),...(typeof body.project_id==='string'?{project_id:body.project_id}:{}),...(typeof body.template_id==='string'?{template_id:body.template_id}:{}),...(typeof body.pdf_provider==='string'?{pdf_provider:body.pdf_provider as CreateLibraryJobRequest['pdf_provider']}:{}),kind:body.kind as LibraryJobKind,request_key:body.request_key,execution_target:body.execution_target as LibraryExecutionTarget,...(typeof body.extraction_job_id==='string'?{extraction_job_id:body.extraction_job_id}:{}),...(typeof body.previous_job_id==='string'?{previous_job_id:body.previous_job_id}:{})};
}

export function chooseLibraryExecutor(kind:LibraryJobKind,files:Array<{format:string;redaction_mode?:'model'|'declared_redacted'}>,settings:{provider?:string}|null,target:LibraryExecutionTarget='local'):LibraryExecutorKind{
 if(kind==='intake')return'internal';
 if(kind==='extract')return files.some(file=>['pdf','docx','png','jpg','jpeg'].includes(file.format))?'api':'internal';
 if(isRegisteredAgentProvider(settings?.provider)){
  if(target==='server')throw new HTTPException(409,{message:'Agent 脱敏只能在本机执行'});
  return'agent';
 }
 if(settings?.provider==='api')return'api';
 if(settings?.provider==='web'&&kind==='redact'&&(settings as {web?:{mode?:string}}).web?.mode==='offline'){
  if(target==='server')throw new HTTPException(409,{message:'离线作业台脱敏只能在本机执行'});
  return'web';
 }
 throw new HTTPException(409,{message:'材料库脱敏仅支持Agent或API化名，旧字段映射执行已删除'});
}

type LibraryFileRow={id:string;blob_id:string;original_name:string;position:number;redaction_mode:'model'|'declared_redacted';sha256:string;size_bytes:string|number;content_type:string;storage_target:'local'|'server';storage_path:string};
function fileFormat(name:string){return name.split('.').at(-1)?.toLowerCase()??'';}

/** 创建任务时包锁先于版本锁，与归档/上传保持一致；同 request_key 重放优先返回原冻结任务。 */
export async function enqueueLibraryJob(pool:Pool,packageId:string,revisionId:string,value:unknown,storageRoot?:string,batchJobId?:string){
 const request=validateLibraryJobRequest(value),db=await pool.connect();
 try{
  await db.query('BEGIN');
  const pkg=(await db.query('SELECT id,processing_settings,deleted_at,bundle_id FROM ai_distill.library_packages WHERE id=$1 FOR UPDATE',[packageId])).rows[0];
  if(!pkg||pkg.deleted_at)throw new HTTPException(404,{message:'材料包不存在'});
  if(pkg.bundle_id&&request.kind!=='redact')throw conflict('组合包已冻结原文，只能整包化名；整理使用独立整理入口');
  if(request.web_settings && request.web_settings.task!=='redact-'+revisionId.toLowerCase()){
   throw conflict('离线化名任务键必须绑定本材料包原文版本');
  }
  const revision=(await db.query(`SELECT id,package_id,state,manifest_sha256,file_count,source_info->'files' AS bundle_files FROM ai_distill.library_revisions WHERE id=$1 AND package_id=$2 FOR UPDATE`,[revisionId,packageId])).rows[0];
  if(!revision)throw new HTTPException(404,{message:'材料文件集合不存在'});
  const files=(await db.query(`SELECT f.id,f.blob_id,f.original_name,f.position,f.redaction_mode,b.sha256,b.size_bytes,b.content_type,b.storage_target,b.storage_path
   FROM ai_distill.library_files f JOIN ai_distill.library_blobs b ON b.id=f.blob_id WHERE f.revision_id=$1 ORDER BY f.position`,[revisionId])).rows as LibraryFileRow[];
  if(files.length!==Number(revision.file_count))throw conflict('材料文件集合清单不完整');
  if(files.some(file=>file.storage_target!==request.execution_target))throw conflict('所选执行位置无法读取文件集合中的全部原件');
  const intent={version:1,...(request.api_settings?{api_settings:request.api_settings}:{}),...(request.web_settings?{web_settings:request.web_settings}:{}),...(request.agent_settings?{agent_settings:request.agent_settings}:{}),...(request.project_id?{project_id:request.project_id}:{}),...(request.template_id?{template_id:request.template_id}:{}),...(request.pdf_provider?{pdf_provider:request.pdf_provider}:{}),kind:request.kind,revision_id:revisionId,execution_target:request.execution_target,...(request.extraction_job_id?{extraction_job_id:request.extraction_job_id}:{}),...(request.previous_job_id?{previous_job_id:request.previous_job_id}:{})};
  const requestDigest=hash(intent);
  const previousRequest=(await db.query('SELECT id,input_snapshot FROM ai_distill.library_jobs WHERE package_id=$1 AND request_key=$2',[packageId,request.request_key])).rows[0];
  if(previousRequest){
   if(previousRequest.input_snapshot?.request_digest!==requestDigest)throw conflict('同一任务请求标识对应不同输入');
   await db.query('COMMIT');forgetLocalRegistrations(db);return{id:previousRequest.id,reused:true};
  }
  // 同版原件已成功提取时直接返回既有身份；模型、provider、配置或请求键变化不要求重提取。
  if(request.kind==='extract'&&!request.previous_job_id&&files.length){
   const completed=(await db.query(`SELECT j.id FROM ai_distill.library_jobs j
    WHERE j.revision_id=$1 AND j.kind='extract' AND j.status='succeeded'
     AND ai_distill.is_document_extraction(j.id)
     AND (SELECT count(*) FROM ai_distill.library_documents d WHERE d.extraction_job_id=j.id AND d.revision_id=$1)=$2
     AND NOT EXISTS(SELECT 1 FROM ai_distill.library_files f JOIN ai_distill.library_blobs b ON b.id=f.blob_id
      WHERE f.revision_id=$1 AND NOT EXISTS(SELECT 1 FROM ai_distill.library_documents d
       WHERE d.extraction_job_id=j.id AND d.file_id=f.id AND d.source_sha256=b.sha256))
    ORDER BY j.finished_at DESC,j.id DESC LIMIT 1`,[revisionId,files.length])).rows[0];
   if(completed){await db.query('COMMIT');forgetLocalRegistrations(db);return{id:completed.id,reused:true};}
  }
  const settings=(await readLibraryProcessingSettings(db,storageRoot)).processing_settings as Record<string,any>;
  const projectMode=request.project_id?await readProjectMaterialProcessingMode(db,request.project_id):undefined;
  if(request.execution_timeout_ms!==undefined){
   settings.execution={...settings.execution,task_timeout_ms:request.execution_timeout_ms};
  }else if(request.kind==='extract'&&files.some(file=>['pdf','docx','png','jpg','jpeg'].includes(fileFormat(file.original_name)))){
   const count=files.filter(file=>['pdf','docx','png','jpg','jpeg'].includes(fileFormat(file.original_name))).length;
   settings.execution={...settings.execution,task_timeout_ms:Math.max(Number(settings.execution?.task_timeout_ms)||1200000,libraryExternalExtractionTimeoutMs(count))};
  }
  const template=request.kind==='redact'?resolveLibraryTemplate(settings,projectMode?projectRedactionTemplate(projectMode,request.template_id):request.template_id):undefined;
  // 请求重放已在上方返回；此处只拒绝新建旧流程，不改写历史任务快照。
  if(template&&template.workflow!=='codex_plan')throw conflict('字段映射脱敏已退役，请选择Agent化名模板');
  if(request.kind==='redact'&&!request.previous_job_id){
   const completed=(await db.query(`SELECT j.id FROM ai_distill.library_redactions r
    JOIN ai_distill.library_jobs j ON j.id=r.redaction_job_id AND j.status='succeeded'
    WHERE r.revision_id=$1 AND r.validation_report->>'usable_for_question'='true'
     ${batchJobId||pkg.bundle_id?'AND r.extraction_job_id=$2':''}
     AND r.validation_report->>'material_processing_mode'='aliases'
     AND (j.result_summary->'latest_program_validation'->>'valid') IS DISTINCT FROM 'false'
     AND EXISTS(SELECT 1 FROM ai_distill.library_jobs e WHERE e.id=$2 AND e.revision_id=$1 AND e.kind='extract' AND e.status='succeeded')
    ORDER BY r.created_at DESC LIMIT 1`,[revisionId,request.extraction_job_id])).rows[0];
   if(completed){await db.query('COMMIT');forgetLocalRegistrations(db);return{id:completed.id,reused:true};}
  }
  if(template?.workflow==='codex_plan'){
   // 所有项目共用材料库的脱敏模型；仅旧API配置缺少Agent模型时回退通用默认。
   const agentSettings=request.api_settings||request.web_settings?undefined:request.agent_settings??(isRegisteredAgentProvider(settings.redaction?.provider)
    ?validateAgentModelSettings({model:settings.redaction.model,reasoning_effort:settings.redaction.reasoning_effort})
    :await readAgentDefaults(db));
   settings.redaction=request.api_settings?{provider:'api',api:request.api_settings,prompt:template.redaction.prompt}:request.web_settings?{provider:'web',web:request.web_settings,prompt:template.redaction.prompt}:{...template.redaction,...agentSettings};
   if(request.web_settings&&!localQueueEnabled())throw conflict('离线作业台需要启用本机独立队列（EXECUTION_QUEUE_MODE=local）');
  }
  const executor=chooseLibraryExecutor(request.kind,files.map(file=>({format:fileFormat(file.original_name),redaction_mode:file.redaction_mode})),settings.redaction,request.execution_target);
  const explicitProvider=request.pdf_provider!==undefined;
  const pdfProvider=request.pdf_provider??(process.env.PDF_EXTRACTION_PROVIDER==='mineru-cli'?'mineru-cli':readActiveOcrProvider(storageRoot,process.env));
  if(request.previous_job_id){
   const retry=(await db.query("SELECT id,input_snapshot FROM ai_distill.library_jobs WHERE id=$1 AND package_id=$2 AND revision_id=$3 AND kind=$4 AND (status IN ('failed','cancelled') OR (kind='redact' AND status='succeeded')) FOR UPDATE",[request.previous_job_id,packageId,revisionId,request.kind])).rows[0];
   if(!retry)throw conflict('重试来源必须是同包、同文件集合、同类型且已失败或取消的任务');
   if(request.kind==='redact'&&retry.input_snapshot?.extraction_job_id!==request.extraction_job_id)throw conflict('脱敏续作必须使用同一文本提取任务');
  }
  if(request.kind==='intake'&&revision.state!=='pending')throw conflict('只有待入库核验的文件集合可以入库');
  if(request.kind!=='intake'&&revision.state!=='ready')throw conflict('请先完成材料入库核验');
  let fileSnapshot:Record<string,unknown>[];
  if(request.kind==='redact'){
   const extraction=(await db.query("SELECT id,status,input_digest FROM ai_distill.library_jobs WHERE id=$1 AND package_id=$2 AND revision_id=$3 AND kind='extract'",[request.extraction_job_id,packageId,revisionId])).rows[0];
   if(!extraction||extraction.status!=='succeeded')throw conflict('脱敏必须使用同文件集合中的成功文本提取任务');
   const documents=(await db.query(`SELECT d.id AS document_id,d.file_id,d.document_blob_id,d.source_sha256,d.text_sha256,d.page_count,d.issues,b.sha256 AS document_sha256,
     f.original_name,f.position,f.redaction_mode
    FROM ai_distill.library_documents d JOIN ai_distill.library_blobs b ON b.id=d.document_blob_id JOIN ai_distill.library_files f ON f.id=d.file_id AND f.revision_id=d.revision_id
    WHERE d.extraction_job_id=$1 AND d.revision_id=$2 ORDER BY f.position`,[request.extraction_job_id,revisionId])).rows;
   if(documents.length!==files.length||files.some(file=>!documents.some(doc=>doc.file_id===file.id&&doc.source_sha256===file.sha256)))throw conflict('该提取任务没有覆盖此文件集合的全部原件');
   assertLibraryExtractionUsable(documents);
   fileSnapshot=documents.map(document=>({document_id:document.document_id,file_id:document.file_id,document_blob_id:document.document_blob_id,original_name:document.original_name,position:document.position,redaction_mode:document.redaction_mode,source_sha256:document.source_sha256,document_sha256:document.document_sha256,text_sha256:document.text_sha256,page_count:document.page_count,issues:document.issues}));
  }else{
   fileSnapshot=files.map(file=>({file_id:file.id,blob_id:file.blob_id,original_name:file.original_name,position:file.position,source_sha256:file.sha256,size_bytes:Number(file.size_bytes),content_type:file.content_type,storage_path:file.storage_path,redaction_mode:file.redaction_mode,format:fileFormat(file.original_name)}));
  }
  const bundlePositions = pkg.bundle_id ? revision.bundle_files.map((file:{member_position:number}) => file.member_position) : undefined;
  const inputSnapshot={...intent,...(bundlePositions ? {bundle_positions:bundlePositions} : {}),...(projectMode?{material_processing_mode:projectMode}:{}),manifest_sha256:revision.manifest_sha256,request_digest:requestDigest,files:fileSnapshot};
  if(request.kind==='extract'&&executor==='api'&&!['mineru-api','mineru-cli','glm-ocr'].includes(pdfProvider))throw conflict('当前文本提取供应商不支持');
  if(request.kind==='extract'&&executor==='api'){
   const ready=explicitProvider
    ?(pdfProvider==='glm-ocr'?Boolean(process.env.ZHIPU_API_KEY?.trim()):Boolean(mineruToken()))
    :(pdfProvider==='mineru-cli'?Boolean(mineruToken()):availableOcrPoolProviders(process.env).length>0);
   if(!ready)throw conflict(pdfProvider==='glm-ocr'?'GLM-OCR文本提取服务未配置':'MinerU文本提取服务未配置');
  }
  const hasImages=files.some(file=>/\.(?:png|jpe?g)$/i.test(String(file.original_name)));
  const ocrVersion=pdfProvider==='glm-ocr'?GLM_OCR_VERSION:MINERU_OCR_VERSION;
  const inputDigest=hash(inputSnapshot),configSnapshot={version:1,settings,...(template?{redaction_template:template}:{}),...(request.kind==='extract'?{pdf_provider:pdfProvider,...(explicitProvider?{pdf_provider_explicit:true}:{}),pdf_ocr_version:ocrVersion,...(hasImages?{image_ocr_version:ocrVersion}:{})}:{}),...(request.kind==='redact'?{extraction_job_id:request.extraction_job_id,text_protocol:AGENT_TEXT_REDACTION_PROTOCOL}:{})},configDigest=hash(configSnapshot),id=batchJobId??randomUUID();
  await supersedeForeignPending(db,{kind:'library',id:revisionId,jobKind:request.kind},request.execution_target);
  const active=(await db.query("SELECT id FROM ai_distill.library_jobs WHERE revision_id=$1 AND kind<>'prepare' AND status IN ('queued','running') LIMIT 1",[revisionId])).rows[0];
  if(active)throw conflict('该文件集合已有活动任务，请等待完成或取消后重试');
  const result=await db.query(`INSERT INTO ai_distill.library_jobs(id,package_id,revision_id,kind,status,request_key,previous_job_id,input_digest,input_snapshot,config_digest,config_snapshot,executor_kind,execution_target)
   VALUES($1,$2,$3,$4,'queued',$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11,$12) RETURNING id,status,kind,executor_kind,execution_target,created_at`,[id,packageId,revisionId,request.kind,request.request_key,request.previous_job_id??null,inputDigest,JSON.stringify(inputSnapshot),configDigest,JSON.stringify(configSnapshot),executor,request.execution_target]);
  await registerLocalJob(db,id,'library',executor,`library:${request.kind}`);
  await db.query('COMMIT');forgetLocalRegistrations(db);return{...result.rows[0],reused:false};
 }catch(error){try{await db.query('ROLLBACK');await releaseRolledBackRegistrations(db);}catch(rollbackError){throw new AggregateError([error,rollbackError],'材料任务入队失败且回滚状态不确定');}throw error;}finally{db.release();}
}

/** 详情与历史列表共用只读执行投影；整组一次读取归属，不逐条增加SQL。 */
export async function projectLibraryJobExecutions<T extends {id:string;status:string}>(pool:Pool,jobs:T[]){
 const ids=jobs.filter(job=>['queued','running'].includes(job.status)).map(job=>job.id);
 if(!localQueueEnabled()||!ids.length)return jobs;
 const owners=(await pool.query('SELECT job_id,executor_id,generation FROM ai_distill.execution_dispatches WHERE job_id=ANY($1::uuid[])',[ids])).rows;
 const byId=new Map(owners.map(owner=>[owner.job_id,owner]));
 return jobs.map(job=>{
  if(!['queued','running'].includes(job.status))return job;
  const owner=byId.get(job.id),execution=projectStepExecution({id:job.id,status:job.status,executor_id:owner?.executor_id??null,generation:owner?.generation??null});
  return{...job,...(execution?{execution}:{})};
 });
}

export async function readLibraryJob(pool:Pool,id:string){
 const local=localQueueEnabled();
 const row=(await pool.query(`SELECT j.id,j.package_id,j.revision_id,j.kind,j.status,j.origin,j.executor_kind,j.execution_target,j.progress,j.result_summary,j.error_code,j.error_message,j.previous_job_id,j.cancel_requested_at,
  j.input_snapshot->>'extraction_job_id' AS extraction_job_id,j.input_snapshot->>'material_processing_mode' AS material_processing_mode,j.config_snapshot->'redaction_template'->>'id' AS redaction_template_id,j.created_at,j.started_at,j.finished_at
  ${local?',d.executor_id,d.generation':''}
  FROM ai_distill.library_jobs j ${local?'LEFT JOIN ai_distill.execution_dispatches d ON d.job_id=j.id AND d.job_kind=\'library\'':''} WHERE j.id=$1`,[id])).rows[0];
 if(!row)throw new HTTPException(404,{message:'材料处理任务不存在'});
 if(!local)return row;
 const {executor_id:_executor_id,generation:_generation,...job}=row;
 if(!['queued','running'].includes(row.status))return job;
 const execution=projectStepExecution({id:row.id,status:row.status,executor_id:row.executor_id??null,generation:row.generation??null});
 return{...job,...(execution?{execution}:{})};
}

export async function cancelLibraryJob(pool:Pool,id:string){
 const db=await pool.connect();
 try{
  await db.query('BEGIN');
  const job=(await db.query('SELECT id,status FROM ai_distill.library_jobs WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(!job)throw new HTTPException(404,{message:'材料处理任务不存在'});
  if(job.status==='queued')await db.query("UPDATE ai_distill.library_jobs SET status='cancelled',finished_at=now(),result_summary=COALESCE(result_summary,'{}'::jsonb)||jsonb_build_object('execution_stop',jsonb_build_object('reason_code','user_cancelled','observed_at',now())) WHERE id=$1 AND status='queued'",[id]);
  else if(job.status==='running')await db.query("UPDATE ai_distill.library_jobs SET cancel_requested_at=COALESCE(cancel_requested_at,now()),result_summary=COALESCE(result_summary,'{}'::jsonb)||jsonb_build_object('execution_stop',jsonb_build_object('reason_code','user_cancelled','observed_at',COALESCE(cancel_requested_at,now()))) WHERE id=$1 AND status='running'",[id]);
  await db.query('COMMIT');forgetLocalRegistrations(db);return readLibraryJob(pool,id);
 }catch(error){try{await db.query('ROLLBACK');await releaseRolledBackRegistrations(db);}catch(rollbackError){throw new AggregateError([error,rollbackError],'材料任务取消失败且回滚状态不确定');}throw error;}finally{db.release();}
}

/** 只由已经取得对应 worker 槽位的消费者调用；失租旧任务终结，不重新排回队列。 */
export async function claimLibraryJob(pool:Pool,executor:LibraryExecutorKind,target:LibraryExecutionTarget,onlyJobId?:string){
 const schema=await pool.query("SELECT to_regclass('ai_distill.library_jobs') IS NOT NULL AS available");
 if(schema.rows[0]?.available!==true)return null;
 const db=await pool.connect();
 try{
  await db.query('BEGIN');
  const values=onlyJobId?[executor,target,onlyJobId]:[executor,target];
  await db.query("UPDATE ai_distill.library_jobs SET status='failed',error_code='worker_interrupted',error_message='执行进程租约过期，可创建新尝试',finished_at=now(),lease_token=NULL,lease_expires_at=NULL,heartbeat_at=NULL WHERE executor_kind=$1 AND execution_target=$2 AND status='running' AND lease_expires_at<now()"+localClaimSql('library_jobs',true)+(onlyJobId?' AND id=$3::uuid':''),values);
  const job=(await db.query(`SELECT j.*,p.name AS package_name FROM ai_distill.library_jobs j LEFT JOIN ai_distill.library_packages p ON p.id=j.package_id
   WHERE j.executor_kind=$1 AND j.execution_target=$2 AND ${localQueueEnabled()?"j.status IN ('queued','running')":"j.status='queued'"} ${localClaimSql('j')} AND ((j.package_id IS NOT NULL AND p.id IS NOT NULL AND p.deleted_at IS NULL) OR (j.package_id IS NULL AND j.input_snapshot ? 'atomic_import')) ${onlyJobId?'AND j.id=$3::uuid':''}
   ORDER BY j.created_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1`,values)).rows[0];
  if(!job){await db.query('COMMIT');forgetLocalRegistrations(db);return null;}
  const externalFiles=job.kind==='extract'&&Array.isArray(job.input_snapshot?.files)?job.input_snapshot.files.filter((file:Record<string,unknown>)=>['pdf','docx','png','jpg','jpeg'].includes(fileFormat(String(file.original_name??'')))):[];
  const externalExtraction=externalFiles.length>0;
  const ceiling=externalExtraction?libraryExternalExtractionTimeoutMs(externalFiles.length):1800000;
  const rawConfiguredTimeout=job.config_snapshot?.settings?.execution?.task_timeout_ms;
  const isUnlimitedJob=rawConfiguredTimeout===0||rawConfiguredTimeout===null;
  const configuredTimeout=isUnlimitedJob?0:(Number(rawConfiguredTimeout)||1200000);
  const timeout=isUnlimitedJob?0:Math.max(1,(job.kind==='redact'||job.kind==='prepare')?configuredTimeout:Math.min(ceiling,configuredTimeout)),leaseToken=randomUUID();
  const claimed=await db.query(`UPDATE ai_distill.library_jobs SET status='running',lease_token=$2,started_at=now(),deadline_at=CASE WHEN status='running' THEN deadline_at WHEN $3::bigint=0 THEN '9999-12-31T23:59:59.000Z'::timestamptz ELSE now()+($3::text||' milliseconds')::interval END,heartbeat_at=now(),lease_expires_at=now()+($4::text||' milliseconds')::interval,error_code=NULL,error_message=NULL
   WHERE id=$1 AND ${localQueueEnabled()?"status IN ('queued','running')":"status='queued'"} RETURNING *`,[job.id,leaseToken,timeout,LIBRARY_JOB_LEASE_MS]);
  if(!claimed.rowCount)throw conflict('材料任务已由其他 worker 领取');
  await db.query('COMMIT');forgetLocalRegistrations(db);return claimed.rows[0];
 }catch(error){try{await db.query('ROLLBACK');await releaseRolledBackRegistrations(db);}catch(rollbackError){throw new AggregateError([error,rollbackError],'材料任务领取失败且回滚状态不确定');}throw error;}finally{db.release();}
}

export async function heartbeatLibraryJob(pool:Pool,jobId:string,leaseToken:string,progress?:Record<string,unknown>){
 // 查询卡住时驱动会以错误释放该连接；runner只在确认写入成功后延长本地租约。
 const query:QueryConfig&{query_timeout:number}={text:`UPDATE ai_distill.library_jobs SET heartbeat_at=now(),lease_expires_at=now()+($3::text||' milliseconds')::interval,progress=COALESCE($4::jsonb,progress)
  WHERE id=$1 AND lease_token=$2 AND status='running' AND cancel_requested_at IS NULL AND deadline_at>now() RETURNING id`,values:[jobId,leaseToken,LIBRARY_JOB_LEASE_MS,progress?JSON.stringify(progress):null],query_timeout:10_000};
 const result=await pool.query(query);
 return result.rowCount===1;
}

const atomicPublicationConstraints=[
 ['library_job_success_complete','atomic_job_success_incomplete'],
] as const;
/** 原子导入在COMMIT前逐条结算延迟约束，保留完整性检查并返回可定位的安全原因码。 */
export async function validateAtomicPublicationConstraints(db:Pick<import('pg').PoolClient,'query'>,jobId?:string){
 if(jobId){
  const state=(await db.query(`SELECT j.status,j.package_id,j.revision_id,r.state,r.file_count AS expected_file_count,p.current_revision_id,
   (SELECT count(*)::int FROM ai_distill.library_files f WHERE f.revision_id=r.id) AS actual_file_count,
   (SELECT count(*)::int FROM ai_distill.library_documents d WHERE d.revision_id=r.id AND d.extraction_job_id=j.id) AS document_count
   FROM ai_distill.library_jobs j LEFT JOIN ai_distill.library_revisions r ON r.id=j.revision_id LEFT JOIN ai_distill.library_packages p ON p.id=j.package_id WHERE j.id=$1`,[jobId])).rows[0];
  const reason=!state?'atomic_final_state_missing':state.status!=='succeeded'?'atomic_final_job_not_succeeded':!state.package_id||!state.revision_id?'atomic_final_identity_missing':state.state!=='ready'?'atomic_final_revision_not_ready':state.current_revision_id!==state.revision_id?'atomic_final_package_revision_mismatch':Number(state.expected_file_count)!==Number(state.actual_file_count)?'atomic_final_file_count_mismatch':Number(state.expected_file_count)!==Number(state.document_count)?'atomic_final_document_count_mismatch':undefined;
  if(reason)throw Object.assign(new Error('原子入库最终状态不完整'),{reason_code:reason});
  const exact=(await db.query(`SELECT EXISTS(SELECT 1 FROM ai_distill.library_revisions r
   JOIN ai_distill.library_jobs j ON j.revision_id=r.id AND j.kind='extract' AND j.status='succeeded'
   WHERE r.package_id=$1 AND r.state='ready' AND r.file_count>0
    AND (SELECT count(*) FROM ai_distill.library_documents d WHERE d.revision_id=r.id AND d.extraction_job_id=j.id)=r.file_count) AS valid`,[state.package_id])).rows[0]?.valid;
  if(exact!==true)throw Object.assign(new Error('原子入库最终关联不完整'),{reason_code:'atomic_final_package_relation_mismatch'});
 }
 for(const [constraint,reasonCode] of atomicPublicationConstraints){
  try{await db.query(`SET CONSTRAINTS ai_distill.${constraint} IMMEDIATE`);}
  catch(error){throw Object.assign(new Error('原子入库完整性检查未通过',{cause:error}),{reason_code:reasonCode});}
 }
}

// 发布事务取得任务行锁后，独占提交权；通知所属 runner 停止竞争同一行的租约心跳。
const publicationLockContext=new AsyncLocalStorage<{jobId:string;onLocked:()=>void}>();
export function withLibraryPublicationLock<T>(jobId:string,onLocked:()=>void,run:()=>Promise<T>){
 return publicationLockContext.run({jobId,onLocked},run);
}

async function retryTransientDb<T>(action:()=>Promise<T>,signal?:AbortSignal):Promise<T>{
 for(let attempt=1;;attempt++){
  signal?.throwIfAborted();
  try{return await action();}
  catch(error){
   if(signal?.aborted||attempt>=3||!isTransientCommitFailure(error))throw error;
   await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>{cleanup();resolve();},attempt*500);
    const onAbort=()=>{cleanup();reject(signal?.reason??new Error('本机任务已取消'));};
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);};
    signal?.addEventListener('abort',onAbort,{once:true});
   });
  }
 }
}

export async function finishLibraryJob(pool:Pool,jobId:string,leaseToken:string,resultSummary:Record<string,unknown>,publish:(db:import('pg').PoolClient)=>Promise<void>){
 const signal=currentTaskSignal();signal?.throwIfAborted();if(localCancellationRequested())throw new Error('本机任务已取消');
 if(hasActiveLocalExecution())await retryTransientDb(()=>heartbeatLibraryJob(pool,jobId,leaseToken),signal);
 const db=await retryTransientDb(()=>pool.connect(),signal);
 try{
  await db.query('BEGIN');
  const job=(await db.query("SELECT id,revision_id,input_snapshot ? 'atomic_import' AS atomic_import FROM ai_distill.library_jobs WHERE id=$1 AND lease_token=$2 AND status='running' AND cancel_requested_at IS NULL AND lease_expires_at>now() AND deadline_at>now() FOR UPDATE",[jobId,leaseToken])).rows[0];
  if(!job)throw conflict('材料任务已取消、失租或超过执行期限，结果未发布');
  signal?.throwIfAborted();
  const guard=publicationLockContext.getStore();if(guard?.jobId===jobId)guard.onLocked();
  await publish(db);
  signal?.throwIfAborted();
  const saved=await db.query("UPDATE ai_distill.library_jobs SET status='succeeded',result_summary=$3::jsonb,finished_at=now(),lease_token=NULL,lease_expires_at=NULL,heartbeat_at=NULL WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING id",[jobId,leaseToken,JSON.stringify(resultSummary)]);
  if(saved.rowCount!==1)throw conflict('材料任务提交权已失效，结果未发布');
  if(job.atomic_import===true)await validateAtomicPublicationConstraints(db,jobId);
  signal?.throwIfAborted();
  await db.query('COMMIT');forgetLocalRegistrations(db);notifyLocalBusinessCommit(jobId);return true;
 }catch(error){try{await db.query('ROLLBACK');await releaseRolledBackRegistrations(db);}catch(rollbackError){throw new AggregateError([error,rollbackError],'材料任务结果提交失败且回滚状态不确定');}throw error;}finally{db.release();}
}

export async function failLibraryJob(pool:Pool,jobId:string,leaseToken:string,code:string,message:string,status:'failed'|'cancelled'='failed'){
 const stop={reason_code:code,observed_at:new Date().toISOString()};
 const result=await pool.query("UPDATE ai_distill.library_jobs SET status=CASE WHEN $3='cancelled' OR cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE 'failed' END,error_code=CASE WHEN $3='cancelled' OR cancel_requested_at IS NOT NULL THEN NULL ELSE $4 END,error_message=$5,result_summary=COALESCE(result_summary,'{}'::jsonb)||jsonb_build_object('execution_stop',$6::jsonb||CASE WHEN cancel_requested_at IS NOT NULL THEN jsonb_build_object('reason_code','user_cancelled','local_reason_code',$4::text) ELSE '{}'::jsonb END),finished_at=now(),lease_token=NULL,lease_expires_at=NULL,heartbeat_at=NULL WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING id",[jobId,leaseToken,status,code.slice(0,100),message.slice(0,1000),JSON.stringify(stop)]);
 return result.rowCount===1;
}
