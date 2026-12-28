/**
 * 职责：解析主项目的可选交付脚本，并在归档校验通过后以独立进程执行。
 * 关键入口：`resolveProjectDelivery()` 固定脚本版本；`loadProjectArchive()`读取可选项目准备入口；`runProjectDelivery()`执行交付。
 * 使用场景：`publishWorkflow()` 在写入 ordinal 8 成功状态前调用；未配置脚本时直接返回，不生成项目专属产物。
 */
import {DOUBAO_PROJECT_KEY,DOUBAO_REVISION_PROJECT_KEY} from '../lifecycle/projects/doubao';
import {logEvent} from '../logging';
import type {RedactedDocumentStructure} from '../materials/redacted-docx';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,readFile,readdir,realpath,mkdir,writeFile,chmod} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {fileURLToPath,pathToFileURL} from 'node:url';
import type {Pool} from 'pg';
import {HTTPException} from 'hono/http-exception';

const projectsRoot=resolve(dirname(fileURLToPath(import.meta.url)),'../../projects');
const sha256=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');
export interface ProjectDelivery {mode:'script'|'noop';digest:string;path?:string;projectRoot?:string}
/** 项目可选的归档准备入口；只由受信任的项目脚本实现自身要求。 */
export interface ProjectArchiveContext {pool:Pool;workflowId:string;storageRoot:string;frozen:any;expectedLegacyAgentConfig?:{model:string;reasoning_effort:string};signal?:AbortSignal}
export interface ProjectArchiveModule {
 readConfig?:(pool:Pick<Pool,'query'>,projectId:string,workflowId:string)=>Promise<{model:string;reasoning_effort:string}|null>;
 prepare?:(input:DeliveryInput,context:ProjectArchiveContext)=>Promise<void>;
}
export interface DeliveryInput {version:1;authoring_finished_at?:string;project_id:string;workflow_id:string;title:string;source_digest:string;delivery_digest:string;question_version:string;rubric_version:string;question:{content_contract?:string;task_metadata?:unknown;input_files?:unknown;deliverables?:unknown;reference_outputs?:unknown;research_records?:unknown;task_requirements?:unknown;content_status?:unknown;delivery_identity?:{task_id:string;org:string};task_name:unknown;task_type:unknown;header:unknown;question:unknown;attachment_ids:unknown;rubric:unknown;answer_approach:unknown;reference_answer:unknown;reference_files?:unknown;scoring_policy?:unknown};acceptance:unknown;attachments:{id:string;sha256:string;name:string;text:string;material_mode?:'redacted'|'original';selected_materials?:boolean;documents?:RedactedDocumentStructure[];prepared_documents?:{id:string;title:string;text:string;document?:RedactedDocumentStructure}[];original_files?:{name:string;sha256:string;content_base64:string}[]}[];simulation?:{deliverable_type:'F1'|'F2'|'F3'|'F4'|'F5';deliverable_title:string;deliverable_markdown:string;harbor_files:{path:string;markdown:string;sheets:{name:string;columns:string[];rows:(string|number|boolean)[][]}[]}[];research_entries:{id:string;query:string;title:string;url:string;finding:string;version_or_date:string;used_in:string}[];unresolved:string[];generated_at:string;model:string;reasoning_effort:string;actual_search_queries:string[];actually_opened_urls:string[]}}

async function deliveryFiles(projectRoot:string,entry:string){
 const files:{path:string;sha256:string}[]=[];
 const add=async(path:string,label:string)=>{
  const info=await lstat(path);
  if(!info.isFile()||info.isSymbolicLink()||info.size>10*1024*1024)throw new HTTPException(409,{message:'项目交付依赖文件无效'});
  files.push({path:label,sha256:sha256(await readFile(path))});
 };
 const scripts=join(projectRoot,'scripts');
 try{
  const info=await lstat(scripts);
  if(!info.isDirectory()||info.isSymbolicLink())throw new HTTPException(409,{message:'项目脚本目录无效'});
  const walk=async(folder:string):Promise<void>=>{
   for(const item of await readdir(folder,{withFileTypes:true})){
    const path=join(folder,item.name),info=await lstat(path);
    if(info.isSymbolicLink())throw new HTTPException(409,{message:'项目脚本目录不能包含符号链接'});
    if(info.isDirectory())await walk(path);
    else if(info.isFile())await add(path,relative(projectRoot,path).split('/').join('/'));
    else throw new HTTPException(409,{message:'项目脚本目录包含不支持的文件'});
   }
  };
  await walk(scripts);
 }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;await add(entry,relative(projectRoot,entry));}
 const entryRelative=relative(projectRoot,entry);
 if(!files.some(item=>item.path===entryRelative))await add(entry,entryRelative);
 // 规则依赖由项目声明；公共层不维护某个项目的文件名或业务要求。
 let dependencies:unknown;
 try{dependencies=JSON.parse(await readFile(join(scripts,'delivery-dependencies.json'),'utf8'));}
 catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new HTTPException(409,{message:'项目交付依赖清单无效'});}
 if(dependencies!==undefined){
  if(!Array.isArray(dependencies)||dependencies.some(path=>typeof path!=='string'||isAbsolute(path)||path.includes('\\')||path.split('/').some(part=>!part||part==='.'||part==='..')))throw new HTTPException(409,{message:'项目交付依赖清单无效'});
  for(const path of new Set(dependencies as string[])){
   const absolute=join(projectRoot,path);
   try{const actual=await realpath(absolute);if(!actual.startsWith(`${projectRoot}/`))throw new HTTPException(409,{message:'项目交付依赖路径越界'});if(!files.some(file=>file.path===path))await add(absolute,path);}
   catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
 }
 return files.sort((a,b)=>a.path.localeCompare(b.path,'en'));
}

