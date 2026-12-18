/**
 * 职责：工作台的轻量工作流投影；状态读取不传正文，内容读取只提供当前题目与交付回执。
 * 入口：readProjectWorkflowList() 紧凑传输项目题目列表；readProjectWorkflowViews() 批量读取列表状态；readWorkflowStepHistory() 分页读取安全执行记录；stepResultProjection() 构造服务端字段白名单；readWorkflowAttempts() 返回有限历史摘要与当前引用结果。
 * 调用方：app.ts 的工作流详情和项目状态接口；不修改执行器、数据库原始记录或版本绑定。
 */
import type {Pool} from 'pg';
import {readProjectWorkflowStepRows,workflowStepReadiness,type WorkflowStepState} from './project-folders';
import {STEP_REGISTRY} from '../shared/step-registry';

type ProjectWorkflowView={steps:(WorkflowStepState&Record<string,any>)[];attempt_summary:{has_authored:boolean}};
const projectWorkflowColumns=['id','project_id','title','created_at','status','source_key','workflow_kind','source_workflow_id','source_redaction_attempt_id','source_redaction_sha256','scenario','role_perspective','target_level','question_tags','authoring_direction','library_package_id','library_package_name','material_count','material_redaction_status','current_ordinal','current_status','current_task_name','current_question_version','current_rubric_version','publication_status','has_authored','exported','authoring_model'] as const;
/** 项目列表以单行紧凑载荷跨远端连接传输；还原字段及pg的Date语义，保持HTTP响应不变。 */
export async function readProjectWorkflowList(pool:Pool,sql:string,projectId:string,pageSize?:number,offset=0){
 const projection=projectWorkflowColumns.map(column=>`workflow_items.${column}`).join(',');
 const hasInnerLimit=sql.includes('LIMIT $2 OFFSET $3');
 const result=await pool.query(`SELECT COALESCE(jsonb_agg(jsonb_build_array(${projection})),'[]'::jsonb) AS items FROM (${sql}${pageSize===undefined||hasInnerLimit?'':' LIMIT $2 OFFSET $3'}) workflow_items`,pageSize===undefined?[projectId]:[projectId,pageSize+1,offset]);
 const rows=(result.rows[0]?.items??result.rows).map((item:any)=>{
  if(!Array.isArray(item))return item;
  const row=Object.fromEntries(projectWorkflowColumns.map((column,index)=>[column,item[index]]));
  if(typeof row.created_at==='string')row.created_at=new Date(row.created_at);
  return row;
 });
 return{...result,rows,rowCount:rows.length};
}

/** 列表只取步骤状态与活动/已出题标记；完整执行记录在用户打开详情时再读取。 */
export async function readProjectWorkflowViews(pool:Pool,projectId:string,ids:string[],snapshot?:{states:Awaited<ReturnType<typeof readProjectWorkflowStepRows>>;hasAuthored:Map<string,boolean>}):Promise<Record<string,ProjectWorkflowView>>{
 try{
  if(snapshot)return projectWorkflowViewsFromSnapshot(snapshot,ids);
  const [states,attemptSummary]=await Promise.all([
   readProjectWorkflowStepRows(pool,projectId,ids),
   pool.query(`SELECT a.workflow_id,
     COALESCE(bool_or(a.ordinal=4 AND a.status='succeeded'),false) AS has_authored
    FROM ai_distill.step_attempts a JOIN ai_distill.workflows w ON w.id=a.workflow_id
    WHERE w.project_id=$1 AND w.deleted_at IS NULL AND a.workflow_id=ANY($2::uuid[]) AND a.ordinal IN (1,2,4,8,9)
    GROUP BY a.workflow_id`,[projectId,ids]),
  ]);
  return projectWorkflowViewsFromSnapshot({states,hasAuthored:new Map(attemptSummary.rows.map((row:any)=>[String(row.workflow_id),Boolean(row.has_authored)]))},ids);
 }catch(error){throw error;}
}

/** 项目详情已经读取的步骤状态行和出题标记可直接复用，避免首屏再次扫描同一批工作流。 */
export function projectWorkflowViewsFromSnapshot(snapshot:{states:Awaited<ReturnType<typeof readProjectWorkflowStepRows>>;hasAuthored:Map<string,boolean>},ids:string[]):Record<string,ProjectWorkflowView>{
 const views:Record<string,ProjectWorkflowView>={};
 const rowsByWorkflow=new Map<string,typeof snapshot.states.rows>();
 for(const row of snapshot.states.rows){const id=String(row.workflow_id);const rows=rowsByWorkflow.get(id);if(rows)rows.push(row);else rowsByWorkflow.set(id,[row]);}
 for(const id of ids){
  const rows=rowsByWorkflow.get(id)??[];
  if(!rows.length)continue;
  const map=new Map<number,WorkflowStepState>(rows.map(row=>[row.ordinal,row]));
  const visibleRows=rows.filter(row=>![2,3,5,6,7,10].includes(row.ordinal));
  views[id]={steps:visibleRows.map(row=>{
   const eligibility=workflowStepReadiness(row.ordinal,map),stage=STEP_REGISTRY.find(item=>item.ordinal===row.ordinal)!;
   const extraction=row.ordinal===1&&row.has_pdf&&row.extraction_status!=='skipped';
   return{...row,status:extraction?row.extraction_status??row.status:row.status,error:extraction?row.extraction_error??row.error:row.error,started_at:extraction?row.extraction_started_at??row.started_at:row.started_at,finished_at:extraction?row.extraction_finished_at??row.finished_at:row.finished_at,name:stage.name,display_position:stage.position,ready:eligibility.ready,ready_reason:eligibility.ready?null:eligibility.reason};
  }),attempt_summary:{has_authored:snapshot.hasAuthored.get(id)??false}};
 }
 return views;
}

