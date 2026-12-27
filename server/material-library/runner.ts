/**
 * 文件职责：在已由 worker 槽位保护的执行通道中运行材料库入库、提取、脱敏及可选整理任务。
 * 关键入口：`runNextLibraryJob()` 领取匹配任务；默认Agent按语义计划整包脱敏，可选prepare一次返回目录和场景建议。
 * 边界：发布库级 blob/文档/脱敏结果，入库封存 revision，任务状态由 jobs.ts 管理；外部调用以 library_job_id 关联，不创建 step_attempt。
 */
import {emitProjectLifecycle as emitLifecycle} from '../lifecycle';
import {deferLocalPublication,hasActiveLocalExecution,isTransientCommitFailure,readLibraryFailure,saveLibraryFailure} from '../execution-queue/runtime';
import {mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import type {Pool} from 'pg';
import {HTTPException} from 'hono/http-exception';
import type {LibraryExecutionTarget,LibraryExecutorKind} from '../../shared/material-library';
import {type DocumentExtractor,extractLocalDocument,ProjectDocumentExtractor,collectExtractedPageIssues} from '../materials/document';
import {ChunkedPdfExtractor} from '../materials/pdf-extraction/chunked-pdf';
import {MineruCliPdfExtractor} from '../materials/pdf-extraction/mineru-cli';
import {MineruApiDocxExtractor,MineruApiFirstPdfExtractor,MineruApiImageExtractor,MineruApiPdfExtractor} from '../materials/pdf-extraction/mineru-api';
import {mineruToken} from '../materials/pdf-extraction/mineru-credentials';
import {availableOcrPoolProviders,OcrPoolDocumentExtractor} from '../materials/pdf-extraction/ocr-pool';
import {runExternalCall} from '../external-call';
import {classifyLogError,enterLogContext,logEvent,withLogContext} from '../logging';
import {validateFile} from '../validation';
import {withLibraryPublicationLock,finishLibraryJob,failLibraryJob,heartbeatLibraryJob,claimLibraryJob,libraryExternalExtractionTimeoutMs,LIBRARY_JOB_LEASE_MS,assertLibraryExtractionUsable} from './jobs';
import {readLibraryBlob,cleanupRolledBackLibraryBlobs,installLibraryBlob,lockLibraryBlobWrites} from './storage';
import {extractImageCandidates,glmImageRole,shouldExtractImageCandidates,type ImageCandidate} from './image-candidates';
import {extractGlmOcrImageRegions,GlmOcrDocxExtractor,GlmOcrImageExtractor,GlmOcrPdfExtractor} from '../materials/pdf-extraction/glm-ocr';
import {publishAtomicLibraryImport} from './atomic-import';
import {hash,jobDirectory,ensurePages,storeExtractedDocument} from './execution-shared';
import {executeRedaction} from './redaction-runner';
import {executePreparation} from './preparation';
import {withTaskSignal} from '../task-signal';
import {cleanupExtractionArtifacts,readExtractionCheckpoint,writeExtractionCheckpoint} from './extraction-checkpoint';
import {readReusableExtraction,type ReusedImageCandidate} from './result-reuse';


async function sourceBytes(root:string,item:any){
 const bytes=await readLibraryBlob(root,item.storage_path,item.source_sha256);
 if(bytes.byteLength!==Number(item.size_bytes))throw new Error('材料原件大小与清单不匹配');
 const fileBuffer=new ArrayBuffer(bytes.byteLength);new Uint8Array(fileBuffer).set(bytes);
 const file=new File([fileBuffer],item.original_name);validateFile(file,bytes);
 return bytes;
}

async function safeProgressHeartbeat(pool:Pool,job:any,progress:Record<string,unknown>,onRefreshed?:(sentAt:number)=>void){
 const sentAt=Date.now();
 const leaseExpiresAt=Number.isFinite(Date.parse(job.lease_expires_at))?Date.parse(job.lease_expires_at):sentAt+LIBRARY_JOB_LEASE_MS;
 try{
  const active=await heartbeatLibraryJob(pool,job.id,job.lease_token,progress);
  if(active){
   job.lease_expires_at=new Date(sentAt+LIBRARY_JOB_LEASE_MS).toISOString();
   onRefreshed?.(sentAt);
   return;
  }
  throw stopReason(await libraryStopReason(pool,job)??'lease_lost');
 }catch(error){
  if(error&&typeof error==='object'&&typeof (error as {reason_code?:unknown}).reason_code==='string')throw error;
  if((hasActiveLocalExecution()||Date.now()<leaseExpiresAt)&&(isTransientCommitFailure(error)||(error instanceof Error&&/timeout/i.test(error.message)))){
   logEvent('heartbeat.write_failed',{level:'error',...classifyLogError(error)});
   return;
  }
  throw error;
 }
}

async function executeIntake(pool:Pool,root:string,job:any,signal:AbortSignal,onLeaseRefreshed?:(sentAt:number)=>void){
 const files=job.input_snapshot.files as any[];
 let total=0;
 for(const [index,item] of files.entries()){
  if(signal.aborted)throw new Error('材料任务已取消');
  const bytes=await sourceBytes(root,item);total+=bytes.byteLength;
  const current=(await pool.query(`SELECT f.id,b.sha256,b.size_bytes,b.storage_path FROM ai_distill.library_blobs b JOIN ai_distill.library_files f ON b.id=f.blob_id
   WHERE f.id=$1 AND f.revision_id=$2`,[item.file_id,job.revision_id])).rows[0];
  if(!current)throw new Error('入库来源清单已变化');
  await safeProgressHeartbeat(pool,job,{phase:'intake',completed_files:index+1,total_files:files.length,verified_bytes:total},onLeaseRefreshed);
 }
 await finishLibraryJob(pool,job.id,job.lease_token,{file_count:files.length,total_bytes:total,manifest_sha256:job.input_snapshot.manifest_sha256},async db=>{
  const sealed=await db.query("UPDATE ai_distill.library_revisions SET state='ready',sealed_at=now() WHERE id=$1 AND package_id=$2 AND state='pending' AND manifest_sha256=$3 AND file_count=$4 RETURNING id",[job.revision_id,job.package_id,job.input_snapshot.manifest_sha256,files.length]);
  if(sealed.rowCount!==1)throw new Error('文件集合无法封存');
 });
}

async function documentExtractor(root:string,jobId:string,provider:unknown,explicitProvider:boolean){
 if(!['mineru-api','mineru-cli','glm-ocr'].includes(String(provider)))throw new HTTPException(409,{message:'提取任务缺少有效的冻结供应商，请创建新的提取任务'});
 const cacheRoot=join(root,'pdf-splits');
 let extractor:DocumentExtractor;
 if(!explicitProvider&&provider!=='mineru-cli'){
  if(!availableOcrPoolProviders(process.env).length)throw new HTTPException(503,{message:'文本提取服务未配置'});
  extractor=new OcrPoolDocumentExtractor(root,process.env);
 }else if(provider==='glm-ocr'){
  if(!process.env.ZHIPU_API_KEY?.trim())throw new HTTPException(503,{message:'GLM-OCR文本提取服务未配置'});
  const pdf=new ChunkedPdfExtractor(new GlmOcrPdfExtractor(process.env),{providerMaxPages:100,cacheRoot});
  const image=new GlmOcrImageExtractor(process.env);
  extractor=new ProjectDocumentExtractor(pdf,new GlmOcrDocxExtractor(process.env,fetch,{pdfExtractor:pdf,imageExtractor:image}),image);
 }else{
  if(!mineruToken())throw new HTTPException(503,{message:'MinerU文本提取服务未配置'});
  const cli=new MineruCliPdfExtractor(process.env);
  const pdf=new ChunkedPdfExtractor(provider==='mineru-cli'?cli:new MineruApiFirstPdfExtractor(new MineruApiPdfExtractor(process.env),cli),{providerMaxPages:200,cacheRoot});
  extractor=new ProjectDocumentExtractor(pdf,new MineruApiDocxExtractor(process.env),new MineruApiImageExtractor(process.env));
 }
 const directory=join(jobDirectory(root,jobId),'source');
 await mkdir(directory,{recursive:true,mode:0o700});
 return{directory,extractor};
}

export async function executeExtraction(pool:Pool,root:string,job:any,signal:AbortSignal,extractorOverride?:DocumentExtractor,onLeaseRefreshed?:(sentAt:number)=>void){
 const files=job.input_snapshot.files as any[],results:{item:any;document:ReturnType<typeof ensurePages>;issues:Record<string,unknown>[];images?:ImageCandidate[];existingImages?:ReusedImageCandidate[];reused:boolean;reusedFrom?:string}[]=[];
 let extraction:{directory:string;extractor:DocumentExtractor}|null=null;
 for(const [index,item] of files.entries()){
  if(signal.aborted)throw new Error('材料任务已取消');
  const bytes=await sourceBytes(root,item);
  const checkpoint=await readExtractionCheckpoint(root,job,item);
  const reused=checkpoint?undefined:await readReusableExtraction(pool,item);
  const cached=checkpoint??reused;
  let document=cached?.document,actualProvider=cached?.provider??'local';
  if(!document&&(item.format==='txt'||item.format==='md'))document=ensurePages(extractLocalDocument(bytes,item.format).pages,item.source_sha256);
  else if(!document){
   if(!extraction){
    if(extractorOverride){const directory=join(jobDirectory(root,job.id),'source');await mkdir(directory,{recursive:true,mode:0o700});extraction={directory,extractor:extractorOverride};}
    else extraction=await documentExtractor(root,job.id,job.config_snapshot.pdf_provider,job.config_snapshot?.pdf_provider_explicit===true);
   }
   const path=join(extraction.directory,`${item.file_id}.${item.format}`);
   try{await writeFile(path,Buffer.from(bytes),{mode:0o600,flag:'wx'});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST'||hash(await readFile(path))!==item.source_sha256)throw error;}
   const extractor=extraction.extractor;
   const extracted=await runExternalCall({library_job_id:job.id,library_package_id:job.package_id,library_revision_id:job.revision_id,library_file_id:item.file_id,operation:'library_document_extract'},async()=>extractor.extract(path,signal));
   if(extracted.format!==item.format)throw new Error('文本提取结果与原件摘要不匹配');
   document=ensurePages(extracted.pages,item.source_sha256);actualProvider=extracted.provider;
  }
  if(signal.aborted)throw signal.reason;
  await writeExtractionCheckpoint(root,job,item,document,actualProvider,item.format==='pdf'?job.config_snapshot?.pdf_ocr_version:['png','jpg','jpeg'].includes(item.format)?job.config_snapshot?.image_ocr_version:undefined);
  const issues=document.pages.flatMap(page=>
   collectExtractedPageIssues(page).map(kind=>({page:page.page,kind}))
  );
  let images:ImageCandidate[]|undefined;
  const wantsImages=shouldExtractImageCandidates(job.config_snapshot?.preserve_images,item.image_review_required,item.format);
  let existingImages=wantsImages?reused?.image_candidates:undefined;
  if(existingImages){
   for(const image of existingImages){
    const blob=(await pool.query("SELECT sha256,storage_path FROM ai_distill.library_blobs WHERE id=$1 AND storage_kind='file'",[image.blob_id])).rows[0];
    if(!blob||blob.sha256!==image.sha256){existingImages=undefined;break;}
    try{await readLibraryBlob(root,blob.storage_path,image.sha256);}
    catch(error){logEvent('library_result.reuse_unusable',{level:'warn',kind:'extract_image',...classifyLogError(error)});existingImages=undefined;break;}
   }
  }
  if(wantsImages&&!existingImages){
   const imageDirectory=join(jobDirectory(root,job.id),'image-source');await mkdir(imageDirectory,{recursive:true,mode:0o700});
   const imageSource=join(imageDirectory,`${item.file_id}.${item.format}`);
   await writeFile(imageSource,Buffer.from(bytes),{mode:0o600});
   if(item.format==='pdf'){
    const regions=await runExternalCall({library_job_id:job.id,library_package_id:job.package_id,library_revision_id:job.revision_id,library_file_id:item.file_id,operation:'library_glm_image_regions'},async()=>extractGlmOcrImageRegions(imageSource,signal));
    images=regions.map(region=>{const sha256=hash(region.bytes);return{id:`p${region.page}-i${region.position}-${sha256.slice(0,12)}`,page:region.page,position:region.position,sha256,bytes:region.bytes,content_type:region.content_type,role:glmImageRole(region.native_label)};});
    if(!images.length)images=await extractImageCandidates(imageSource,item.format,signal);
   }else images=await extractImageCandidates(imageSource,item.format,signal);
   if(images.length>300||images.reduce((sum,image)=>sum+image.bytes.byteLength,0)>100*1024*1024)throw new Error('图片候选数量或总大小超过限制');
  }
  results.push({item,document,issues,images,existingImages,reused:!!cached,reusedFrom:reused?.source_job_id});
  await safeProgressHeartbeat(pool,job,{phase:'extract',completed_files:index+1,total_files:files.length,reused_files:results.filter(result=>result.reused).length,issue_count:results.reduce((sum,result)=>sum+result.issues.length,0)},onLeaseRefreshed);
 }
 if(job.input_snapshot.atomic_import){
  const emptyFileIds=results.filter(result=>result.document.pages.every(page=>!page.text.trim())).map(result=>result.item.file_id);
  if(emptyFileIds.length)logEvent('library_extract.unusable_files',{level:'warn',library_file_ids:emptyFileIds,empty_file_count:emptyFileIds.length});
  assertLibraryExtractionUsable(results.map(result=>({issues:result.issues,pages:result.document.pages,page_count:result.document.pages.length})));
 }
 const summaries=await finishLibraryJob(pool,job.id,job.lease_token,{
  file_count:results.length,
  reused_files:results.filter(result=>result.reused).length,
  reused_sources:results.filter(result=>result.reusedFrom).map(result=>({file_id:result.item.file_id,job_id:result.reusedFrom})),
  // 原生提取的检查点归属 previous_job_id，不能把失败尝试记作成功提取来源。
  checkpoint_file_ids:results.filter(result=>result.reused&&!result.reusedFrom).map(result=>result.item.file_id),
  page_count:results.reduce((sum,result)=>sum+result.document.pages.length,0),
  issue_count:results.reduce((sum,result)=>sum+result.issues.length,0),
 },async db=>{
  await publishAtomicLibraryImport(db,root,job);
  const publishedChecks:Array<{issues:unknown;pages:Array<{text:string}>;page_count:number}>=[];
  for(const result of results){
   const imageCandidates=[];
   if(result.images?.length){
    await lockLibraryBlobWrites(db,result.images.map(image=>image.sha256));
    for(const image of result.images){
     const installed=await installLibraryBlob(root,image.bytes,image.content_type,'local');
     (job.atomic_installed??=[]).push(installed);
     const inserted=await db.query(`INSERT INTO ai_distill.library_blobs(id,sha256,size_bytes,content_type,storage_kind,storage_target,storage_path)
      VALUES($1,$2,$3,$4,'file','local',$5) ON CONFLICT(sha256,storage_target) WHERE storage_kind='file' DO NOTHING RETURNING id`,[crypto.randomUUID(),installed.sha256,installed.size_bytes,installed.content_type,installed.storage_path]);
     const blobId=inserted.rows[0]?.id??(await db.query("SELECT id FROM ai_distill.library_blobs WHERE sha256=$1 AND storage_kind='file' AND storage_target='local'",[installed.sha256])).rows[0]?.id;
     if(!blobId)throw new Error('图片对象未登记');
     imageCandidates.push({id:image.id,page:image.page,position:image.position,sha256:image.sha256,blob_id:blobId,...(image.role?{role:image.role}:{})});
    }
   }
   const {blob,document}=await storeExtractedDocument(db,result.document,result.existingImages??(result.images?imageCandidates:undefined));
   publishedChecks.push({issues:result.issues,pages:document.pages,page_count:document.pages.length});
   await db.query(`INSERT INTO ai_distill.library_documents(id,revision_id,file_id,extraction_job_id,document_blob_id,source_sha256,text_sha256,page_count,issues)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,[crypto.randomUUID(),job.revision_id,result.item.file_id,job.id,blob.id,result.item.source_sha256,hash(document.pages.map(page=>page.text).join('\n')),document.pages.length,JSON.stringify(result.issues)]);
  }
  if(job.input_snapshot.atomic_import)assertLibraryExtractionUsable(publishedChecks);
 });
 if(summaries)await cleanupExtractionArtifacts(root,job.id);
}


/** 仅使用受控原因；数据库仍是用户取消与租约所有权的权威来源。 */
function stopReason(reason_code:string){return Object.assign(new Error(reason_code),{reason_code});}
async function libraryStopReason(pool:Pool,job:any):Promise<string|undefined>{
 const row=(await pool.query('SELECT status,cancel_requested_at,lease_token,lease_expires_at,deadline_at FROM ai_distill.library_jobs WHERE id=$1',[job.id])).rows[0];
 if(row?.status==='succeeded')return 'already_succeeded';
 if(!row||row.lease_token!==job.lease_token||row.status!=='running')return 'lease_lost';
 if(row.cancel_requested_at)return 'user_cancelled';
 if(new Date(row.deadline_at).getTime()<=Date.now())return 'deadline_exceeded';
 if(new Date(row.lease_expires_at).getTime()<=Date.now())return 'lease_lost';
 return undefined;
}

export async function runClaimedJob(pool:Pool,root:string,job:any,signal:AbortSignal,heartbeatMs=15000){
 const context={component:'material_library',operation:`library_${job.kind}`,library_package_id:job.package_id,library_revision_id:job.revision_id,library_job_id:job.id};
 const restore=enterLogContext(context);const local=new AbortController(),abort=()=>local.abort(stopReason('worker_shutdown'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
 const agentPlan=job.config_snapshot?.redaction_template?.workflow==='codex_plan';
 const rawTaskTimeout=job.config_snapshot?.settings?.execution?.task_timeout_ms;
 const noTimeout=rawTaskTimeout===0||rawTaskTimeout===null;
 const externalExtraction=job.kind==='extract'&&job.input_snapshot?.files?.some((file:any)=>['pdf','docx','png','jpg','jpeg'].includes(String(file.original_name??'').split('.').at(-1)?.toLowerCase()??''));
 const externalFileCount=externalExtraction?job.input_snapshot.files.filter((file:any)=>['pdf','docx','png','jpg','jpeg'].includes(String(file.original_name??'').split('.').at(-1)?.toLowerCase()??'')).length:0;
 const deadline=noTimeout?null:(agentPlan||job.kind==='prepare'?new Date(job.deadline_at).getTime():Math.min(new Date(job.deadline_at).getTime(),Date.now()+(externalExtraction?libraryExternalExtractionTimeoutMs(externalFileCount):1800000)));
 const deadlineTimer=deadline!==null?setTimeout(()=>local.abort(stopReason(agentPlan?'agent_redaction_timeout':'deadline_exceeded')),Math.min(2147483647,Math.max(0,deadline-Date.now()))):undefined;
 if(deadline!==null&&deadline<=Date.now())local.abort(stopReason(agentPlan?'agent_redaction_timeout':'deadline_exceeded'));
 // 本机队列唯一持有任务归属，不因瞬时远端数据库抖动误杀本机存活子进程；legacy共享队列保留租约到期自停。
 const localOwned=hasActiveLocalExecution();
 let heartbeatRunning=false,settled=false,heartbeatFailed=false,publicationLocked=false;
 let leaseTimer:ReturnType<typeof setTimeout>|undefined;
 const armLease=(expires:number)=>{if(localOwned)return;clearTimeout(leaseTimer);leaseTimer=setTimeout(()=>local.abort(stopReason('heartbeat_unavailable')),Math.max(0,expires-Date.now()));};
 armLease(Number.isFinite(Date.parse(job.lease_expires_at))?Date.parse(job.lease_expires_at):Date.now()+LIBRARY_JOB_LEASE_MS);
 const heartbeat=setInterval(()=>{
  if(heartbeatRunning||settled||publicationLocked)return;
  heartbeatRunning=true;
  const sentAt=Date.now();
  void heartbeatLibraryJob(pool,job.id,job.lease_token).then(async active=>{
   if(settled||publicationLocked||local.signal.aborted)return;
   if(active){
    job.lease_expires_at=new Date(sentAt+LIBRARY_JOB_LEASE_MS).toISOString();
    armLease(sentAt+LIBRARY_JOB_LEASE_MS);
    if(heartbeatFailed)logEvent('heartbeat.write_recovered',{level:'info'});
    heartbeatFailed=false;
   }
   if(!active&&!settled){
    const state=await libraryStopReason(pool,job);
    if(!settled)local.abort(stopReason(state??'lease_lost'));
   }
  }).catch(error=>{
   if(settled)return;
   if(local.signal.aborted)return;
   if(!heartbeatFailed)logEvent('heartbeat.write_failed',{level:'error',...classifyLogError(error)});
   heartbeatFailed=true;
  }).finally(()=>{heartbeatRunning=false;});
 },heartbeatMs);
 try{
  logEvent('library_job.started',{level:'info',state:'running',provider:job.executor_kind==='api'?(job.config_snapshot.api?.provider??job.config_snapshot.settings?.redaction?.api?.provider):job.executor_kind==='agent'?'codex':job.executor_kind==='web'?job.config_snapshot.web?.provider:undefined,material_count:job.input_snapshot.files?.length??0});
  if(local.signal.aborted)throw local.signal.reason;
  const lifecycleContext={stage:job.kind==='intake'?'intake':job.kind==='extract'?'extract':'redact',execution_id:job.id,project_id:job.input_snapshot?.project_id,signal:local.signal};
  if(job.kind!=='prepare')await emitLifecycle(pool,'before',lifecycleContext);
  await withLibraryPublicationLock(job.id,()=>{
   publicationLocked=true;clearInterval(heartbeat);clearTimeout(leaseTimer);
   logEvent('library_job.publication_locked',{level:'info'});
  },()=>withTaskSignal(local.signal,async()=>{
   const refreshLease=(sentAt:number)=>armLease(sentAt+LIBRARY_JOB_LEASE_MS);
   if(job.kind==='intake')await executeIntake(pool,root,job,local.signal,refreshLease);
   else if(job.kind==='extract')await executeExtraction(pool,root,job,local.signal,undefined,refreshLease);
   else if(job.kind==='prepare')await executePreparation(pool,root,job,local.signal);
   else await executeRedaction(pool,root,job,local.signal);
  }));
  if(job.kind!=='prepare')await emitLifecycle(pool,'committed',lifecycleContext);
  logEvent('library_job.completed',{level:'info',state:'succeeded'});
 }catch(error){
  if(job.kind!=='prepare')await emitLifecycle(pool,local.signal.aborted?'cancelled':'failed',{stage:job.kind==='intake'?'intake':job.kind==='extract'?'extract':'redact',execution_id:job.id,project_id:job.input_snapshot?.project_id,signal:local.signal});
  deferLocalPublication(error);
  const classified=classifyLogError(error);
  const reason=local.signal.aborted?local.signal.reason:error;
  const hasReasonCode=reason&&typeof reason==='object'&&typeof reason.reason_code==='string';
  let code=hasReasonCode?reason.reason_code:classified.reason_code??classified.error_kind??'library_job_failed';
  if(!local.signal.aborted&&!hasReasonCode){
   try{code=await libraryStopReason(pool,job)??code;}catch(readError){logEvent('library_job.stop_state_unavailable',{level:'error',...classifyLogError(readError)});}
  }
  if(code==='already_succeeded'){logEvent('library_job.completion_confirmed',{level:'info',state:'succeeded'});return;}
  if(!/^[a-z][a-z0-9_]{0,79}$/.test(code))code='library_job_failed';
  const cancelled=code==='user_cancelled'||code==='worker_shutdown';
  const message=code==='web_offline_pending'?'已导出离线作业台任务，等待交回网页回复':code==='agent_redaction_timeout'?'Agent脱敏达到本次冻结执行预算，已停止并保留私有进度':cancelled?'材料任务已取消或 worker 已停止':code==='deadline_exceeded'?'材料任务达到本次执行期限':code==='heartbeat_unavailable'?'材料任务心跳不可用，已停止发布':'材料任务执行失败，请检查处理记录和服务配置';
  const failure=saveLibraryFailure({lease_token:job.lease_token,code,message,status:cancelled?'cancelled':'failed'});
  const saved=await failLibraryJob(pool,job.id,failure.lease_token,failure.code,failure.message,failure.status);
  if(!saved){logEvent('library_job.terminal_not_written',{level:'error',reason_code:code,state:'unknown'});return;}
  logEvent(cancelled?'library_job.cancelled':'library_job.failed',{level:cancelled?'info':'error',state:cancelled?'cancelled':'failed',error_kind:classified.error_kind,reason_code:code,retryable:classified.retryable});
  if(job.input_snapshot.atomic_import){
   try{
    if(job.atomic_installed?.length){const cleanup=await pool.connect();try{await cleanupRolledBackLibraryBlobs(cleanup,root,job.atomic_installed);}finally{cleanup.release();}}
    await rm(jobDirectory(root,job.id),{recursive:true,force:true});
   }catch(cleanupError){logEvent('library_import.cleanup_failed',{level:'warn',...classifyLogError(cleanupError)});}
  }
  if(cancelled)console.info('材料库任务已取消或 worker 已停止');else console.error('材料库任务失败；未输出原文、提示词或凭证');
 }finally{settled=true;clearInterval(heartbeat);clearTimeout(leaseTimer);if(deadlineTimer)clearTimeout(deadlineTimer);signal.removeEventListener('abort',abort);restore();}
}

/** runWorkerPool 的并发循环先取得槽位，再调用本函数领取任务。 */
export async function runNextLibraryJob(pool:Pool,root:string,executor:LibraryExecutorKind,target:LibraryExecutionTarget,signal:AbortSignal,onlyJobId?:string){
 if(signal.aborted)return false;
 const failure=readLibraryFailure();
 if(failure){
  // 只按原租约结算已知终态；不重新领取、不延长预算、不再读取原件或调用处理器。
  if(!onlyJobId)throw new Error('材料失败恢复缺少明确任务ID');
  await failLibraryJob(pool,onlyJobId,failure.lease_token,failure.code,failure.message,failure.status);
  return true;
 }
 const job=await claimLibraryJob(pool,executor,target,onlyJobId);
 if(!job)return false;
 await withLogContext({component:'material_library',library_package_id:job.package_id,library_revision_id:job.revision_id,library_job_id:job.id,operation:`library_${job.kind}`},()=>runClaimedJob(pool,root,job,signal));
 return true;
}