/** 项目名只作一级目录名；脚本不能通过符号链接逃出项目目录。 */
export async function resolveProjectDelivery(parentName:unknown):Promise<ProjectDelivery>{
 const noop:ProjectDelivery={mode:'noop',digest:sha256('project-delivery-noop-v1')};
 if(typeof parentName!=='string'||!parentName||basename(parentName)!==parentName||parentName==='.'||parentName==='..')return noop;
 let root=join(projectsRoot,parentName===DOUBAO_REVISION_PROJECT_KEY?DOUBAO_PROJECT_KEY:parentName);
 if(parentName==='ALE'){
  try{await lstat(root);}catch(error){
   if((error as NodeJS.ErrnoException).code==='ENOENT')root=join(projectsRoot,'阿里ALE');
   else throw error;
  }
 }
 let path:string|undefined,info:Awaited<ReturnType<typeof lstat>>|undefined;
 for(const candidate of [join(root,'scripts','delivery.ts'),join(root,'delivery.ts')]){
  try{info=await lstat(candidate);path=candidate;break;}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 }
 if(!path||!info)return noop;
 if(!info.isFile()||info.isSymbolicLink()||info.size>1024*1024)throw new HTTPException(409,{message:'项目交付脚本不是有效普通文件'});
 if(await realpath(root)!==root||await realpath(path)!==path||(path===join(root,'scripts','delivery.ts')&&await realpath(join(root,'scripts'))!==join(root,'scripts')))throw new HTTPException(409,{message:'项目交付脚本路径越界'});
 const files=await deliveryFiles(root,path);
 return{mode:'script',digest:sha256(JSON.stringify(files)),path,projectRoot:root};
}

