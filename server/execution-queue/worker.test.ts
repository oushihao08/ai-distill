/** 临时SQLite、SQL替身与独立随机端口HTTP服务：验证慢对账不阻塞其他通道，不连接业务库或调用模型。 */
import {test,expect} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {Hono} from 'hono';
import {localQueue} from './runtime';
import {runLocalQueueWorker} from './worker';
import {registerExecutionQueueRoutes} from './routes';

test('slow registration does not block already registered work; isolated HTTP reports review status',async()=>{
 const root=await mkdtemp(join(tmpdir(),'queue-worker-isolated-')),q=localQueue(root),before=process.env.EXECUTION_QUEUE_MODE;
 const controller=new AbortController();let release!:()=>void;
 const blocked=new Promise<void>(resolve=>{release=resolve;});
 let worker:Promise<void>|undefined,server:ReturnType<typeof Bun.serve>|undefined;
 try{
  process.env.EXECUTION_QUEUE_MODE='local';
  q.intent(randomUUID(),'step','agent','authoring');
  const ready=randomUUID();q.intent(ready,'step','api','invalid-test-route');q.confirm(ready);
  const pool={query:async(input:string|{text:string})=>{const sql=typeof input==='string'?input:input.text;
   if(sql.includes('to_regclass'))return{rows:[{available:true,app:`ai-distill-executor:${q.executorId}`}]};
   if(sql.includes('job_id=ANY')){await blocked;return{rows:[]};}
   if(sql.includes('SELECT j.status'))return{rows:[{status:'running'}]};
   if(sql.startsWith('SELECT j.id,'))return{rows:[{id:ready,job:{}}]};
   if(sql.includes('to_jsonb'))return{rows:[{job:{}}]};
   throw new Error('Unexpected test SQL');
  }} as unknown as Pool;
  worker=runLocalQueueWorker(pool,root,controller.signal,{agent:1,llmApi:1},async()=>true,'api');
  const deadline=Date.now()+2000;
  while(q.get(ready)?.state!=='needs_review'&&Date.now()<deadline)await Bun.sleep(10);
  expect(q.get(ready)?.state).toBe('needs_review');
  const app=new Hono();registerExecutionQueueRoutes(app,pool,root);
  server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:app.fetch});
  const response=await fetch(`http://127.0.0.1:${server.port}/api/system/execution-queue`);
  expect(response.status).toBe(200);const payload=await response.json() as {items:Record<string,unknown>[]};
  const item=payload.items.find(i=>i.id===ready)!;expect(item.state).toBe('needs_review');expect(item.updated_at).toBeNumber();expect(item).not.toHaveProperty('lease');expect(item).not.toHaveProperty('error');
 }finally{controller.abort();release();if(worker)await worker;server?.stop(true);q.close();if(before===undefined)delete process.env.EXECUTION_QUEUE_MODE;else process.env.EXECUTION_QUEUE_MODE=before;await rm(root,{recursive:true,force:true});}
});

test('explicit workflow scope is enforced before claim; other queued tasks remain untouched',async()=>{
 const root=await mkdtemp(join(tmpdir(),'queue-scoped-')),q=localQueue(root),before=process.env.EXECUTION_QUEUE_MODE;
 const c=new AbortController(),scope=randomUUID(),own=randomUUID(),other=randomUUID();let worker:Promise<void>|undefined;
 try{
  process.env.EXECUTION_QUEUE_MODE='local';
  for(const id of [other,own]){q.intent(id,'step','api','invalid-test-route');q.confirm(id);}
  const pool={query:async(input:string|{text:string})=>{
   const sql=typeof input==='string'?input:input.text;
   if(sql.includes('to_regclass'))return{rows:[{available:true,app:`ai-distill-executor:${q.executorId}`}]};
   if(sql.startsWith('SELECT j.id,'))return{rows:[{id:other,job:{workflow_id:randomUUID(),ordinal:4}},{id:own,job:{workflow_id:scope,ordinal:4}}]};
   if(sql.includes('SELECT j.status'))return{rows:[{status:'running'}]};
   if(sql.includes('to_jsonb'))return{rows:[{job:{}}]};
   return{rows:[]};
  }} as unknown as Pool;
  worker=runLocalQueueWorker(pool,root,c.signal,{agent:1,llmApi:1},async()=>true,'all',[scope]);
  const deadline=Date.now()+1500;while(q.get(own)?.state!=='needs_review'&&Date.now()<deadline)await Bun.sleep(10);
  expect(q.get(own)?.state).toBe('needs_review');expect(q.get(other)?.state).toBe('queued');expect(q.get(other)?.pid).toBeNull();
 }finally{c.abort();if(worker)await worker;q.close();if(before===undefined)delete process.env.EXECUTION_QUEUE_MODE;else process.env.EXECUTION_QUEUE_MODE=before;await rm(root,{recursive:true,force:true});}
});

