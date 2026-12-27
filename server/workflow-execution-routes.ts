/**
 * 职责：注册单题/批量派发、attempt等待及显式取消 API；未知调用取消须用户确认原执行端停止。
 * 关键方法：registerWorkflowExecutionRoutes 连接 HTTP 输入／响应与就绪判定；业务派发由 app 提供。
 * 使用场景：createApp 完成全局中间件后注册工作流执行路由。
 */
import {Hono,type Context} from 'hono';
import {HTTPException} from 'hono/http-exception';
import type {Pool} from 'pg';
import {isAuthoringMode,STEP_REGISTRY} from '../shared/step-registry';
import {logEvent} from './logging';
import {readBatchChunkSize,readProjectWorkflowStepRows,splitIntoBatches,workflowStepReadiness,type WorkflowStepState} from './project-folders';
import {waitDuration,waitForAttempt} from './attempts';
import {uuid} from './validation';
import type {StepDispatchTask,WorkflowStepOrdinal} from './step-dispatch';
import {restoreAuthoringResult,selectHistoricalAuthoringResult,recoverAuthoringDraft} from './authoring/restore';
import {storageDirectory} from './paths';
import {QueueCapacityError} from './execution-queue/store';
import {readActiveConcurrencyLimit,readConcurrencySettings} from './concurrency';
import {validateWebAgentSettings,type WebAgentSettings} from '../shared/web-agent';
import type {AuthoringDispatchOptions} from './authoring/jobs';

