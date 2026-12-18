/** 验证从已完成本机检查点恢复保存、重复请求幂等及缺失结果拒绝；覆盖显式新尝试恢复的身份、来源、幂等、回滚与文件事实；临时SQLite/HTTP/PG替身，无模型或真实数据库。 */
import {test,expect} from 'bun:test';
import {mkdtemp,rm,readFile,readdir,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {HTTPException} from 'hono/http-exception';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Hono} from 'hono';
import {restoreAuthoringResult,recoverAuthoringDraft} from './restore';
import {inputDigest} from './jobs';
import {registerWorkflowExecutionRoutes} from '../workflow-execution-routes';
import {localQueue,withLocalQueueRoot} from '../execution-queue/runtime';

async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'restore-author-'));const q=localQueue(root);const id=crypto.randomUUID(),workflow=crypto.randomUUID();let calls=0;
 q.intent(id,'step','agent','authoring');q.confirm(id);
 const draft={task_name:'金额核算',task_type:'计算',header:{industry_l1:'法律',industry_l2:'诉讼',task_form:'single_round',occupation_l1:'法律',occupation_l2:'律师'},question:'核对金额',attachment_ids:[],rubric:[],answer_approach:'核对',reference_answer:'100元',answer_requirements:{input_mode:'text',output_mode:'text',tools:[]}};
 const result={question_id:'原题',draft,question_version:'qv',rubric_version:'rv',package_text:'题面',codex:{session_id:'original-session',usage:null,duration_ms:1}};
 await q.call(id,'0:authoring_complete',async()=>{calls++;return result;});q.resolve(id,'failed');
 const row:any={id,workflow_id:workflow,status:'failed',ordinal:4,input:{title:'原题',source_files:[]},result:{failure_phase:'result_persistence'},error:'原保存失败'};
 const writes:any[]=[];let latest:string=id,failWrite=false;
 const query=async(sql:string,values:any[]=[])=>{
  if(sql.includes('SELECT a.*,w.project_id'))return {rows:[row],rowCount:1};
  if(sql.startsWith('SELECT id FROM ai_distill.step_attempts'))return {rows:[{id:latest}],rowCount:1};
  writes.push({sql,values});
  if(failWrite&&sql.startsWith('UPDATE ai_distill.steps'))throw new Error('synthetic persistence unavailable');
  // 状态由COMMIT才改变，模拟失败回滚不产生成功业务状态。
  if(sql==='COMMIT'&&writes.some(w=>w.sql.startsWith('UPDATE ai_distill.steps')))row.status='succeeded';
  return{rows:[],rowCount:1};
 };
 const pool={connect:async()=>({query,release(){}})} as any;
 const app=new Hono();app.onError(()=>new Response("synthetic persistence failure",{status:500}));app.post('/restore',()=>withLocalQueueRoot(root,async()=>Response.json(await restoreAuthoringResult(pool,root,workflow,id))));
 return{root,q,id,workflow,row,writes,app,get calls(){return calls;},setLatest(v:string){latest=v;},breakWrite(){failWrite=true;},cleanup:async()=>{q.close();await rm(root,{recursive:true,force:true});}};
}
test('HTTP恢复使用原结果、原会话和原版本，第二次请求不重复保存或调用模型',async()=>{
 const f=await fixture();try{
  const first=await f.app.request('/restore',{method:'POST'});expect(first.status).toBe(200);expect(await first.json()).toMatchObject({id:f.id,status:'succeeded',question_version:'qv',reused:false});expect(f.calls).toBe(1);expect(f.q.get(f.id)?.state).toBe('committed');
  const saved=JSON.parse(f.writes.find(w=>w.sql.startsWith('UPDATE ai_distill.step_attempts'))!.values[1]);expect(saved.codex.author.session_id).toBe('original-session');expect(saved.result_recovery.prior_failure.failure_phase).toBe('result_persistence');
  expect(await (await f.app.request('/restore',{method:'POST'})).json()).toMatchObject({reused:true});expect(f.writes.filter(w=>w.sql.startsWith('UPDATE ai_distill.step_attempts'))).toHaveLength(1);expect(f.calls).toBe(1);
 }finally{await f.cleanup();}
});
test('更新题目存在时不覆盖；没有已完成检查点不会创建或重放调用',async()=>{
 const f=await fixture();try{
  f.setLatest(crypto.randomUUID());await expect(restoreAuthoringResult({connect:async()=>({query:async(sql:string)=>sql.includes('SELECT a.*')?{rows:[f.row]}:{rows:[{id:'newer'}]},release(){}})} as any,f.root,f.workflow,f.id)).rejects.toThrow('不能覆盖');
  expect(f.q.completedCall(f.id,'missing')).toBeNull();expect(f.q.hasUnknownCall(f.id)).toBe(false);expect(f.calls).toBe(1);expect(f.q.get(f.id)?.state).toBe('failed');
 }finally{await f.cleanup();}
});
test('数据库保存失败不把本机检查点标成成功，原检查点仍可继续恢复',async()=>{
 const f=await fixture();try{f.breakWrite();const response=await f.app.request('/restore',{method:'POST'});expect(response.status).toBe(500);expect(f.row.status).toBe('failed');expect(f.q.get(f.id)?.state).toBe('failed');expect(f.q.completedCall(f.id,'0:authoring_complete')).not.toBeNull();expect(f.calls).toBe(1);expect(f.writes.some(w=>w.sql==='ROLLBACK')).toBe(true);}finally{await f.cleanup();}
});