test('local worker modes preserve hook, executor target and scoped step affinity',async()=>{
 const {canRunLocalTask}=await import('./worker');
 const job={kind:'step',lane:'api',route:'redaction'} as any;
 expect(canRunLocalTask('api',job,{input:{hooks:{}}},'local')).toBe(false);
 expect(canRunLocalTask('local',job,{input:{hooks:{}}},'local')).toBe(true);
 expect(canRunLocalTask('local',job,{},'local')).toBe(false);
 expect(canRunLocalTask('materials',job,{},'server')).toBe(false);
 expect(canRunLocalTask('server',job,{execution_target:'server'},'server')).toBe(true);
 expect(canRunLocalTask('server',{...job,route:'authoring'},{execution_target:'server'},'server')).toBe(false);
 expect(canRunLocalTask('api',job,{execution_target:'server'},'local')).toBe(false);
 expect(canRunLocalTask('api',{...job,route:'publish',lane:'internal'},{},'local')).toBe(false);
 expect(canRunLocalTask('local',{...job,route:'publish',lane:'internal'},{workflow_id:'own',ordinal:8},'local',['own'])).toBe(true);
});

test('already-running worker recovers a newly orphaned owner but never replays unknown calls or touches live owners',async()=>{
 const root=await mkdtemp(join(tmpdir(),'queue-live-recovery-')),q=localQueue(root),before=process.env.EXECUTION_QUEUE_MODE,c=new AbortController();let worker:Promise<void>|undefined;
 const pool={query:async(input:string|{text:string})=>{const sql=typeof input==='string'?input:input.text;
  if(sql.includes('to_regclass'))return{rows:[{available:true,app:`ai-distill-executor:${q.executorId}`}]};
  if(sql.includes('SELECT j.status'))return{rows:[{status:'running'}]};return{rows:[]};
 }} as unknown as Pool;
 try{
  process.env.EXECUTION_QUEUE_MODE='local';worker=runLocalQueueWorker(pool,root,c.signal,{agent:1,llmApi:1},async()=>true,'api');
  await Bun.sleep(60); // after the startup recovery, insert a later orphan
  const dead=randomUUID(),live=randomUUID();
  for(const id of [dead,live]){q.intent(id,'step','api','invalid-test-route');q.confirm(id);q.claim('api');q.db.query("INSERT INTO calls VALUES(?,?,'started',NULL,NULL)").run(id,'0:external');}
  q.db.query('UPDATE jobs SET pid=? WHERE id=?').run(2147483647,dead);
  const deadline=Date.now()+9000;while(q.get(dead)?.state==='running'&&Date.now()<deadline)await Bun.sleep(25);
  expect(q.get(dead)?.state).toBe('needs_review');expect(q.get(live)?.state).toBe('running');expect(q.hasUnknownCall(dead)).toBe(true);expect(q.pending('api')).toHaveLength(0);
 }finally{c.abort();if(worker)await worker;q.close();if(before===undefined)delete process.env.EXECUTION_QUEUE_MODE;else process.env.EXECUTION_QUEUE_MODE=before;await rm(root,{recursive:true,force:true});}
},12000);

test('foreign-superseded pending records are settled before workflow affinity without executing or reserving running slots',async()=>{
 const root=await mkdtemp(join(tmpdir(),'queue-superseded-')),q=localQueue(root),before=process.env.EXECUTION_QUEUE_MODE;
 const c=new AbortController(),id=randomUUID();let worker:Promise<void>|undefined,claims=0;
 try{
  process.env.EXECUTION_QUEUE_MODE='local';q.intent(id,'step','api','invalid-test-route');q.confirm(id);
  const pool={query:async(input:string|{text:string})=>{
   const sql=typeof input==='string'?input:input.text;
   if(sql.includes('to_regclass'))return{rows:[{available:true,app:`ai-distill-executor:${q.executorId}`}]};
   if(sql.startsWith('SELECT j.id,'))return{rows:[{id,status:'skipped',job:{workflow_id:randomUUID(),ordinal:9}}]};
   if(sql.includes('SELECT j.status'))claims++;
   return{rows:[]};
  }} as unknown as Pool;
  worker=runLocalQueueWorker(pool,root,c.signal,{agent:1,llmApi:1},async()=>true,'api',[randomUUID()]);
  const deadline=Date.now()+1000;while(q.get(id)?.state==='queued'&&Date.now()<deadline)await Bun.sleep(10);
  expect(q.get(id)?.state).toBe('stale');expect(q.get(id)?.pid).toBeNull();expect(q.capacity('api',1).waiting).toBe(0);expect(claims).toBe(0);
 }finally{c.abort();if(worker)await worker;q.close();if(before===undefined)delete process.env.EXECUTION_QUEUE_MODE;else process.env.EXECUTION_QUEUE_MODE=before;await rm(root,{recursive:true,force:true});}
});

