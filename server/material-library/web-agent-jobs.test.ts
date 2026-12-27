/** 验证材料库网页任务键归属、冻结、删除重放及私有目录保护。用SQL替身与临时本机队列，不连接PG、不启动浏览器或模型。 */
import {test,expect} from 'bun:test';
import {mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import type {Pool} from 'pg';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HTTPException} from 'hono/http-exception';
import {validateLibraryJobRequest,chooseLibraryExecutor,enqueueLibraryJob} from './jobs';
import {deleteLibraryBundle} from './bundle-delete';
import {enqueuePreparation,resumePreparation} from './preparation';
import {localQueue,withLocalQueueRoot} from '../execution-queue/runtime';
import {hash} from './execution-shared';

const key='123e4567-e89b-42d3-a456-426614174000',extraction='123e4567-e89b-42d3-a456-426614174001';
const redact={kind:'redact',request_key:key,execution_target:'local',extraction_job_id:extraction};
const apiSettings={provider:'siliconflow',base_url:'https://api.siliconflow.com/v1',model:'deepseek-ai/DeepSeek-V4.1-Flash'};
const status=(run:()=>unknown)=>{try{run();}catch(error){return error instanceof HTTPException?error.status:'other';}return 'none';};

test('library job requests (intake/extract/redact) reject web_settings and chooseLibraryExecutor rejects provider=web on redact',()=>{
 expect(validateLibraryJobRequest(redact)).toMatchObject({kind:'redact',execution_target:'local'});
 expect(status(()=>validateLibraryJobRequest({...redact,web_settings:{provider:'deepseek'}}))).toBe(400);
 expect(status(()=>validateLibraryJobRequest({...redact,web_settings:{provider:'gemini'}}))).toBe(400);
 expect(status(()=>validateLibraryJobRequest({kind:'extract',request_key:key,execution_target:'local',web_settings:{provider:'deepseek'}}))).toBe(400);
 expect(status(()=>validateLibraryJobRequest({kind:'intake',request_key:key,execution_target:'local',web_settings:{provider:'deepseek'}}))).toBe(400);
 expect(status(()=>chooseLibraryExecutor('redact',[{format:'docx',redaction_mode:'model'}],{provider:'web'}))).toBe(409);
 expect(status(()=>chooseLibraryExecutor('redact',[{format:'docx'}],{provider:'web'},'local'))).toBe(409);
 expect(chooseLibraryExecutor('redact',[{format:'docx'}],{provider:'api'})).toBe('api');
 expect(chooseLibraryExecutor('redact',[{format:'docx'}],{provider:'codex'})).toBe('agent');
});

test('redact accepts web_settings only for the offline workbench on a local target',()=>{
 const offline={provider:'deepseek',mode:'offline',task:'redact-123e4567-e89b-42d3-a456-426614174002'};
 expect(validateLibraryJobRequest({...redact,web_settings:offline})).toMatchObject({web_settings:offline});
 expect(status(()=>validateLibraryJobRequest({...redact,execution_target:'server',web_settings:offline}))).toBe(409);
 expect(status(()=>validateLibraryJobRequest({...redact,web_settings:offline,api_settings:apiSettings}))).toBe(400);
 expect(status(()=>validateLibraryJobRequest({kind:'extract',request_key:key,execution_target:'local',web_settings:offline}))).toBe(400);
 expect(chooseLibraryExecutor('redact',[{format:'docx'}],{provider:'web',web:offline} as any)).toBe('web');
 expect(status(()=>chooseLibraryExecutor('redact',[{format:'docx'}],{provider:'web',web:offline} as any,'server'))).toBe(409);
});

async function withTemporaryLocalQueue<T>(run:(root:string)=>Promise<T>){
 const root=await mkdtemp(join(tmpdir(),'library-web-')),before=process.env.EXECUTION_QUEUE_MODE;
 try{process.env.EXECUTION_QUEUE_MODE='local';return await withLocalQueueRoot(root,()=>run(root));}
 finally{try{localQueue(root).close();}catch{/* 队列可能未创建 */}if(before===undefined)delete process.env.EXECUTION_QUEUE_MODE;else process.env.EXECUTION_QUEUE_MODE=before;await rm(root,{recursive:true,force:true});}
}