/** Transaction-aware PG substitute. The workflow lock serializes concurrent recoveries. */
async function draftRecoveryFixture(){
 const root=await mkdtemp(join(tmpdir(),'recover-draft-'));
 const workflow=crypto.randomUUID(),sourceId=crypto.randomUUID(),materialId=crypto.randomUUID();
 const source:any={package_id:crypto.randomUUID(),revision_id:crypto.randomUUID(),redaction_id:crypto.randomUUID(),snapshot_digest:'a'.repeat(64),markdown_artifact_id:materialId,bundle_id:null};
 const input:any={answer_capabilities:{input_mode:'text',output_mode:'text',tools:[]},title:'原始题目',question_id:'固定业务编号',project_name:'ALE - 测试',source_files:[],materials:[{id:materialId,sha256:'b'.repeat(64)}],material_origin:{kind:'library_v1',material_mode:'redacted',package_id:source.package_id,revision_id:source.revision_id,redaction_id:source.redaction_id,snapshot_digest:source.snapshot_digest}};
 input.digest=inputDigest(input);
 const original:any={id:sourceId,status:'failed',input,config:{model:'frozen-model'},result:{failure_phase:'execution'},error:'原作者超时'};
 let latest:any=structuredClone(original);
 let projection:any={status:'failed',result:structuredClone(original.result)};
 const state={active:false,customActive:false,archived:false,missing:false,failArtifact:false};
 const draft:any={task_name:'结算交接',task_type:'对账',header:{industry_l1:'法律',industry_l2:'合同',task_form:'single_round',occupation_l1:'法务',occupation_l2:'结算'},question:'核对结算金额。',attachment_ids:[materialId],rubric:[{id:'R1',criterion:'金额相等',max_score:1}],answer_approach:'私有计算说明',reference_answer:'私有结果',answer_requirements:{input_mode:'text',output_mode:'text',tools:[]}};
 const body:any={expected_input_digest:input.digest,reason:'收尾已生成产物',draft};
 const writes:{sql:string;values:any[]}[]=[];
 let lockTail=Promise.resolve();
 const pool:any={connect:async()=>{
  let unlock:(()=>void)|undefined;
  let pendingAttempt:any=null,pendingProjection:any=null;
  const query=async(sql:string,values:any[]=[])=>{
   writes.push({sql,values});
   if(sql.includes('FROM ai_distill.workflows w')&&sql.includes('FOR UPDATE OF w')){
    const prior=lockTail;
    lockTail=new Promise<void>(resolve=>{unlock=resolve;});
    await prior;
    return {rows:state.missing?[]:[{id:workflow,project_id:'test-project',title:input.title,parent_name:'ALE',project_name:'ALE - 测试'}],rowCount:state.missing?0:1};
   }
   if(sql.includes('FROM ai_distill.step_attempts')&&sql.includes('ORDER BY attempt DESC'))return {rows:[structuredClone(latest)],rowCount:1};
   if(sql.includes('FROM ai_distill.step_attempts')&&sql.includes("status IN ('waiting','running')"))return {rows:state.active?[{exists:1}]:[],rowCount:state.active?1:0};
   if(sql.includes('FROM ai_distill.custom_step_runs'))return {rows:state.customActive?[{exists:1}]:[],rowCount:state.customActive?1:0};
   if(sql.includes('FROM ai_distill.steps')&&sql.includes('ordinal=8'))return {rows:state.archived?[{exists:1}]:[],rowCount:state.archived?1:0};
   if(sql.includes('FROM ai_distill.steps')&&sql.includes('ordinal=4'))return {rows:[structuredClone(projection)],rowCount:1};
   if(sql.includes('FROM ai_distill.question_library_sources'))return {rows:[structuredClone(source)],rowCount:1};
   if(sql.includes('FROM ai_distill.artifacts'))return {rows:[{id:materialId,sha256:'b'.repeat(64)}],rowCount:1};
   if(sql.startsWith('INSERT INTO ai_distill.step_attempts'))pendingAttempt={id:values[0],status:'succeeded',input:JSON.parse(values[2]),config:JSON.parse(values[3]),result:JSON.parse(values[4]),error:null};
   if(sql.startsWith('INSERT INTO ai_distill.artifacts')&&state.failArtifact)throw new Error('artifact persistence unavailable');
   if(sql.startsWith('UPDATE ai_distill.steps')&&sql.includes('ordinal=4'))pendingProjection={status:'succeeded',result:JSON.parse(values[1])};
   if(sql==='COMMIT'){
    if(pendingAttempt)latest=pendingAttempt;
    if(pendingProjection)projection=pendingProjection;
    unlock?.();unlock=undefined;
   }
   if(sql==='ROLLBACK'){pendingAttempt=null;pendingProjection=null;unlock?.();unlock=undefined;}
   return {rows:[],rowCount:1};
  };
  return {query,release(){unlock?.();unlock=undefined;}};
 }};
 const app=new Hono();
 app.onError(error=>error instanceof HTTPException?error.getResponse():new Response('internal error',{status:500}));
 registerWorkflowExecutionRoutes(app,{pool,storageRoot:root,dispatch:async()=>{throw new Error('unexpected dispatch');}});
 const url=`/api/workflows/${workflow}/authoring-results/${sourceId}/recover-draft`;
 return {root,workflow,sourceId,materialId,source,input,original,state,draft,body,writes,pool,app,url,
  get latest(){return latest;},setLatest(value:any){latest=value;},setProjection(value:any){projection=value;},
  recover:(value:unknown=body)=>recoverAuthoringDraft(pool,root,workflow,sourceId,value),
  cleanup:()=>rm(root,{recursive:true,force:true})};
}