/** 只返回步骤执行元信息；入库包含内部 PDF 提取尝试，不返回冻结输入或私有结果正文。 */
export async function readWorkflowStepHistory(pool:Pool,id:string,ordinal:number,offset:number){
 const [rows,total]=await Promise.all([
  pool.query("SELECT a.id,a.ordinal,a.attempt,a.status,a.error,a.started_at,a.finished_at FROM ai_distill.step_attempts a WHERE a.workflow_id=$1 AND (a.ordinal=$2 OR ($2=1 AND a.ordinal=2)) ORDER BY a.started_at DESC,a.id DESC LIMIT 20 OFFSET $3",[id,ordinal,offset]),
  pool.query("SELECT count(*)::int AS count FROM ai_distill.step_attempts a WHERE a.workflow_id=$1 AND (a.ordinal=$2 OR ($2=1 AND a.ordinal=2))",[id,ordinal]),
 ]);
 return{attempts:rows.rows,total:Number(total.rows[0]?.count??0),offset,limit:20};
}

export function stepResultProjection(alias:string,content:boolean){
 return `CASE
  WHEN ${alias}.ordinal=9 THEN jsonb_build_object('progress',${alias}.result->'progress','error',jsonb_build_object('reason_code',${alias}.result#>'{error,reason_code}'))
  WHEN ${alias}.ordinal=4 THEN ${content?`(SELECT jsonb_object_agg(key,value) FROM jsonb_each(COALESCE(${alias}.result,'{}'::jsonb)) WHERE key IN ('content_contract','task_metadata','input_files','deliverables','reference_outputs','research_records','task_requirements','content_status','header','question_id','task_name','task_type','question','rubric','answer_approach','reference_answer','reference_files','answer_requirements','question_version','rubric_version','scoring_policy','material_scope_selection'))`:`NULL`}
  WHEN ${alias}.ordinal=8 THEN jsonb_build_object('feishu_sync',CASE WHEN ${alias}.result->'feishu_sync' IS NOT NULL THEN jsonb_build_object('status',${alias}.result#>'{feishu_sync,status}','verification',${alias}.result#>'{feishu_sync,verification}','reason_code',${alias}.result#>'{feishu_sync,reason_code}','url',${alias}.result#>'{feishu_sync,url}','record_id',${alias}.result#>'{feishu_sync,record_id}','attachment_format',${alias}.result#>'{feishu_sync,attachment_format}') ELSE NULL END,
   'feishu_deliveries',(SELECT jsonb_object_agg(receipt.key,jsonb_build_object(
    'status',receipt.value->'status','verification',receipt.value->'verification','reason_code',receipt.value->'reason_code','url',receipt.value->'url','record_id',receipt.value->'record_id','attachment_format',receipt.value->'attachment_format'))
    FROM jsonb_each(CASE WHEN jsonb_typeof(${alias}.result->'feishu_deliveries')='object' THEN ${alias}.result->'feishu_deliveries' ELSE '{}'::jsonb END) receipt))
  ELSE NULL END`;
}

/** 历史只保留最近 20 条摘要；仅投影当前在用工作流步骤。 */
export async function readWorkflowAttempts(pool:Pool,id:string,_content:boolean){
 try{return await pool.query(`WITH selected AS (
  SELECT id FROM (SELECT DISTINCT ON (ordinal) id FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal IN (1,2,4,8,9) ORDER BY ordinal,attempt DESC) latest
  UNION SELECT id FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal IN (1,2,4,8,9) AND status IN ('waiting','running')
  UNION SELECT id FROM (SELECT id FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal=4 AND status='succeeded' ORDER BY attempt DESC LIMIT 1) authored
  UNION SELECT id FROM (SELECT id FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal IN (1,2,4,8,9) ORDER BY started_at DESC,id DESC LIMIT 20) recent
 ) SELECT a.id,a.ordinal,a.status,a.error,a.started_at,a.finished_at,
  CASE WHEN a.ordinal=4 THEN jsonb_build_object('skill_path',a.input#>>'{project_prompt,skill_path}') ELSE NULL END AS input,
  NULL AS config,
  CASE WHEN a.ordinal=9 THEN jsonb_build_object('progress',a.result->'progress') WHEN a.ordinal=2 THEN jsonb_build_object('issues',a.result->'issues') ELSE NULL END AS result
 FROM ai_distill.step_attempts a JOIN selected ON selected.id=a.id WHERE a.ordinal IN (1,2,4,8,9) ORDER BY a.ordinal,a.attempt`,[id]);}catch(error){throw error;}
}