test('material preparation freezes web settings in lane web, rejects mixed settings and resume inherits web',()=>withTemporaryLocalQueue(async root=>{
 const id='11111111-1111-4111-8111-111111111111',revision='22222222-2222-4222-8222-222222222222',source=JSON.stringify({prepared_documents:[{id:'source',title:'材料',text:'正文'}]});
 const jobs:any[]=[];let dispatchLane:unknown;const executorId=localQueue(root).executorId;
 const db={query:async(sql:string,values:any[]=[])=>{
  if(sql.includes("to_regclass('ai_distill.library_preparations')"))return{rows:[{available:true}]};
  if(sql.includes('SELECT r.package_id'))return{rows:[{package_id:id,revision_id:revision,extraction_job_id:'extract',output_digest:'digest',text_content:source,sha256:hash(source)}]};
  if(sql.includes("WHERE id=$1 AND kind='prepare'"))return{rows:jobs.filter(job=>job.id===values[0])};
  if(sql.includes('SELECT status,input_snapshot'))return{rows:jobs.filter(job=>job.id===values[0])};
  if(sql.includes('WHERE package_id=$1 AND request_key=$2'))return{rows:jobs.filter(job=>job.request_key===values[1])};
  if(sql.includes("j.status IN ('queued','running','succeeded')"))return{rows:[]};
  if(sql.includes('SELECT id FROM ai_distill.library_packages'))return{rows:[{id}]};
  if(sql.startsWith('SELECT id,processing_settings'))return{rows:[{id,bundle_id:null}]};
  if(sql.startsWith('INSERT INTO ai_distill.library_jobs'))jobs.push({id:values[0],revision_id:values[2],request_key:values[3],status:'queued',input_snapshot:JSON.parse(values[5]),config_snapshot:JSON.parse(values[7]),executor_kind:values[8],previous_job_id:values[9]});
  if(sql.startsWith('INSERT INTO ai_distill.execution_dispatches')){dispatchLane=values[3];return{rows:[{executor_id:executorId}]};}
  return{rows:[],rowCount:1};
 },release:()=>{}};
 const pool={query:db.query,connect:async()=>db} as any,web={provider:'deepseek' as const,thinking:false};
 const offline={...web,mode:'offline',task:'redact-'+extraction};
 await expect(enqueueLibraryJob(pool,id,revision,{...redact,web_settings:offline},root)).rejects.toThrow('离线化名任务键');
 await expect(enqueuePreparation(pool,root,revision,{request_key:key,redaction_id:id,web_settings:{...offline,task:'prepare-'+extraction}})).rejects.toThrow('离线整理任务键');
 expect(jobs).toHaveLength(0);
 const first=await enqueuePreparation(pool,root,revision,{request_key:id,redaction_id:id,web_settings:web});
 expect(first.reused).toBe(false);expect(jobs[0].executor_kind).toBe('web');expect(dispatchLane).toBe('web');
 expect(jobs[0].config_snapshot.web).toEqual(web);expect(jobs[0].config_snapshot.agent).toBeUndefined();expect(jobs[0].config_snapshot.api).toBeUndefined();expect(jobs[0].config_snapshot.settings.execution.task_timeout_ms).toBe(1800000);
 expect((await enqueuePreparation(pool,root,revision,{request_key:id,redaction_id:id,web_settings:web})).id).toBe(first.id);expect(jobs).toHaveLength(1);
 await expect(enqueuePreparation(pool,root,revision,{request_key:'33333333-3333-4333-8333-333333333333',redaction_id:id,web_settings:web,api_settings:apiSettings})).rejects.toThrow('不能同时指定');
 await expect(enqueuePreparation(pool,root,revision,{request_key:'33333333-3333-4333-8333-333333333333',redaction_id:id,web_settings:web,agent_settings:{model:'gpt-6-luna',reasoning_effort:'high'}})).rejects.toThrow('不能同时指定');
 await expect(enqueuePreparation(pool,root,revision,{request_key:'33333333-3333-4333-8333-333333333333',redaction_id:id,web_settings:{provider:'chatgpt'}})).rejects.toMatchObject({status:400});
 jobs[0].status='cancelled';
 const next=await resumePreparation(pool,root,first.id,{request_key:'44444444-4444-4444-8444-444444444444'});
 expect(next.reused).toBe(false);expect(jobs[1].executor_kind).toBe('web');expect(jobs[1].config_snapshot.web).toEqual(web);expect(jobs[1].previous_job_id).toBe(first.id);
}));

