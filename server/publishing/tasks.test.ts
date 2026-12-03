/** 使用SQL/交付器替身和临时SQLite验证持久派发、产物完成边界与失败结算；不调用业务数据库或项目模型。 */
import {test,expect,beforeAll,afterAll} from 'bun:test';
const originalQueueMode=process.env.EXECUTION_QUEUE_MODE;
beforeAll(()=>{process.env.EXECUTION_QUEUE_MODE='legacy';});
afterAll(()=>{if(originalQueueMode===undefined)delete process.env.EXECUTION_QUEUE_MODE;else process.env.EXECUTION_QUEUE_MODE=originalQueueMode;});
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {Pool} from 'pg';
import {enqueuePublication,runNextPublication,authorOnlySourceDigest} from './tasks';
import {projectPublicationCompletions} from '../lifecycle/publication';
import {lifecycle} from '../lifecycle';
import {withLocalQueueRoot,localQueue} from '../execution-queue/runtime';
const workflow=crypto.randomUUID(),project=crypto.randomUUID();
const sampleAuthor={id:'11111111-1111-4111-8111-111111111111',status:'succeeded',input:{materials:[]},result:{question:'题面',question_version:'qv1',rubric_version:'rv1',rubric:[{id:'r1',criterion:'判据',max_score:10}]}};
function fixture(parentName:string|null=null){
 let job:any,step='waiting';const writes:string[]=[];
 const query=async(sql:string,values:any[]=[])=>{
  if(sql.startsWith('SELECT w.project_id'))return{rows:[{project_id:project,title:'fixture',parent_name:parentName,phase_name:'一期',source_key:'fixture'}]};
  if((sql.startsWith('SELECT id,status,input,result')||sql.includes('FROM ai_distill.steps s'))&&sql.includes('ordinal=4'))return{rows:[sampleAuthor]};
  if(sql.startsWith('SELECT id,input,result')&&sql.includes('ordinal=7'))return{rows:[{id:'accepted',input:{source_digest:'a'.repeat(64)},result:{decision:'accepted'}}]};
  if(sql.startsWith('SELECT status')&&sql.includes('ordinal=4'))return{rows:[{status:'succeeded'}]};
  if(sql.startsWith('SELECT status,result'))return{rows:[{status:'succeeded',result:{decision:'accepted'}}]};
  if(sql.startsWith('SELECT id,input')&&sql.includes('ordinal=8'))return{rows:job&&['waiting','running'].includes(job.status)?[job]:[]};
  if(sql.startsWith('INSERT INTO ai_distill.step_attempts')){job={id:values[1],workflow_id:values[0],input:JSON.parse(values[2]),status:'waiting'};}
  if(sql.startsWith('SELECT a.*'))return{rows:job&&['waiting','running'].includes(job.status)?[job]:[]};
  if(sql.includes("SET status='running'")){if(sql.includes('step_attempts'))job.status='running';else step='running';}
  if(sql.includes('SET status=$2')){job.status=values[1];job.result=typeof values[3]==='string'?JSON.parse(values[3]):values[3];}
  if(sql.includes("SET status='failed'"))step='failed';
  writes.push(sql);return{rows:[],rowCount:1};
 };
 const pool={query,connect:async()=>({query,release(){}})} as unknown as Pool;
 return{pool,writes,get job(){return job;},get step(){return step;}};
}
test('enqueue is durable and idempotent while active; project code never runs in the request',async()=>{
 const root=await mkdtemp(join(tmpdir(),'publication-enqueue-')),before=process.env.EXECUTION_QUEUE_MODE;
 try{
  process.env.EXECUTION_QUEUE_MODE='local';const f=fixture();
  // Registration ownership must be returned by SQL substitute, not a real PG connection.
  const original=f.pool.connect.bind(f.pool);f.pool.connect=async()=>{
   const db=await original(),query=db.query.bind(db);
   return{...db,query:async(sql:string,args:any[])=>sql.startsWith('INSERT INTO ai_distill.execution_dispatches')?{rows:[{executor_id:localQueue(root).executorId}],rowCount:1}:query(sql,args)} as any;
  };
  const one=await withLocalQueueRoot(root,()=>enqueuePublication(f.pool,workflow,root,undefined,root));
  const two=await withLocalQueueRoot(root,()=>enqueuePublication(f.pool,workflow,root,undefined,root));
  expect(one.id).toBe(two.id);expect(two.reused).toBe(true);
  expect(localQueue(root).get(one.id)?.route).toBe('publish');
  expect(f.job.input.binding.source_digest).toBe(authorOnlySourceDigest(sampleAuthor));expect(f.job.status).toBe('waiting');
  expect(f.writes.filter(s=>s.startsWith('INSERT INTO ai_distill.step_attempts'))).toHaveLength(1);
 }finally{localQueue(root).close();if(before===undefined)delete process.env.EXECUTION_QUEUE_MODE;else process.env.EXECUTION_QUEUE_MODE=before;await rm(root,{recursive:true,force:true});}
});
test('worker project delivery failure settles failure and does not report successful publication',async()=>{
 const root=await mkdtemp(join(tmpdir(),'publication-worker-')),f=fixture();let publishCalls=0;
 try{
  await enqueuePublication(f.pool,workflow,root,undefined,root);
  const worked=await runNextPublication(f.pool,root,new AbortController().signal,undefined,{
   publish:async()=>{publishCalls++;throw new Error('project delivery failed');},
   docx:async()=>{throw new Error('fixture DOCX failure');},
   workbook:async()=>{throw new Error('must not execute workbook after DOCX failure');},
  });
  expect(worked).toBe(true);expect(publishCalls).toBe(1);expect(f.job.status).toBe('failed');expect(f.step).toBe('failed');
  expect(f.writes.some(s=>s.includes("status='succeeded'"))).toBe(false);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('worker failure persists only a safe publication reason code',async()=>{
 const root=await mkdtemp(join(tmpdir(),'publication-reason-')),f=fixture();
 try{
  await enqueuePublication(f.pool,workflow,root,undefined,root);
  const worked=await runNextPublication(f.pool,root,new AbortController().signal,undefined,{
   publish:async()=>{throw Object.assign(new Error('private source text must not persist'),{reason_code:'publication_original_source_invalid'});},
  });
  expect(worked).toBe(true);expect(f.job.status).toBe('failed');
  expect(f.job.result).toMatchObject({reason_code:'publication_original_source_invalid'});
  expect(JSON.stringify(f.job.result)).not.toContain('private source text');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('isolated HTTP publication returns a queryable task ID while artifacts have not started',async()=>{
 const {Hono}=await import('hono');const {registerWorkflowExecutionRoutes}=await import('../workflow-execution-routes');
 const root=await mkdtemp(join(tmpdir(),'publication-http-')),f=fixture();let server:ReturnType<typeof Bun.serve>|undefined;
 try{
  const app=new Hono();registerWorkflowExecutionRoutes(app,{pool:f.pool,dispatch:(_id,ordinal)=>{if(ordinal!==8)throw new Error('unexpected stage');return enqueuePublication(f.pool,workflow,root,undefined,root);},
   waitForAttempt:async()=>({id:f.job.id,workflow_id:workflow,ordinal:8,status:f.job.status,error:null,started_at:null,finished_at:null,completed:false})});
  server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:app.fetch});const base=`http://127.0.0.1:${server.port}`;
  const response=await fetch(`${base}/api/workflows/${workflow}/publish`,{method:'POST'});expect(response.status).toBe(202);
  const result=await response.json() as {id:string};expect(result.id).toBe(f.job.id);expect(f.job.status).toBe('waiting');
  const status=await (await fetch(`${base}/api/attempts/${result.id}?view=status`)).json() as {status:string};expect(status.status).toBe('waiting');
 }finally{server?.stop(true);await rm(root,{recursive:true,force:true});}
});


test('归档worker以项目key选择交付尾段，等待完成才发布完成事件',async()=>{
 const key='isolated-delivery-test',f=fixture(key),order:string[]=[];
 const root=await mkdtemp(join(tmpdir(),'publication-project-'));
 let release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
 const remove=projectPublicationCompletions.register(key,async()=>{order.push('project');entered();await gate;order.push('project done');});
 const unsubscribe=lifecycle.register({id:'test-project-completed',stage:'delivery',event:'committed',project_id:project,run:()=>{order.push('committed');}});
 try{
  await enqueuePublication(f.pool,workflow,root,undefined,root);
  const pending=runNextPublication(f.pool,root,new AbortController().signal,undefined,{publish:async()=>{order.push('archive');return{id:f.job.id,reused:false,completed:true};}});
  await started;expect(order).toEqual(['archive','project']);release();await pending;
  expect(order).toEqual(['archive','project','project done','committed']);
 }finally{remove();unsubscribe();await rm(root,{recursive:true,force:true});}
});
test('项目交付尾段失败不会发送完整交付成功事件或重跑归档',async()=>{
 const key='isolated-failed-project',f=fixture(key),root=await mkdtemp(join(tmpdir(),'publication-project-failed-'));
 let archives=0,committed=0,failed=0;
 const remove=projectPublicationCompletions.register(key,async()=>{throw new Error('delivery failed');});
 const unsubscribers=[lifecycle.register({id:'test-project-success',stage:'delivery',event:'committed',project_id:project,run:()=>{committed++;}}),lifecycle.register({id:'test-project-failed',stage:'delivery',event:'failed',project_id:project,run:()=>{failed++;}})];
 try{
  await enqueuePublication(f.pool,workflow,root,undefined,root);
  await runNextPublication(f.pool,root,new AbortController().signal,undefined,{publish:async()=>{archives++;return{id:f.job.id,reused:false,completed:true};}});
  expect(archives).toBe(1);expect(committed).toBe(0);expect(failed).toBe(1);
  expect(f.writes.some(sql=>sql.includes('SET status=$2')||sql.includes("steps SET status='failed'"))).toBe(false);
 }finally{remove();for(const unsubscribe of unsubscribers)unsubscribe();await rm(root,{recursive:true,force:true});}
});