async function rejectionStatus(action:()=>Promise<unknown>){
 try{await action();return 200;}catch(error){if(error instanceof HTTPException)return error.status;throw error;}
}

test('recover-draft新增独立成功尝试，保留原失败身份并绑定当前版本和文件哈希',async()=>{
 const f=await draftRecoveryFixture();try{
  const result=await f.recover();expect(result).toMatchObject({status:'succeeded',reused:false});expect(result.id).not.toBe(f.sourceId);
  expect(f.original).toMatchObject({status:'failed',error:'原作者超时'});
  const stored=f.latest.result;
  expect(stored.draft_recovery).toMatchObject({source_attempt_id:f.sourceId,source_status:'failed',model_called:false});
  expect(stored.question_id).toBe(f.input.question_id);expect(f.latest.input).toEqual(f.input);
  expect(stored.question_version).toBe(createHash('sha256').update(JSON.stringify({question:f.draft.question,attachment_ids:f.draft.attachment_ids,answer_requirements:f.draft.answer_requirements})).digest('hex'));
  expect(stored.rubric_version).toBe(createHash('sha256').update(JSON.stringify(f.draft.rubric)).digest('hex'));
  const artifact=f.writes.find(w=>w.sql.startsWith('INSERT INTO ai_distill.artifacts'))!;
  const bytes=await readFile(join(f.root,artifact.values[3]));
  expect(artifact.values[4]).toBe(createHash('sha256').update(bytes).digest('hex'));expect(artifact.values[5]).toBe(bytes.byteLength);
  expect(bytes.toString()).not.toContain('私有结果');expect(bytes.toString()).not.toContain('私有计算说明');
  const saved=JSON.parse(await readFile(join(f.root,f.workflow,result.id,'recovered-draft.json'),'utf8'));
  expect(saved).toEqual(stored);expect((await stat(join(f.root,f.workflow,result.id,'recovered-draft.json'))).mode&0o777).toBe(0o600);
  expect(f.writes.some(w=>w.sql.includes('ordinal=8')&&w.sql.includes('result=NULL'))).toBe(true);
  expect(f.writes.some(w=>w.sql.startsWith('UPDATE ai_distill.project_exports')&&w.sql.includes("status='stale'"))).toBe(true);
  expect(f.writes.some(w=>w.sql.startsWith('UPDATE ai_distill.step_attempts'))).toBe(false);
 }finally{await f.cleanup();}
});