function deletionFixture(executor: string, shared = false) {
 const task='redact-'+extraction;
 const job={id:key,kind:'redact',status:'succeeded',execution_target:'local',executor_id:executor,offline_task:task,expected_task:task};
 const state={deleted:false,loseCommit:false,loseUpdate:false,loaded:false,frozen:false,deletes:0};
 let receipt:{lock_version:number;deleted_redactions:number;pending_jobs:Record<string,unknown>} | undefined;
 const query=async(sql:string,values:any[]=[])=>{
  if(sql.startsWith('SELECT (SELECT lock_version'))return {rows:[{lock_version:state.deleted?null:4,can_delete:true}]};
  if(sql.startsWith('SELECT lock_version, deleted_redactions'))return {rows:receipt?[structuredClone(receipt)]:[]};
  if(sql.startsWith('SELECT id FROM ai_distill.library_packages'))return {rowCount:1};
  if(sql.startsWith('SELECT j.id, j.status'))return {rows:[job]};
  if(sql.startsWith('SELECT EXISTS('))return {rows:[{loaded:state.loaded,frozen:state.frozen}]};
  if(sql.startsWith('SELECT count(*)'))return {rows:[{count:2}]};
  if(sql.startsWith('SELECT COALESCE('))return {rows:shared?[{task}]:[]};
  if(sql.startsWith('INSERT INTO ai_distill.library_bundle_deletions')){
   receipt={lock_version:values[1],deleted_redactions:values[2],pending_jobs:JSON.parse(values[3])};
  }
  if(sql.startsWith('DELETE FROM ai_distill.library_bundles')){
   state.deletes++;
   expect(receipt?.pending_jobs[key]).toBeDefined();
  }
  if(sql==='COMMIT' && receipt){
   state.deleted=true;
   if(state.loseCommit){state.loseCommit=false;throw new Error('commit acknowledgement lost');}
  }
  if(sql.startsWith('UPDATE ai_distill.library_bundle_deletions')){
   if(state.loseUpdate){state.loseUpdate=false;throw new Error('receipt unavailable');}
   for(const id of values[2])delete receipt!.pending_jobs[id];
   return {rows:[structuredClone(receipt)]};
  }
  return {rowCount:1,rows:[]};
 };
 const pool={query,connect:async()=>({query,release(){}})} as unknown as Pool;
 return {state,job,task,remove:(root:string,version=4)=>deleteLibraryBundle(pool,extraction,version,root)};
}

test('组合删除提交断连后按原版本清理本机检查点，销账失败可再次重放',()=>withTemporaryLocalQueue(async root=>{
 const queue=localQueue(root);
 const {state,task,remove}=deletionFixture(queue.executorId);
 queue.intent(key,'library','web','library:redact');
 queue.resolve(key,'committed');
 queue.db.query("INSERT INTO calls(job_id,call_key,state) VALUES(?, 'result', 'completed')").run(key);
 const privateDir=join(root,'material-library','jobs',key);
 const offline=join(root,'web-offline',task);
 await Promise.all([mkdir(privateDir,{recursive:true}),mkdir(offline,{recursive:true})]);
 await Promise.all([writeFile(join(privateDir,'private.json'),'{}'),writeFile(join(offline,'reply.md'),'reply')]);
 state.loseCommit=true;
 await expect(remove(root)).rejects.toThrow('commit acknowledgement lost');
 await expect(remove(root,5)).rejects.toMatchObject({status:409});
 expect(await Bun.file(join(offline,'reply.md')).exists()).toBe(true);
 expect(queue.hasResult(key)).toBe(true);
 state.loseUpdate=true;
 expect((await remove(root)).cleanup_pending_job_ids).toEqual([key]);
 expect(queue.hasResult(key)).toBe(false);
 expect(queue.get(key)?.state).toBe('committed');
 expect(await Bun.file(join(privateDir,'private.json')).exists()).toBe(false);
 expect(await Bun.file(join(offline,'reply.md')).exists()).toBe(false);
 const replay=await remove(root);
 expect(replay).toEqual({id:extraction,deleted:true,deleted_redactions:2,cleanup_pending_job_ids:[]});
 expect(await remove(root)).toEqual(replay);
 expect(state.deletes).toBe(1);
}));

test('有活动任务、加载或冻结引用时拒删，异机回执须在原执行端重放',()=>withTemporaryLocalQueue(async root=>{
 const {state,job,remove}=deletionFixture(localQueue(root).executorId);
 job.status='running';
 await expect(remove(root)).rejects.toMatchObject({status:409});
 job.status='succeeded';
 state.loaded=true;
 await expect(remove(root)).rejects.toMatchObject({status:409});
 state.loaded=false;
 state.frozen=true;
 await expect(remove(root)).rejects.toMatchObject({status:409});
 state.frozen=false;
 expect(state.deletes).toBe(0);
 await withTemporaryLocalQueue(async other=>{
  expect((await remove(other)).cleanup_pending_job_ids).toEqual([key]);
 });
 expect((await remove(root)).cleanup_pending_job_ids).toEqual([]);
 expect(state.deletes).toBe(1);
}));

test('历史共享离线目录和作业软链均保留待核实，重放不扩大删除范围',()=>withTemporaryLocalQueue(async root=>{
 const {task,remove}=deletionFixture(localQueue(root).executorId,true);
 const parent=join(root,'material-library','jobs');
 const offline=join(root,'web-offline',task);
 await Promise.all([mkdir(parent,{recursive:true}),mkdir(offline,{recursive:true})]);
 await writeFile(join(offline,'reply.md'),'shared');
 await symlink(offline,join(parent,key),'dir');
 expect((await remove(root)).cleanup_pending_job_ids).toEqual([key]);
 expect(await Bun.file(join(parent,key,'reply.md')).text()).toBe('shared');
 await rm(join(parent,key));
 expect((await remove(root)).cleanup_pending_job_ids).toEqual([key]);
 expect(await Bun.file(join(offline,'reply.md')).text()).toBe('shared');
}));