/** 派发附加上下文：归档交付身份，或仅本次出题派发使用的网页Agent设置/出题配置（冻结进任务，不改项目配置）。 */
export interface DispatchContext {
 delivery_identity?:{task_id:string;org:string};
 pilot_skip_optional?:boolean;
 web_settings?:WebAgentSettings;
 authoring_settings?:AuthoringDispatchOptions;
 timeout_ms?:number|null;
}
function readDispatchTimeoutMs(value:unknown):number|undefined{
 if(!value||typeof value!=='object'||Array.isArray(value))return undefined;
 const obj=value as Record<string,unknown>;
 const noTimeout=obj.no_timeout;
 if(noTimeout!==undefined&&typeof noTimeout!=='boolean')throw new HTTPException(400,{message:'no_timeout 须为布尔值'});
 const raw='timeout_ms' in obj?obj.timeout_ms:('execution_timeout_ms' in obj?obj.execution_timeout_ms:undefined);
 if(noTimeout===true){
  if(raw!==undefined&&raw!==null&&raw!==0)throw new HTTPException(400,{message:'no_timeout=true 不能与正数超时同时指定'});
  return 0;
 }
 if(raw===undefined)return undefined;
 if(raw===null||raw===0)return 0;
 if(typeof raw!=='number'||!Number.isSafeInteger(raw)||raw<1000||raw>2147483647)throw new HTTPException(400,{message:'timeout_ms 须为 0（不超时）或 1000 至 2147483647 毫秒的整数'});
 return raw;
}
/** 解析可选的 web_settings；非法值返回400。 */
function readWebSettings(value:unknown){
 if(value===undefined)return undefined;
 try{return validateWebAgentSettings(value);}catch(error){throw new HTTPException(400,{message:error instanceof Error?error.message:'网页Agent设置无效'});}
}
/** 单题与批次共用模式解析；非出题步骤也检查，避免误派后静默忽略模式。 */
function readAuthoringSettings(value:unknown,ordinal:WorkflowStepOrdinal):AuthoringDispatchOptions|undefined{
 if(!value||typeof value!=='object'||Array.isArray(value))return undefined;
 const obj=value as Record<string,unknown>;
 const nested=(obj.authoring_settings&&typeof obj.authoring_settings==='object'&&!Array.isArray(obj.authoring_settings))?obj.authoring_settings as Record<string,unknown>:undefined;
 if(ordinal===4&&obj.authoring_settings!=null&&!nested)throw new HTTPException(400,{message:'authoring_settings 须为 JSON 对象'});
 if(obj.authoring_mode!==undefined&&nested?.authoring_mode!==undefined&&obj.authoring_mode!==nested.authoring_mode){
  throw new HTTPException(400,{message:'顶层 authoring_mode 与 authoring_settings.authoring_mode 不一致'});
 }
 const mode=obj.authoring_mode!==undefined?obj.authoring_mode:nested?.authoring_mode;
 if(mode!==undefined){
  if(ordinal!==4||obj.web_settings!==undefined)throw new HTTPException(400,{message:'authoring_mode 仅用于本地出题步骤'});
  if(!isAuthoringMode(mode))throw new HTTPException(400,{message:'authoring_mode 仅支持 standard、goal、fork'});
 }
 if(ordinal!==4)return undefined;
 // 单独把模式放进 authoring_settings 时，也要保留顶层指定的本地模型。
 const src=mode&&nested?{...obj,...nested}:nested??obj;
 const provider=typeof src.provider==='string'?src.provider.trim():undefined;
 const model=typeof src.model==='string'?src.model.trim():undefined;
 const effort=typeof src.reasoning_effort==='string'?src.reasoning_effort.trim():typeof src.effort==='string'?src.effort.trim():undefined;
 const prompt=typeof src.prompt==='string'?src.prompt:undefined;
 const topOrSrcTimeout=readDispatchTimeoutMs(nested)||readDispatchTimeoutMs(nested)!==undefined?readDispatchTimeoutMs(nested):readDispatchTimeoutMs(obj);
 const timeout=topOrSrcTimeout;
 const skipRepairEvaluation=typeof src.skip_repair_evaluation==='boolean'?src.skip_repair_evaluation:undefined;
 if('skill_path' in obj&&obj.skill_path!==undefined&&typeof obj.skill_path!=='string')throw new HTTPException(400,{message:'skill_path 须为字符串'});
 if(nested&&'skill_path' in nested&&nested.skill_path!==undefined&&typeof nested.skill_path!=='string')throw new HTTPException(400,{message:'authoring_settings.skill_path 须为字符串'});
 const topSkill=typeof obj.skill_path==='string'&&obj.skill_path.trim()?obj.skill_path.trim():undefined;
 const nestedSkill=nested&&typeof nested.skill_path==='string'&&nested.skill_path.trim()?nested.skill_path.trim():undefined;
 if(topSkill&&nestedSkill&&topSkill!==nestedSkill)throw new HTTPException(400,{message:'顶层 skill_path 与 authoring_settings.skill_path 不一致'});
 const skillPath=nestedSkill??topSkill;
 if(!provider&&!model&&!effort&&!prompt&&timeout===undefined&&skipRepairEvaluation===undefined&&!skillPath&&!mode)return undefined;
 return{
  ...(mode?{authoring_mode:mode}:{}),
  ...(provider?{provider:provider.toLowerCase()==='antigravity'?'agy':provider.toLowerCase()}:{}),
  ...(model?{model}:{}),
  ...(effort?{reasoning_effort:effort}:{}),
  ...(prompt?{prompt}:{}),
  ...(timeout!==undefined?{timeout_ms:timeout}:{}),
  ...(skipRepairEvaluation!==undefined?{skip_repair_evaluation:skipRepairEvaluation}:{}),
  ...(skillPath?{skill_path:skillPath}:{}),
 };
}
interface RouteDependencies {
 pool:Pool;
 storageRoot?:string;
 dispatch:(workflowId:string,ordinal:WorkflowStepOrdinal,context?:DispatchContext)=>Promise<StepDispatchTask>;
 batchChunkSize?:number;
 repository?:WorkflowExecutionRepository;
 waitForAttempt?:typeof waitForAttempt;
}

interface WorkflowExecutionStepRow extends WorkflowStepState {workflow_id:string}
interface WorkflowExecutionRepository {
 projectExists:(projectId:string)=>Promise<boolean>;
 selectWorkflows:(projectId:string,workflowIds?:string[])=>Promise<{id:string;project_id:string}[]>;
 readStepStates:(projectId:string,workflowIds:string[])=>Promise<WorkflowExecutionStepRow[]>;
}