test('batch drain during metadata lookup cannot claim the newly inspected task',async()=>{
 const root=await mkdtemp(join(tmpdir(),'queue-drain-race-')),q=localQueue(root),before=process.env.EXECUTION_QUEUE_MODE;
 const work=new AbortController(),drain=new AbortController(),id=randomUUID();let release!:()=>void,entered!:()=>void;
 const lookupStarted=new Promise<void>(resolve=>{entered=resolve;}),lookupGate=new Promise<void>(resolve=>{release=resolve;});
 let running:Promise<void>|undefined;
 try{
  process.env.EXECUTION_QUEUE_MODE='local';q.intent(id,'step','api','redaction');q.confirm(id);
  const pool={query:async(input:string|{text:string})=>{
   const sql=typeof input==='string'?input:input.text;
   if(sql.includes('to_regclass'))return{rows:[{available:true,app:`ai-distill-executor:${q.executorId}`}]};
   if(sql.startsWith('SELECT j.id,')){entered();await lookupGate;return{rows:[{id,status:'waiting',job:{workflow_id:'scope',ordinal:9}}]};}
   return{rows:[]};
  }} as unknown as Pool;
  running=runLocalQueueWorker(pool,root,work.signal,{agent:1,llmApi:1},async()=>true,'api',['scope'],'local',drain.signal);
  await lookupStarted;drain.abort();release();await running;
  expect(work.signal.aborted).toBe(false);expect(q.get(id)?.state).toBe('queued');
 }finally{work.abort();release?.();if(running)await running;q.close();if(before===undefined)delete process.env.EXECUTION_QUEUE_MODE;else process.env.EXECUTION_QUEUE_MODE=before;await rm(root,{recursive:true,force:true});}
},5000);

test('abandon-library-job unlocks expired redact and extract revisions while protecting active jobs and atomic-import boundaries',async()=>{
 const root=await mkdtemp(join(tmpdir(),'queue-abandon-job-')),q=localQueue(root),before=process.env.EXECUTION_QUEUE_MODE;
 const localRedact=randomUUID(),foreignRedact=randomUUID(),activeRedact=randomUUID();
 try{
  process.env.EXECUTION_QUEUE_MODE='local';
  q.intent(localRedact,'library','agent','library:redact');q.confirm(localRedact);
  const claimed=q.claim('agent',[localRedact])!;q.finish(localRedact,claimed.lease!,'needs_review');
  q.intent(activeRedact,'library','agent','library:redact');q.confirm(activeRedact);q.claim('agent',[activeRedact]);
  const settled=new Map<string,string>();
  const client={query:async(sql:string,values:any[]=[])=>{
   if(sql.startsWith('SELECT executor_id'))return{rows:[{executor_id:values[0]===foreignRedact?randomUUID():q.executorId,generation:0,job_kind:'library'}]};
   if(sql.startsWith('SELECT id,status,kind')){
    const id=values[0];
    return{rows:[{id,status:'running',kind:'redact',package_id:'pkg',revision_id:'rev',lease_expires_at:new Date(Date.now()-600_000).toISOString(),expired_beyond_grace:true}]};
   }
   if(sql.startsWith("UPDATE ai_distill.library_jobs SET status='failed'")){settled.set(values[0],values[1]);return{rows:[{id:values[0]}],rowCount:1};}
   return{rows:[],rowCount:1};
  },release(){}};
  const pool={connect:async()=>client,query:client.query} as unknown as Pool;
  const app=new Hono();registerExecutionQueueRoutes(app,pool,root);
  const post=(path:string,body:unknown)=>app.request(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  expect((await post(`/api/system/execution-queue/${localRedact}/abandon-library-import`,{acknowledge_unknown_result:true})).status).toBe(409);
  expect((await post(`/api/system/execution-queue/${activeRedact}/abandon-library-job`,{acknowledge_unknown_result:true})).status).toBe(409);
  expect((await post(`/api/system/execution-queue/${localRedact}/abandon-library-job`,{})).status).toBe(400);
  const r1=await post(`/api/system/execution-queue/${localRedact}/abandon-library-job`,{acknowledge_unknown_result:true});
  expect(r1.status).toBe(200);expect(await r1.json()).toMatchObject({id:localRedact,kind:'redact',status:'failed',reason_code:'user_abandoned_unknown'});
  expect(q.get(localRedact)?.state).toBe('failed');
  const r2=await post(`/api/system/execution-queue/${foreignRedact}/abandon-library-job`,{acknowledge_unknown_result:true});
  expect(r2.status).toBe(200);expect(await r2.json()).toMatchObject({id:foreignRedact,kind:'redact',status:'failed',reason_code:'user_abandoned_expired_lease'});
  expect(settled.get(localRedact)).toBe('user_abandoned_unknown');
  expect(settled.get(foreignRedact)).toBe('user_abandoned_expired_lease');
 }finally{q.close();if(before===undefined)delete process.env.EXECUTION_QUEUE_MODE;else process.env.EXECUTION_QUEUE_MODE=before;await rm(root,{recursive:true,force:true});}
});