/** 无项目准备文件时直接放行；项目准备代码在服务端运行，不向交付子进程传入凭证。 */
export async function loadProjectArchive(delivery:ProjectDelivery):Promise<ProjectArchiveModule|undefined>{
 if(delivery.mode==='noop'||!delivery.projectRoot)return;
 const path=join(delivery.projectRoot,'scripts','archive.ts');
 let info:Awaited<ReturnType<typeof lstat>>;
 try{info=await lstat(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
 if(!info.isFile()||info.isSymbolicLink()||info.size>1024*1024||await realpath(path)!==path)throw new HTTPException(409,{message:'项目归档准备入口无效'});
 const currentFiles=await deliveryFiles(delivery.projectRoot,delivery.path!);
 if(sha256(JSON.stringify(currentFiles))!==delivery.digest)throw new HTTPException(409,{message:'项目交付脚本已变化，请重新归档'});
 return await import(`${pathToFileURL(path).href}?digest=${delivery.digest}`) as ProjectArchiveModule;
}

/** 子进程只接收当前题目数据，不继承数据库凭证；非零退出不允许本次归档成功。outputDir 为该题成果目录。 */
export async function runProjectDelivery(delivery:ProjectDelivery,input:DeliveryInput,outputDir:string,signal?:AbortSignal):Promise<void>{
 if(delivery.mode==='noop')return;
 signal?.throwIfAborted();
 if(!delivery.path||!delivery.projectRoot)throw new HTTPException(409,{message:'项目交付脚本路径缺失'});
 if(!outputDir||!isAbsolute(outputDir))throw new HTTPException(409,{message:'项目交付目录无效'});
 const currentFiles=await deliveryFiles(delivery.projectRoot,delivery.path);
 if(sha256(JSON.stringify(currentFiles))!==delivery.digest)throw new HTTPException(409,{message:'项目交付脚本或其规则依赖已变化，请重新归档'});
 signal?.throwIfAborted();
 const rawTimeout=Number(process.env.PROJECT_DELIVERY_TIMEOUT_MS??300_000);
 const timeoutMs=Number.isFinite(rawTimeout)&&rawTimeout>0?Math.trunc(rawTimeout):300_000;
 await new Promise<void>((resolveRun,rejectRun)=>{
  const outputParent=outputDir;
  const child=spawn(process.execPath,[delivery.path!],{cwd:delivery.projectRoot,detached:process.platform!=='win32',env:{PATH:process.env.PATH??'',HOME:process.env.HOME??'/tmp',TMPDIR:process.env.TMPDIR??'/tmp',AI_DISTILL_DELIVERY_PARENT_DIR:outputParent},stdio:['pipe','pipe','pipe']});
  const limit=64*1024,outDecoder=new StringDecoder('utf8'),errDecoder=new StringDecoder('utf8');
  let stdoutText='',stderrText='',outBytes=0,errBytes=0,truncated=false,settled=false,exited=false;
  const collectText=(current:string,bytesUsed:number,decoded:string)=>{
   if(!decoded)return{text:current,bytes:bytesUsed};
   const remaining=Math.max(0,limit-bytesUsed);
   if(!remaining){truncated=true;return{text:current,bytes:bytesUsed};}
   const chunkBytes=Buffer.byteLength(decoded,'utf8');
   if(chunkBytes<=remaining)return{text:current+decoded,bytes:bytesUsed+chunkBytes};
   truncated=true;
   let added='',used=0;
   for(const ch of decoded){const b=Buffer.byteLength(ch,'utf8');if(used+b>remaining)break;added+=ch;used+=b;}
   return{text:current+added,bytes:bytesUsed+used};
  };
  child.stdout.on('data',(chunk:Buffer)=>{const next=collectText(stdoutText,outBytes,outDecoder.write(chunk));stdoutText=next.text;outBytes=next.bytes;});
  child.stderr.on('data',(chunk:Buffer)=>{const next=collectText(stderrText,errBytes,errDecoder.write(chunk));stderrText=next.text;errBytes=next.bytes;});
  const killProcessTree=()=>{
   if(exited)return;
   if(process.platform!=='win32'&&typeof child.pid==='number'&&child.pid>0){
    try{process.kill(-child.pid,'SIGKILL');return;}catch{}
   }
   try{child.kill('SIGKILL');}catch{}
  };
  const onAbort=()=>{
   killProcessTree();
   const reason=signal?.reason instanceof Error?signal.reason:new HTTPException(409,{message:'项目交付已取消，归档未完成'});
   finish(reason);
  };
  const finish=(error?:Error)=>{
   if(settled)return;settled=true;clearTimeout(timer);
   signal?.removeEventListener('abort',onAbort);
   const tailOut=collectText(stdoutText,outBytes,outDecoder.end());stdoutText=tailOut.text;outBytes=tailOut.bytes;
   const tailErr=collectText(stderrText,errBytes,errDecoder.end());stderrText=tailErr.text;errBytes=tailErr.bytes;
   if(!error){resolveRun();return;}
   const diagnosticId=randomUUID();
   // 有界原始输出只写入成果目录内私有文件；公开日志仅关联ID，不复制内容。
   void (async()=>{
    const folder=join(await realpath(outputDir),'.delivery-diagnostics');await mkdir(folder,{recursive:true,mode:0o700});
    const info=await lstat(folder);if(info.isSymbolicLink()||!info.isDirectory()||await realpath(folder)!==folder)throw new Error('unsafe diagnostic path');
    await chmod(folder,0o700);
    await writeFile(join(folder,`${diagnosticId}.json`),JSON.stringify({diagnostic_id:diagnosticId,exit_code:child.exitCode,reason:error.message,truncated,stdout:stdoutText,stderr:stderrText}),{mode:0o600,flag:'wx'});
    logEvent('publication.script_failed',{level:'error',diagnostic_id:diagnosticId,...(child.exitCode!==null?{exit_code:child.exitCode}:{})});
   })().catch(()=>{logEvent('publication.diagnostic_write_failed',{level:'error',diagnostic_id:diagnosticId});}).finally(()=>rejectRun(Object.assign(error,{diagnostic_id:diagnosticId})));
  };
  const timer=setTimeout(()=>{killProcessTree();finish(new HTTPException(409,{message:'项目交付脚本超时，归档未完成'}));},timeoutMs);
  if(signal){
   if(signal.aborted){onAbort();return;}
   signal.addEventListener('abort',onAbort,{once:true});
  }
  child.once('error',()=>{exited=true;clearTimeout(timer);signal?.removeEventListener('abort',onAbort);finish(new HTTPException(409,{message:'项目交付脚本无法启动，归档未完成'}));});
  child.once('close',code=>{exited=true;clearTimeout(timer);signal?.removeEventListener('abort',onAbort);finish(code===0?undefined:new HTTPException(409,{message:'项目交付脚本执行失败，归档未完成'}));});
  child.stdin.on('error',()=>finish(new HTTPException(409,{message:'项目交付脚本无法接收题目数据'})));
  child.stdin.end(JSON.stringify(input));
 });
}