test('recover-draft支持从skipped终态尝试恢复且保留活动拦截',async()=>{
 const f=await draftRecoveryFixture();try{
  f.setLatest({...f.latest,status:'skipped',error:'手动取消'});
  const result=await f.recover();
  expect(result).toMatchObject({status:'succeeded',reused:false});
  expect(f.latest.result.draft_recovery).toMatchObject({source_attempt_id:f.sourceId,source_status:'skipped',model_called:false});
 }finally{await f.cleanup();}
});

test('recover-draft重复和同时提交只新增一次，重用返回两项绑定版本',async()=>{
 const f=await draftRecoveryFixture();try{
  const [a,b]=await Promise.all([f.recover(),f.recover()]);
  expect(a.id).toBe(b.id);expect([a.reused,b.reused].sort()).toEqual([false,true]);
  expect(f.writes.filter(w=>w.sql.startsWith('INSERT INTO ai_distill.step_attempts'))).toHaveLength(1);
  const retry=await f.recover();expect(retry).toMatchObject({id:a.id,reused:true,question_version:f.latest.result.question_version,rubric_version:f.latest.result.rubric_version});
 }finally{await f.cleanup();}
});

test('recover-draft最新尝试或调用方摘要变化拒绝接收且不落文件',async()=>{
 const f=await draftRecoveryFixture();try{
  expect(await rejectionStatus(()=>f.recover({...f.body,expected_input_digest:'changed'}))).toBe(409);
  f.setLatest({...f.latest,id:crypto.randomUUID()});expect(await rejectionStatus(()=>f.recover())).toBe(409);
  expect(await readdir(f.root)).toEqual([]);expect(f.writes.some(w=>w.sql.startsWith('INSERT'))).toBe(false);
 }finally{await f.cleanup();}
});