export function registerWorkflowExecutionRoutes(app:Hono,{pool,dispatch,storageRoot=storageDirectory(),batchChunkSize=readBatchChunkSize(),repository,waitForAttempt:wait=waitForAttempt}:RouteDependencies){
 const data=repository??{
  projectExists:async(projectId:string)=>Boolean((await pool.query('SELECT id FROM ai_distill.projects WHERE id=$1 AND deleted_at IS NULL',[projectId])).rowCount),
  selectWorkflows:async(projectId:string,workflowIds?:string[])=>{
   const result=workflowIds
    ?await pool.query('SELECT id,project_id FROM ai_distill.workflows WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL',[workflowIds])
    :await pool.query('SELECT id,project_id FROM ai_distill.workflows WHERE project_id=$1 AND deleted_at IS NULL ORDER BY created_at,id',[projectId]);
   return result.rows;
  },
  readStepStates:async(projectId:string,workflowIds:string[])=>{
   const result=await readProjectWorkflowStepRows(pool,projectId,workflowIds);
   return result.rows as WorkflowExecutionStepRow[];
  },
 } satisfies WorkflowExecutionRepository;
 async function executeStep(c:Context,ordinal:WorkflowStepOrdinal){
  const waitMs=waitDuration(c.req.query('wait_ms'));
  const id=uuid(c.req.param('id')??'');
  let context:DispatchContext|undefined;
  if((ordinal===1||ordinal===2)&&c.req.raw.body){
   readAuthoringSettings(await c.req.json().catch(()=>null),ordinal);
  }
  if(ordinal===4){
   const raw=await c.req.text();
   if(raw.trim()){
    let body:unknown;try{body=JSON.parse(raw);}catch{throw new HTTPException(400,{message:'出题参数须为有效JSON'});}
    if(!body||typeof body!=='object'||Array.isArray(body))throw new HTTPException(400,{message:'出题参数须为JSON对象'});
    const b=body as Record<string,unknown>;
    const allowedKeys=['web_settings','authoring_settings','provider','model','reasoning_effort','effort','prompt','timeout_ms','execution_timeout_ms','no_timeout','skip_repair_evaluation','skill_path','authoring_mode'];
    if(Object.keys(b).some(key=>!allowedKeys.includes(key)))throw new HTTPException(400,{message:`出题参数只允许 ${allowedKeys.join(', ')}`});
    const web=readWebSettings(b.web_settings);
    const authoring=readAuthoringSettings(b,ordinal);
    if(web||authoring)context={...(web?{web_settings:web}:{}),...(authoring?{authoring_settings:authoring}:{})};
   }
  }
  if(ordinal===9){
   const raw=await c.req.text();
   if(raw.trim()){
    let body:unknown;try{body=JSON.parse(raw);}catch{throw new HTTPException(400,{message:'步骤参数须为有效JSON'});}
    if(!body||typeof body!=='object'||Array.isArray(body))throw new HTTPException(400,{message:'步骤参数须为JSON对象'});
    const b=body as Record<string,unknown>;
    const allowedKeys=['timeout_ms','execution_timeout_ms','no_timeout'];
    if(Object.keys(b).some(key=>!allowedKeys.includes(key)))throw new HTTPException(400,{message:`步骤参数只允许 ${allowedKeys.join(', ')}`});
    const stepTimeout=readDispatchTimeoutMs(b);
    if(stepTimeout!==undefined)context={timeout_ms:stepTimeout};
   }
  }
  if(ordinal===8){
   const raw=await c.req.text();
   if(raw.trim()){
    let body:unknown;try{body=JSON.parse(raw);}catch{throw new HTTPException(400,{message:'归档参数须为有效JSON'});}
    if(!body||typeof body!=='object'||Array.isArray(body)||!Object.keys(body).length||Object.keys(body).some(key=>!['delivery_identity','pilot_skip_optional'].includes(key)))throw new HTTPException(400,{message:'归档参数只允许 delivery_identity、pilot_skip_optional'});
    const b=body as {delivery_identity?:unknown;pilot_skip_optional?:unknown};
    let parsedPilotSkip:boolean|undefined;
    if('pilot_skip_optional'in b&&b.pilot_skip_optional!==undefined){
     if(typeof b.pilot_skip_optional!=='boolean')throw new HTTPException(400,{message:'pilot_skip_optional 须为布尔值'});
     parsedPilotSkip=b.pilot_skip_optional;
    }
    let parsedIdentity:{task_id:string;org:string}|undefined;
    if('delivery_identity'in b&&b.delivery_identity!==undefined){
     const identity=b.delivery_identity;
     if(!identity||typeof identity!=='object'||Array.isArray(identity)||Object.keys(identity).some(key=>!['task_id','org'].includes(key))||typeof (identity as any).task_id!=='string'||!(identity as any).task_id.trim()||(identity as any).task_id.length>180||typeof (identity as any).org!=='string'||!(identity as any).org.trim()||(identity as any).org.length>180)throw new HTTPException(400,{message:'交付身份需要非空的 task_id 和 org；具体格式由项目交付规则校验'});
     parsedIdentity={task_id:(identity as any).task_id,org:(identity as any).org};
    }
    if(parsedIdentity||parsedPilotSkip!==undefined){
     context={...(parsedIdentity?{delivery_identity:parsedIdentity}:{}),...(parsedPilotSkip!==undefined?{pilot_skip_optional:parsedPilotSkip}:{})};
    }
   }
  }
  const task=await dispatch(id,ordinal,context);
  if(task.completed)return c.json(task,200);
  if(!waitMs)return c.json(task,202);
  const attemptIds=task.ids;
  if(Array.isArray(attemptIds)&&attemptIds.length>1){
   const results=await Promise.all(attemptIds.map(attemptId=>wait(pool,attemptId,waitMs,c.req.raw.signal)));
   const completed=results.every(result=>result.completed);
   return c.json({...task,results,completed},completed?200:202);
  }
  const result=await wait(pool,task.id,waitMs,c.req.raw.signal);
  return c.json({...task,...result},result.completed?200:202);
 }
 app.post('/api/workflows/:id/intake',c=>executeStep(c,1));
 app.post('/api/workflows/:id/extract',c=>executeStep(c,2));
 app.post('/api/workflows/:id/redact',c=>executeStep(c,9));
 app.post('/api/workflows/:id/author',c=>executeStep(c,4));
 app.post('/api/workflows/:id/publish',c=>executeStep(c,8));
 app.get('/api/attempts/:id',async c=>{
  const view=c.req.query('view');
  if(view!==undefined&&view!=='status'&&view!=='full')throw new HTTPException(400,{message:'任务视图须为status或full'});
  return c.json(await wait(pool,uuid(c.req.param('id')),waitDuration(c.req.query('wait_ms')),c.req.raw.signal,view));
 });
 app.post('/api/workflows/:id/authoring-results/:attemptId/restore',async c=>c.json(await restoreAuthoringResult(pool,storageRoot,uuid(c.req.param('id')),uuid(c.req.param('attemptId')))));
 app.get('/api/workflows/:id/authoring-results/:attemptId/recover-draft',async c=>{
  const row=(await pool.query(`SELECT a.id,a.status,a.input->>'digest' AS input_digest FROM ai_distill.step_attempts a JOIN ai_distill.workflows w ON w.id=a.workflow_id JOIN ai_distill.projects p ON p.id=w.project_id WHERE a.workflow_id=$1 AND a.id=$2 AND a.ordinal=4 AND w.deleted_at IS NULL AND p.deleted_at IS NULL`,[uuid(c.req.param('id')),uuid(c.req.param('attemptId'))])).rows[0];
  if(!row)throw new HTTPException(404,{message:'来源尝试不存在'});
  return c.json(row);
 });
 app.post('/api/workflows/:id/authoring-results/:attemptId/recover-draft',async c=>{
  let body:unknown;
  try{body=await c.req.json();}catch{throw new HTTPException(400,{message:'恢复题包须为有效JSON'});}
  return c.json(await recoverAuthoringDraft(pool,storageRoot,uuid(c.req.param('id')),uuid(c.req.param('attemptId')),body));
 });
 app.post('/api/workflows/:id/authoring-results/:attemptId/select',async c=>{
  const body=await c.req.json().catch(()=>{throw new HTTPException(400,{message:'须提供当前最新尝试ID'});});
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||typeof body.expected_latest_attempt_id!=='string')throw new HTTPException(400,{message:'仅接受expected_latest_attempt_id'});
  return c.json(await selectHistoricalAuthoringResult(pool,uuid(c.req.param('id')),uuid(c.req.param('attemptId')),uuid(body.expected_latest_attempt_id)));
 });
 app.post('/api/projects/:id/steps/:ordinal/run-batch',async c=>{
  const projectId=uuid(c.req.param('id'));
  const ordinal=Number(c.req.param('ordinal'));
  if(!Number.isInteger(ordinal)||!STEP_REGISTRY.some(stage=>stage.visible&&stage.ordinal===ordinal))throw new HTTPException(400,{message:'步骤序号无效'});
  let body:unknown={};
  try{body=await c.req.json();}catch{throw new HTTPException(400,{message:'批量执行参数须为有效JSON'});}
  const batchWeb=readWebSettings((body as {web_settings?:unknown}|null)?.web_settings);
  if(batchWeb&&ordinal!==4)throw new HTTPException(400,{message:'web_settings仅用于出题步骤'});
  const batchAuthoring=readAuthoringSettings(body,ordinal as WorkflowStepOrdinal);
  const batchTimeout=ordinal===9?readDispatchTimeoutMs(body):undefined;
  const rawIds=(body as {workflow_ids?:unknown}|null)?.workflow_ids;
  if(rawIds!==undefined&&!Array.isArray(rawIds))throw new HTTPException(400,{message:'workflow_ids须为记录数组'});
  const requestedIds=rawIds===undefined?undefined:[...new Set(rawIds.map(value=>uuid(String(value))))];
  if(!await data.projectExists(projectId))throw new HTTPException(404,{message:'项目不存在'});
  const selected=await data.selectWorkflows(projectId,requestedIds);
  const byId=new Map(selected.map(row=>[row.id,row]));
  const workflowIds=requestedIds??selected.map(row=>row.id);
  const results:{workflow_id:string;status:'queued'|'succeeded'|'not_ready'|'failed'|'not_found'|'capacity_exceeded'|'already_archived';attempt_id?:string;attempt_ids?:string[];reused?:boolean;reason?:string}[]=[];
  for(const workflowBatch of splitIntoBatches(workflowIds,batchChunkSize)){
   const validIds=workflowBatch.filter(workflowId=>byId.get(workflowId)?.project_id===projectId);
   const stateRows=validIds.length?await data.readStepStates(projectId,validIds):[];
   const statesByWorkflow=new Map<string,Map<number,WorkflowStepState>>();
   for(const row of stateRows){
    if(!statesByWorkflow.has(row.workflow_id))statesByWorkflow.set(row.workflow_id,new Map());
    statesByWorkflow.get(row.workflow_id)!.set(row.ordinal,{project_key:row.project_key,ordinal:row.ordinal,status:row.status,result:row.result,enabled:Boolean(row.enabled),active:Boolean(row.active),has_pdf:Boolean(row.has_pdf),extraction_status:row.extraction_status,workflow_kind:row.workflow_kind,source_workflow_id:row.source_workflow_id,library_source:Boolean(row.library_source)});
   }
   // 入队并行跟随当前Agent容量，避免固定小批次拖慢worker补位。
   const batchResults=[];
   const admissionConcurrency=readActiveConcurrencyLimit(storageRoot)??readConcurrencySettings(process.env,storageRoot).agent;
   for(const admissionBatch of splitIntoBatches(workflowBatch,admissionConcurrency)){
   batchResults.push(...await Promise.all(admissionBatch.map(async workflowId=>{
    const row=byId.get(workflowId);
    if(!row||row.project_id!==projectId)return{workflow_id:workflowId,status:'not_found' as const};
    const states=statesByWorkflow.get(workflowId)??new Map<number,WorkflowStepState>();
    if([4,8].includes(ordinal)&&states.get(8)?.status==='succeeded')return{workflow_id:workflowId,status:'already_archived' as const,reason:'当前题目已归档，已跳过'};
    const eligibility=workflowStepReadiness(ordinal,states);
    if(!eligibility.ready)return{workflow_id:workflowId,status:'not_ready' as const,reason:eligibility.reason};
    try{
     const batchContext:DispatchContext|undefined=(batchWeb||batchAuthoring||batchTimeout!==undefined)?{...(batchWeb?{web_settings:batchWeb}:{}),...(batchAuthoring?{authoring_settings:batchAuthoring}:{}),...(batchTimeout!==undefined?{timeout_ms:batchTimeout}:{})}:undefined;
     const task=await dispatch(workflowId,ordinal as WorkflowStepOrdinal,batchContext);
     return{workflow_id:workflowId,status:task.completed?'succeeded' as const:'queued' as const,attempt_id:task.id,...(task.ids?{attempt_ids:task.ids}:{}),reused:task.reused??false};
    }catch(error){
     if(error instanceof QueueCapacityError)return{workflow_id:workflowId,status:'capacity_exceeded' as const,reason:error.message};
     if(error instanceof HTTPException&&error.status===409)return{workflow_id:workflowId,status:'not_ready' as const,reason:error.message};
     if(error instanceof HTTPException&&error.status===404)return{workflow_id:workflowId,status:'not_found' as const};
     return{workflow_id:workflowId,status:'failed' as const,reason:'派发失败，请检查任务记录和服务端日志'};
    }
   })));
   }
   results.push(...batchResults);
  }
  for(const state of ['queued','succeeded','not_ready','failed','not_found','capacity_exceeded','already_archived'] as const){
   const count=results.filter(result=>result.status===state).length;
   logEvent('batch.result',{level:state==='failed'||state==='not_found'?'warn':'info',component:'batch_dispatch',project_id:projectId,ordinal,state,expected_count:workflowIds.length,actual_count:count,batch_size:batchChunkSize});
  }
  return c.json({results},202);
 });
}