test('recover-draft接受JSONB重排字段的历史摘要，保持调用方与存值绑定',async()=>{
 const f=await draftRecoveryFixture();try{
  const storedDigest=f.latest.input.digest;
  f.latest.input.answer_capabilities=Object.fromEntries(Object.entries(f.latest.input.answer_capabilities).reverse());
  expect(f.latest.input).toEqual(f.input);
  expect(inputDigest(f.latest.input)).not.toBe(storedDigest);
  const receipt=await f.recover();
  expect(receipt).toMatchObject({status:'succeeded',reused:false});
  expect(f.latest.input.digest).toBe(storedDigest);
 }finally{await f.cleanup();}
});

test('recover-draft当前材料来源修订或附件集合变化拒绝旧题包',async()=>{
 for(const mutate of [(f:any)=>{f.source.revision_id=crypto.randomUUID();},(f:any)=>{f.source.markdown_artifact_id=crypto.randomUUID();},(f:any)=>{f.source.snapshot_digest='c'.repeat(64);}]){
  const f=await draftRecoveryFixture();try{mutate(f);expect(await rejectionStatus(()=>f.recover())).toBe(409);expect(f.writes.some(w=>w.sql.startsWith('INSERT'))).toBe(false);}finally{await f.cleanup();}
 }
});

test('recover-draft活动普通任务、定制任务和已归档状态均拒绝',async()=>{
 for(const state of ['active','customActive','archived'] as const){
  const f=await draftRecoveryFixture();try{f.state[state]=true;expect(await rejectionStatus(()=>f.recover())).toBe(409);expect(await readdir(f.root)).toEqual([]);}finally{await f.cleanup();}
 }
});

test('recover-draft幂等回执不能将失效或重置的当前题目误报为成功',async()=>{
 const f=await draftRecoveryFixture();try{
  await f.recover();f.setProjection({status:'waiting',result:null});
  expect(await rejectionStatus(()=>f.recover())).toBe(409);
 }finally{await f.cleanup();}
});

test('recover-draft数据库失败回滚，私有残留仅作诊断且不改原失败状态',async()=>{
 const f=await draftRecoveryFixture();try{
  f.state.failArtifact=true;await expect(f.recover()).rejects.toThrow('artifact persistence unavailable');
  expect(f.latest.id).toBe(f.sourceId);expect(f.latest.status).toBe('failed');
  expect(f.writes.some(w=>w.sql==='ROLLBACK')).toBe(true);expect(f.writes.some(w=>w.sql==='COMMIT')).toBe(false);
  const folders=await readdir(join(f.root,f.workflow));expect(folders).toHaveLength(1);
  const evidence=JSON.parse(await readFile(join(f.root,f.workflow,folders[0]!,'recovered-draft.json'),'utf8'));
  expect(evidence.draft_recovery.source_attempt_id).toBe(f.sourceId);expect(f.latest.result.draft_recovery).toBeUndefined();
 }finally{await f.cleanup();}
});

test('recover-draft输入只检查JSON对象外壳，畸形JSON和错误参数返回400',async()=>{
 const f=await draftRecoveryFixture();try{
  const malformed=await f.app.request(f.url,{method:'POST',headers:{'Content-Type':'application/json'},body:'{'});expect(malformed.status).toBe(400);
  for(const value of [null,[],{}, {...f.body,reason:' '},{...f.body,draft:[]},{...f.body,extra:true}]){
   const response=await f.app.request(f.url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});expect(response.status).toBe(400);
  }
  expect(f.writes).toHaveLength(0);
 }finally{await f.cleanup();}
});

test('recover-draft已接收的原样重试允许下游运行，但不再次失效或写入',async()=>{
 const f=await draftRecoveryFixture();try{
  const accepted=await f.recover();const writesBefore=f.writes.filter(w=>/^(INSERT|UPDATE)/.test(w.sql)).length;
  f.state.active=true;f.state.customActive=true;f.state.archived=true;
  const retry=await f.recover();expect(retry).toMatchObject({id:accepted.id,reused:true});
  expect(f.writes.filter(w=>/^(INSERT|UPDATE)/.test(w.sql))).toHaveLength(writesBefore);
 }finally{await f.cleanup();}
});
