/**
 * 职责：出题队列：冻结步骤设置、可选项目目标、当前有效 Skill 与题目来源附件，执行出题并保存结果。
 * 关键方法与用途：`enqueueAuthoring()` 创建冻结输入任务；`runNextAuthoring()` 消费任务并提交当前版本结果。
 * 使用场景：`app.ts` 负责用户派发，`worker.ts` 负责后台消费和结果提交；新输入不向 Codex 暴露原始附件路径。
 */
import {resolveProjectPath,storageDirectory} from '../paths';
import {emitProjectLifecycle as emitLifecycle} from '../lifecycle';
import {projectStepPolicies,resolveStepProjectKey} from '../lifecycle/steps';
import {customStepRegistry,invalidateDownstreamCustomSteps,readLatestCustomRepairEvaluation,runBeforeAnchorGates} from '../custom-steps';
import {ensureCageToolsSyncedForAuthoring} from '../project-cage/cage-tools-sync';
import {materializeRegisteredBeforeGateInputs,resolveRegisteredBeforeGateTextMaterials} from '../project-cage/pre-authoring-lock';
import {purifyMaterialText} from '../../shared/scan-noise';
import {startAttemptHeartbeat} from '../attempt-heartbeat';
import { readCurrentAuthoringResult } from './current-result';
import {assertWorkflowNotArchived} from '../workflow-archive-guard';
import {notifyLocalBusinessCommit,localQueueEnabled,supersedeForeignPending,releaseRolledBackRegistrations,confirmCommittedLocalRegistrations,currentLocalQueueRoot,forgetLocalRegistrations,registerLocalJob,localClaimSql,localWaitingSql,deferLocalPublication,cachedExternalCall,resumeStepFailure,readStepFailure,saveStepFailure,RecordedStepFailure} from '../execution-queue/runtime';
import {watchTaskCancellation} from '../task-signal';
import type {Pool,PoolClient} from 'pg';
import {runExternalCall} from '../external-call';
import {isRegisteredAgentProvider,resolveAgentDriver,runAgent} from '../agent';
import {DEFAULT_AUTHORING_SETTINGS} from '../system-step-prompts';
import {classifyLogError,enterLogContext,logEvent,withLogContext} from '../logging';
import {mergeCodexDefaults,readProjectAgentDefaults} from '../agent/config';
import {HTTPException} from 'hono/http-exception';
import {createHash} from 'node:crypto';
import {lstat,mkdir,realpath,rm,writeFile} from 'node:fs/promises';
import {dirname,join,relative,resolve} from 'node:path';
import {validateStepConfigForExecution} from '../project-folders';
import {validateWebAgentSettings,type WebAgentSettings} from '../../shared/web-agent';
import {CODEX_GOAL_MAX_CHARS,isAuthoringMode,type AuthoringMode} from '../../shared/step-registry';
import {geminiAuthoringExecutor} from '../web-agent/gemini-native/bridge';
import {boundProject} from '../web-agent/gemini-native/skills';
import {webAuthoringExecutor} from '../web-executors/authoring';
import {readRuleFile,readProjectPrompt,resolveAuthoringProjectSkill,scanProjectPrompt,verifyRuleSnapshot,type ProjectPromptSnapshot} from '../rule-files';
import {freezeStageHooks,recoverInterruptedStageHooks,executeWithStageHooks,prepareCommittedStageHooks,runCommittedStageHooks,StageHookError,type FrozenStageHooks} from '../lifecycle/scripts';
import {canonicalJson,validateWorkflowConfig,type ScoringPolicy} from '../../shared/workflow-config';
import {readCurrentRedactionForDocx,readOriginalFilesForDelivery} from '../materials/redacted-docx-export';
import {hookAdditionText} from '../workflow-hooks';
import {AUTHORING_FIXED_PROMPT,DEFAULT_STEP_PROMPTS,defaultSolutionAnchors,SOLUTION_ANCHOR_PROMPT} from '../../shared/step-prompts';

function isTransientDbError(err: unknown) {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /connection|terminated|timeout|ECONNRESET|ETIMEDOUT|EPIPE|not queryable|pool/i.test(msg);
}

/** 对瞬时连接断开/超时做最多 3 次事务重试并销毁坏连接，避免已出好的题丢弃或状态卡死在 running。 */
async function withRetryableTx(pool: Pool, action: (tx: PoolClient) => Promise<void>) {
    for (let attempt = 1; attempt <= 3; attempt++) {
        const tx = await pool.connect();
        let txErr: Error | undefined;
        try {
            await tx.query('BEGIN');
            await action(tx);
            await tx.query('COMMIT');
            forgetLocalRegistrations(tx);
            return;
        }
        catch (err) {
            txErr = err instanceof Error ? err : new Error(String(err));
            try {
                await tx.query('ROLLBACK');
            }
            catch { /* 连接已断开时忽略回滚异常，交由 release(txErr) 销毁坏连接 */ }
            await releaseRolledBackRegistrations(tx);
            if (attempt < 3 && isTransientDbError(err)) {
                await new Promise(r => setTimeout(r, 1000 * attempt));
                continue;
            }
            throw err;
        }
        finally {
            tx.release(txErr);
        }
    }
}
import type {QuestionMaterialOrigin} from '../../shared/material-library';
import {readQuestionMaterials,type QuestionMaterials} from '../question-materials';
import {syncWorkflowMaterialScope} from '../material-library/preparation';
import type {MaterialScopeContext} from '../../shared/material-preparation-result';
import type {AuthoringMaterialBundleContext} from '../../shared/material-bundle';
import {renderPublicQuestionPackage,runAuthoring,FRESH_AUTHORING_CONTRACT,type AuthoringResult,type AuthoringRule} from './executor';
import type {AnswerToolPolicy} from '../../shared/types';

const hash=(value:Uint8Array|string)=>createHash('sha256').update(value).digest('hex');

/** 只在 Goal 派发时读取主项目目标。缺省沿用冻结 Skill 入口，损坏的目标不可静默回退。 */
async function freezeProjectGoal(root:string,skillPath:string,provider:string){
 const file=await lstat(join(root,'GOAL.md')).catch((error:NodeJS.ErrnoException)=>{
  if(error.code!=='ENOENT')throw error;
  return undefined;
 });
 if(file&&!file.isFile())throw new HTTPException(409,{message:'GOAL.md 必须是普通文件，不支持目录或符号链接'});
 if(!file&&provider!=='codex')return;
 const name=file?'GOAL.md':'SKILL.md';
 const bytes=await readRuleFile(file?root:skillPath,name);
 let text:string;
 try{
  text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
 }catch{
  throw new HTTPException(409,{message:`${name} 须为有效 UTF-8 文本`});
 }
 if(!text.trim()||text.includes('\0'))throw new HTTPException(409,{message:`${name} 须为非空目标文本`});
 if(provider==='codex'&&Array.from(text).length>CODEX_GOAL_MAX_CHARS){
  throw new HTTPException(409,{message:`Codex Goal 的 ${name} 超过 ${CODEX_GOAL_MAX_CHARS} 字符，请精简主项目 GOAL.md`});
 }
 if(file)return {text,sha256:hash(bytes)};
}
const stableDesignContext=(context:NonNullable<FrozenInput['design_context']>)=>({...('scenario'in context?{scenario:context.scenario}:{}),...('role_perspective'in context?{role_perspective:context.role_perspective}:{}),...('target_level'in context?{target_level:context.target_level}:{}),...('question_tags'in context?{question_tags:context.question_tags}:{})});
const workflowSql="SELECT w.*,p.name AS project_name,p.local_skill_path,p.material_root,p.workspace_path,p.parent_name,p.material_backend,EXISTS(SELECT 1 FROM ai_distill.question_library_sources qls WHERE qls.workflow_id=w.id) AS has_library_snapshot,s1.status AS ingestion_status,s9.status AS redaction_status\n FROM ai_distill.workflows w JOIN ai_distill.projects p ON p.id=w.project_id AND p.deleted_at IS NULL\n LEFT JOIN ai_distill.steps s1 ON s1.workflow_id=w.id AND s1.ordinal=1 LEFT JOIN ai_distill.steps s9 ON s9.workflow_id=w.id AND s9.ordinal=9\n WHERE w.id=$1 AND w.deleted_at IS NULL FOR UPDATE OF w";
interface FrozenInput {
 authoring_mode?: AuthoringMode;
 authoring_goal?: {text:string;sha256:string};
 content_contract?:'work_legal_v1';hooks?:FrozenStageHooks;custom_before_gates?:Record<string,Record<string,unknown>>;scoring_policy?:ScoringPolicy;system_authoring_prompt?:string;project_name?:string;answer_capabilities?:AnswerToolPolicy;authoring_contract?:string;title:string;authoring_direction?:string;material_scope?:MaterialScopeContext;material_bundle?:AuthoringMaterialBundleContext;batch_context?:Record<string,unknown>;design_context?:{scenario?:string;role_perspective?:string;target_level?:string;question_tags?:string[]};question_id?:string;source_files?:{name:string;path:string}[];project_prompt?:ProjectPromptSnapshot;rule_version_id?:string;rule_attempt_id?:string;rule_source_digest?:string;rule_snapshot_path?:string;rule_files?:{path:string;sha256:string;size_bytes:number}[];redaction_attempt_id?:string;material_origin?:QuestionMaterialOrigin;materials:{id:string;sha256:string}[];model_materials?:{id:string;sha256:string}[];digest:string
}
const materialIdentity=(input:Pick<FrozenInput,'redaction_attempt_id'|'material_origin'>)=>input.material_origin?.kind==='library_v1'?{material_origin:{kind:input.material_origin.kind,material_mode:input.material_origin.material_mode,...(input.material_origin.material_processing_mode?{material_processing_mode:input.material_origin.material_processing_mode}:{}),...(input.material_origin.bundle_id?{bundle_id:input.material_origin.bundle_id}:{}),package_id:input.material_origin.package_id,revision_id:input.material_origin.revision_id,redaction_id:input.material_origin.redaction_id,snapshot_digest:input.material_origin.snapshot_digest}}:{redaction_attempt_id:input.material_origin?.kind==='legacy'?input.material_origin.redaction_attempt_id:input.redaction_attempt_id};
const designContext=(workflow:any)=>{const context={...(workflow.scenario?{scenario:String(workflow.scenario)}:{}),...(workflow.role_perspective?{role_perspective:String(workflow.role_perspective)}:{}),...(workflow.target_level?{target_level:String(workflow.target_level)}:{}),...(Array.isArray(workflow.question_tags)&&workflow.question_tags.length?{question_tags:workflow.question_tags.map(String)}:{})};return Object.keys(context).length?context:undefined;};
const sourceFiles=(workflow:any):{name:string;path:string}[]=>Array.isArray(workflow.source_manifest)?workflow.source_manifest.filter((file:any)=>typeof file?.name==='string'&&typeof file?.path==='string').map((file:any)=>({name:file.name,path:file.path})):[];
const questionId=(workflow:any)=>typeof workflow.source_key==='string'&&workflow.source_key.trim()?workflow.source_key:workflow.title;

/**
 * 历史冻结摘要不变量：JSON.stringify 使用对象属性插入顺序参与 SHA-256。
 * prefix -> 规则来源分支(rule_version_id 或 project_prompt) -> suffix 的字段顺序与省略条件严禁重排、合并或字母序排序。
 */
const inputDigestPrefix=(input:Omit<FrozenInput,'digest'>)=>({
 ...(input.content_contract?{content_contract:input.content_contract}:{}),
 ...(input.system_authoring_prompt?{system_authoring_prompt:input.system_authoring_prompt}:{}),
 ...(input.project_name!==undefined?{project_name:input.project_name}:{}),
 ...(input.answer_capabilities?{answer_capabilities:input.answer_capabilities}:{}),
 title:input.title,
 ...(input.design_context?{design_context:stableDesignContext(input.design_context)}:{}),
 ...(input.authoring_direction?{authoring_direction:input.authoring_direction}:{}),
 ...(input.question_id?{question_id:input.question_id}:{}),
 ...(input.source_files?{source_files:input.source_files}:{}),
});
const inputDigestSuffix=(input:Omit<FrozenInput,'digest'>)=>({
 ...materialIdentity(input),
 materials:input.materials.map(item=>({id:item.id,sha256:item.sha256})),
 ...(input.model_materials?{model_materials:input.model_materials.map(item=>({id:item.id,sha256:item.sha256}))}:{}),
 ...(input.material_scope?{material_scope:JSON.parse(canonicalJson(input.material_scope))}:{}),
 ...(input.material_bundle?{material_bundle:JSON.parse(canonicalJson(input.material_bundle))}:{}),
 ...(input.batch_context?{batch_context:JSON.parse(canonicalJson({...input.batch_context,captured_at:undefined}))}:{}),
 ...(input.authoring_contract?{authoring_contract:input.authoring_contract}:{}),
 ...(input.scoring_policy?{scoring_policy:JSON.parse(canonicalJson(input.scoring_policy))}:{}),
 ...(input.hooks?{hooks:JSON.parse(canonicalJson(input.hooks))}:{}),
 ...(input.custom_before_gates?{custom_before_gates:JSON.parse(canonicalJson(input.custom_before_gates))}:{}),
 ...(input.authoring_mode?{authoring_mode:input.authoring_mode}:{}),
 ...(input.authoring_goal?{authoring_goal_sha256:input.authoring_goal.sha256}:{}),
});
export const inputDigest = (input: Omit<FrozenInput, 'digest'>) => hash(JSON.stringify(input.rule_version_id ? {
    ...inputDigestPrefix(input),
    rule_version_id: input.rule_version_id,
    rule_attempt_id: input.rule_attempt_id,
    rule_source_digest: input.rule_source_digest,
    rule_snapshot_path: input.rule_snapshot_path,
    rule_files: (input.rule_files ?? []).map(file => ({ path: file.path, sha256: file.sha256, size_bytes: file.size_bytes })),
    ...inputDigestSuffix(input),
} : {
    ...inputDigestPrefix(input),
    project_prompt: input.project_prompt ? { workspace_path: input.project_prompt.workspace_path, skill_path: input.project_prompt.skill_path, source_digest: input.project_prompt.source_digest, files: input.project_prompt.files.map(file => ({ path: file.path, sha256: file.sha256, size_bytes: file.size_bytes })) } : null,
    ...inputDigestSuffix(input),
}));

async function readRawPassthroughMeta(
 db:Pick<Pool,'query'>,
 workflowId:string,
 options?:{allowUnorganizedOriginalFallback?:boolean;storageRoot?:string},
){
 const row=(await db.query('SELECT snapshot_manifest FROM ai_distill.question_library_sources WHERE workflow_id=$1',[workflowId]).catch(()=>({rows:[]}))).rows[0];
 const manifest=row?.snapshot_manifest;
 if(!Array.isArray(manifest?.files)||!manifest.files.length)return undefined;
 const expected=manifest.files.map((f:any)=>({material_id:String(f.material_id),original_name:String(f.original_name),sha256:String(f.source_sha256)}));
 if(manifest?.origin?.raw_passthrough===true){
  const matRows=(await db.query('SELECT id,original_name,sha256,size_bytes FROM ai_distill.materials WHERE workflow_id=$1 AND deleted_at IS NULL',[workflowId])).rows;
  const byId=new Map<string,any>(matRows.map((r:any)=>[String(r.id),r]));
  const gateRawFiles=expected.map((item:{material_id:string;original_name:string;sha256:string})=>{
   const mat=byId.get(item.material_id);
   if(!mat||String(mat.original_name)!==item.original_name||String(mat.sha256)!==item.sha256)throw new HTTPException(409,{message:'原件直通快照与题目原件记录不一致'});
   return{material_id:item.material_id,name:item.original_name,sha256:item.sha256,size_bytes:Number(mat.size_bytes)};
  });
  return{expected,gateRawFiles};
 }
 if(
  options?.allowUnorganizedOriginalFallback&&
  manifest?.origin?.material_mode==='original'&&
  !manifest?.material_scope&&
  manifest?.version!==3&&
  manifest?.version!==4
 ){
  const verified=await readOriginalFilesForDelivery(db as Pool,workflowId,options.storageRoot??storageDirectory(),expected).catch(()=>undefined);
  if(verified&&verified.length===expected.length){
   const gateRawFiles=verified.map(f=>({material_id:f.material_id,name:f.name,sha256:f.sha256,size_bytes:f.bytes.byteLength}));
   return{expected,gateRawFiles,verified};
  }
 }
 return undefined;
}

async function basePrerequisites(db:PoolClient,id:string){
 const workflow=(await db.query(workflowSql,[id])).rows[0];
 if(!workflow)throw new HTTPException(404,{message:'工作流不存在'});
 if(workflow.workflow_kind==='material_package')throw new HTTPException(409,{message:'材料包只执行入库和脱敏，请先创建题目'});
 if(workflow.material_backend==='library_v1'||workflow.has_library_snapshot){
  const source=await readQuestionMaterials(db,id);
  if(source.origin.kind!=='library_v1')throw new HTTPException(409,{message:'共享材料题目来源类型无效'});
  if(source.model_attachments&&!source.model_attachments.length)throw new HTTPException(409,{message:'材料整理结果中没有可供模型读取的文书正文'});
  return{workflow,redaction:null,origin:source.origin,loaded_materials:source,material_scope:source.material_scope,material_bundle:source.material_bundle,materials:source.attachments.map(({id,sha256})=>({id,sha256})),...(source.model_attachments?{model_materials:source.model_attachments.map(({id,sha256})=>({id,sha256}))}:{}),source_files:sourceFiles(workflow)};
 }
 if(workflow.ingestion_status!=='succeeded'||workflow.redaction_status!=='succeeded')throw new HTTPException(409,{message:'请先完成当前附件入库与脱敏'});
 const redaction=(await db.query("SELECT id FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal=9 AND status='succeeded' ORDER BY attempt DESC LIMIT 1",[id])).rows[0];
 if(!redaction)throw new HTTPException(409,{message:'当前题目没有成功的脱敏记录'});
 const artifacts=await db.query("SELECT ar.id,ar.sha256 FROM ai_distill.artifacts ar WHERE ar.workflow_id=$1 AND ar.attempt_id=$2 AND ar.kind='redacted_markdown' ORDER BY ar.created_at,ar.id",[id,redaction.id]);
 if(!artifacts.rowCount||artifacts.rows.some(row=>typeof row.sha256!=='string'||! /^[a-f0-9]{64}$/.test(row.sha256)))throw new HTTPException(409,{message:'当前版本没有可用于出题的脱敏文本'});
 return {workflow,redaction,origin:{kind:'legacy',redaction_attempt_id:String(redaction.id)} as QuestionMaterialOrigin,materials:artifacts.rows as {id:string;sha256:string}[]};
}
async function prerequisites(db:PoolClient,id:string,skillPath?:string){
 const source=await basePrerequisites(db,id),workflow=source.workflow;
 const explicit=skillPath?.trim()||undefined;
 let inherited=explicit;
 if(!inherited){
  const prev=(await db.query("SELECT input->'project_prompt'->>'skill_path' AS skill_path FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal=4 ORDER BY attempt DESC LIMIT 1",[id])).rows[0]?.skill_path;
  if(typeof prev==='string'&&prev.trim())inherited=prev.trim();
 }
 let skill:Awaited<ReturnType<typeof resolveAuthoringProjectSkill>>;
 try{
  skill=await resolveAuthoringProjectSkill(workflow,inherited);
 }catch(err){
  if(explicit)throw err;
  skill=await resolveAuthoringProjectSkill(workflow);
 }
 await ensureCageToolsSyncedForAuthoring(skill.hooks_root);
 const project_prompt=await scanProjectPrompt(workflow.workspace_path??(workflow.material_root?dirname(workflow.material_root):skill.hooks_root),skill.path);
 return{...source,skill_path:skill.path,hooks_root:skill.hooks_root,project_prompt};
}
async function legacyRules(db:PoolClient,id:string,workflow:any){
 const rules=(await db.query("SELECT id,result FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal=3 AND status='succeeded' ORDER BY attempt DESC LIMIT 1",[id])).rows[0];
 if(!rules||rules.result?.rule_version_id!==workflow.rule_version_id||typeof rules.result?.source_digest!=='string'||!Array.isArray(rules.result?.files)||!rules.result?.snapshot_path)throw new HTTPException(409,{message:'旧任务绑定的规则快照不完整'});
 return rules;
}

const scopeKey=(direction:string,scene:string)=>canonicalJson([direction.normalize('NFKC').trim().toLocaleLowerCase(),scene.normalize('NFKC').trim().toLocaleLowerCase()]);
export async function saveMaterialScopeSelection(db:PoolClient,projectId:string,workflowId:string,attemptId:string,selection:any){
 const exists=(await db.query("SELECT to_regclass('ai_distill.question_material_scope_uses') IS NOT NULL AS available")).rows[0]?.available===true;
 if(!exists)return;
 if(!selection||typeof selection!=='object')return;
 await db.query("SELECT pg_advisory_xact_lock(hashtext('material-scope:'||$1))",[projectId]);
 await db.query('DELETE FROM ai_distill.question_material_scope_uses WHERE workflow_id=$1',[workflowId]);
 const choices=[selection,...(Array.isArray(selection.additional_combinations)?selection.additional_combinations:[])];
 for(const choice of choices){
  if(typeof choice?.direction!=='string'||!choice.direction.trim()||!Array.isArray(choice.scenes))continue;
  const unique=new Map<string,string>();for(const scene of choice.scenes)if(typeof scene==='string'&&scene.trim())unique.set(scopeKey(choice.direction,scene),scene.trim());
  for(const [key,scene] of unique)await db.query(`INSERT INTO ai_distill.question_material_scope_uses(project_id,workflow_id,attempt_id,direction,scene,scope_key)
   VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(project_id,scope_key) DO NOTHING`,[projectId,workflowId,attemptId,choice.direction.trim(),scene,hash(key)]);
 }
}
export const MAX_USED_COMBINATIONS=300;
async function freezeMaterialScope(db:PoolClient,projectId:string,workflowId:string,prepared:any):Promise<MaterialScopeContext|undefined>{
 if(!prepared||prepared.result?.format!=='material-preparation-v2')return undefined;
 const rows=(await db.query(`SELECT s.result->'material_scope_selection' AS selection
 FROM ai_distill.steps s JOIN ai_distill.workflows w ON w.id=s.workflow_id
 WHERE w.project_id=$1 AND w.id<>$2 AND w.deleted_at IS NULL
 AND s.ordinal=4 AND s.status='succeeded' ORDER BY w.id`,[projectId,workflowId])).rows;
 const used=new Map<string,{direction:string;scene:string}>();
 for(const row of rows){
  const primary=row.selection;if(!primary||typeof primary!=='object'||Array.isArray(primary))continue;
  for(const item of [primary,...(Array.isArray(primary.additional_combinations)?primary.additional_combinations:[])]){
   if(!item||typeof item.direction!=='string'||!item.direction.trim()||!Array.isArray(item.scenes))continue;
   const direction=item.direction.trim();
   for(const rawScene of item.scenes){
    if(typeof rawScene!=='string'||!rawScene.trim())continue;
    const scene=rawScene.trim();used.set(scopeKey(direction,scene),{direction,scene});
    if(used.size>=MAX_USED_COMBINATIONS)break;
   }
   if(used.size>=MAX_USED_COMBINATIONS)break;
  }
  if(used.size>=MAX_USED_COMBINATIONS)break;
 }
 return{preparation_id:String(prepared.preparation_id),result:prepared.result,used_combinations:[...used.values()]};
}

/**
 * 校验当前有效Skill与题目冻结来源后，固定题目、附件清单和步骤配置并创建 ordinal 4 尝试。
 * 相同输入的活动任务会复用；出题成功后再次点击会新建尝试，并使后续结果失效。
 */
/** 把项目步骤配置转成网页出题配置：保留提示词/流程/材料模式/超时，去掉Codex模型字段。 */
function webStepConfig(raw:unknown,web:WebAgentSettings){
 const {model:_model,reasoning_effort:_effort,provider:_provider,web:_web,...rest}=(raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{}) as Record<string,unknown>;
 void _model;void _effort;void _provider;void _web;
 return{...rest,provider:'web',web};
}
export interface AuthoringDispatchOptions {
 web?: WebAgentSettings;
 provider?: 'codex' | 'agy' | string;
 model?: string;
 reasoning_effort?: string;
 prompt?: string;
 timeout_ms?: number | null;
 skip_repair_evaluation?: boolean;
 skill_path?: string;
 authoring_mode?: AuthoringMode;
}
/** options.web：仅本次派发改用网页Agent出题；options.provider/model/reasoning_effort：显式覆盖出题执行后端，避免读取数据库默认配置。 */
export async function enqueueAuthoring(pool:Pool,id:string,options?:AuthoringDispatchOptions,batch?:{attempt:string;project:string;skip_existing_success?:boolean;source?:{package_id?:string|null;revision_id?:string|null;redaction_id?:string|null;preparation_id?:string;bundle_id?:string}}){
 const db=await pool.connect();
 try{
  await db.query('BEGIN');
  if(batch){
   const replay=await db.query('SELECT id FROM ai_distill.step_attempts WHERE id=$1 AND workflow_id=$2 AND ordinal=4',[batch.attempt,id]);
   if(replay.rowCount){await db.query('COMMIT');return{id:batch.attempt,reused:true};}
  }
  if(batch?.skip_existing_success){
   const locked=await db.query('SELECT id FROM ai_distill.workflows WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL FOR UPDATE',[id,batch.project]);
   if(!locked.rowCount)throw new HTTPException(409,{message:'批次题目与期次不匹配'});
   const current=await readCurrentAuthoringResult(db,id);
   if(current){await db.query('COMMIT');return{id:current.id,reused:true};}
  }
  await assertWorkflowNotArchived(db,id);await syncWorkflowMaterialScope(db,id);const source=await prerequisites(db,id,options?.skill_path);
  if(batch){
   const expected=batch.source,origin=source.origin;
   if(source.workflow.project_id!==batch.project||expected&&(origin.kind!=='library_v1'||
    (['package_id','revision_id','redaction_id','bundle_id'] as const).some(k=>expected[k]!==undefined&&expected[k]!==(origin[k]??undefined))||
    expected.preparation_id!==undefined&&expected.preparation_id!==('loaded_materials' in source?source.loaded_materials?.material_scope?.preparation_id:undefined)))
    throw new HTTPException(409,{message:'批次指定的期次、材料来源或整理结果与题目快照不一致'});
  }
  const optProvider=options?.provider?(options.provider.trim().toLowerCase()==='antigravity'?'agy':options.provider.trim().toLowerCase()):undefined;
  const hasExplicitAgent=Boolean(optProvider||options?.model||options?.reasoning_effort);
  const overrideAgentAndPrompt=Boolean(hasExplicitAgent&&options?.prompt);
  // 显式模型和提示词可以替代旧配置，但本期的锚点选择仍须随本次任务冻结。
  const stepConfigRows=(await db.query('SELECT ordinal,config FROM ai_distill.project_step_configs WHERE project_id=$1 AND ordinal=4',[source.workflow.project_id])).rows;
  const savedConfig=stepConfigRows[0]?.config;
  const raw=overrideAgentAndPrompt?{solution_anchors:savedConfig?.solution_anchors}:savedConfig;
  let mergedConfig:Record<string,unknown>;
  if(options?.web){
   mergedConfig=webStepConfig(raw,options.web);
   if(options.timeout_ms!==undefined)mergedConfig.timeout_ms=options.timeout_ms;
  }else if(hasExplicitAgent){
   const {model:_dbModel,reasoning_effort:_dbEffort,provider:_dbProvider,web:_dbWeb,...restRaw}=(raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{}) as Record<string,unknown>;
   void _dbModel;void _dbEffort;void _dbProvider;void _dbWeb;
   const inferredProvider=optProvider??(options?.model?(()=>{try{return resolveAgentDriver(options.model).driver.id;}catch{return 'codex';}})():'codex');
   const providerDefaults=inferredProvider==='agy'
    ?{model:'agy:gemini-4-neon',reasoning_effort:'high'}
    :DEFAULT_AUTHORING_SETTINGS;
   const resolvedModel=options?.model??providerDefaults.model;
   const resolvedEffort=options?.reasoning_effort??providerDefaults.reasoning_effort;
   mergedConfig={
    ...restRaw,
    provider:inferredProvider,
    model:resolvedModel,
    reasoning_effort:resolvedEffort,
    ...(options?.prompt?{prompt:options.prompt}:{}),
    ...(options?.timeout_ms!==undefined?{timeout_ms:options.timeout_ms}:{}),
   };
  }else if(raw?.provider==='web'){
   mergedConfig=raw;
  }else{
   const defaults=await readProjectAgentDefaults(db,source.workflow.project_id);
   mergedConfig=mergeCodexDefaults(raw,defaults);
   if(options?.prompt)mergedConfig.prompt=options.prompt;
   if(options?.timeout_ms!==undefined)mergedConfig.timeout_ms=options.timeout_ms;
  }
  const config=validateStepConfigForExecution(4,mergedConfig);
  const mode=options?.authoring_mode;
  if(mode!==undefined){
   if(!isAuthoringMode(mode)||!['codex','agy'].includes(config.provider)){
    throw new HTTPException(400,{message:'authoring_mode 仅支持本地 Codex / AGY 的 standard、goal、fork'});
   }
  }
  const projectGoal=mode==='goal'?await freezeProjectGoal(source.hooks_root,source.project_prompt.skill_path,config.provider):undefined;
  // 旧任务消费时不再查当前默认值。网页作者没有可持久读写的本机工作区。
  const useAnchors=config.provider!=='web' && (config.solution_anchors??defaultSolutionAnchors(source.workflow.parent_name,source.workflow.project_name));
  if(useAnchors || config.solution_anchors!==undefined)config.solution_anchors=useAnchors;
  const systemPrompt=useAnchors?AUTHORING_FIXED_PROMPT+'\n\n'+SOLUTION_ANCHOR_PROMPT:AUTHORING_FIXED_PROMPT;
  const answerCapabilities:AnswerToolPolicy={server_tools:[],local_tools:[]};
  const stepWorkflow=config.workflow;
  const scoringPolicy:ScoringPolicy|undefined=stepWorkflow?.contract==='model_report_v1'?{contract:stepWorkflow.contract,rules_text:stepWorkflow.rules_text,reference_answer:stepWorkflow.reference_answer}:stepWorkflow?.content_contract==='work_legal_v1'?{contract:'model_report_v1',rules_text:'',reference_answer:'none'}:undefined;
  if(batch&&config.provider==='web')throw new HTTPException(409,{message:'本批使用 Agent 槽，请指定 Agent 出题模型'});
  if(config.provider==='web'&&!localQueueEnabled())throw new HTTPException(409,{message:'网页Agent出题需要本机独立队列（EXECUTION_QUEUE_MODE=local）'});
  if(config.provider==='web'&&config.web.mode==='offline'&&config.web.task!=='author-'+id.toLowerCase()){
   throw new HTTPException(409,{message:'离线出题任务键必须绑定本题工作流'});
  }
  const hooks=await freezeStageHooks(source.hooks_root,config.workflow);
  const loggingConfig=(config.provider==='web'?{model:`web:${config.web.provider}`,provider:'web'}:{model:config.model,reasoning_effort:config.reasoning_effort,provider:config.provider}) as {model?:string;reasoning_effort?:string;provider?:string};
  const projectKey=resolveStepProjectKey({parent_name:source.workflow.parent_name,project_name:source.workflow.project_name});
  const loadedMaterials='loaded_materials'in source?source.loaded_materials:undefined;
  if(config.provider==='web'&&config.web.mode==='gemini-native'){
   if(hasExplicitAgent||options?.prompt)throw new HTTPException(400,{message:'Gemini 原生出题不能混用 Agent 参数'});
   const project=await boundProject(source.project_prompt.files);
   if(project!==projectKey)throw new HTTPException(409,{message:'Gemini Skill 与主项目不匹配'});
  }
  // 只控制作者参考输入。原整理快照仍用于可见范围、来源校验与前置文件锁。
  const materialScope=projectStepPolicies.includePreparationAdvice.execute(projectKey)
   ?await freezeMaterialScope(db,source.workflow.project_id,id,loadedMaterials?.material_scope)
   :undefined;
  const fallbackDocx=loadedMaterials&&loadedMaterials.attachments.length===1&&!loadedMaterials.attachments[0]?.prepared_documents?await readCurrentRedactionForDocx(db,id).catch(()=>undefined):undefined;
  const fallbackPreparedDocs=fallbackDocx&&'prepared_documents'in fallbackDocx&&Array.isArray(fallbackDocx.prepared_documents)?fallbackDocx.prepared_documents:undefined;
  const hasOrganizedDocs=Boolean(loadedMaterials&&(loadedMaterials.material_scope||(loadedMaterials.origin.kind==='library_v1'&&loadedMaterials.origin.material_mode==='redacted')||loadedMaterials.attachments.some(a=>a.prepared_documents?.length)||fallbackPreparedDocs?.length));
  const hasBeforeGateDefs=customStepRegistry.listForProject(projectKey,{ordinal:4,placement:'before'}).length>0;
  const gateMaterials=loadedMaterials?loadedMaterials.attachments.map(att=>{const docs=att.prepared_documents??fallbackPreparedDocs;return{id:att.id,sha256:att.sha256,text:att.content,source_names:att.source_names,...(hasOrganizedDocs&&docs?{prepared_documents:docs}:{})};}) : source.materials;
  const gateModelMaterials=loadedMaterials?.model_attachments?loadedMaterials.model_attachments.map(att=>{const docs=att.prepared_documents??fallbackPreparedDocs;return{id:att.id,sha256:att.sha256,text:att.content,source_names:att.source_names,...(hasOrganizedDocs&&docs?{prepared_documents:docs}:{})};}) : ('model_materials'in source?source.model_materials:undefined);
  const rawMeta=source.origin.kind==='library_v1'&&source.origin.material_mode==='original'?await readRawPassthroughMeta(db,id,{allowUnorganizedOriginalFallback:hasBeforeGateDefs&&!hasOrganizedDocs,storageRoot:storageDirectory()}):undefined;
  const baseBeforeGates=await runBeforeAnchorGates(customStepRegistry,projectKey,4,{project_id:String(source.workflow.project_id),workflow_id:id,materials:gateMaterials,model_materials:gateModelMaterials,...(rawMeta?{raw_files:rawMeta.gateRawFiles}:{}),authoring_direction:typeof source.workflow.authoring_direction==='string'?source.workflow.authoring_direction:null});
  const latestRepairEvaluation=options?.skip_repair_evaluation===true?null:await readLatestCustomRepairEvaluation(db,customStepRegistry,projectKey,id);
  const customBeforeGates=baseBeforeGates||latestRepairEvaluation?{...(baseBeforeGates??{}),...(latestRepairEvaluation?{repair_evaluation:latestRepairEvaluation as unknown as Record<string,unknown>}:{})}:undefined;
  const materialBundle='material_bundle'in source?source.material_bundle:undefined;
  const frozen:Omit<FrozenInput,'digest'>={...(config.workflow?.content_contract?{content_contract:config.workflow.content_contract}:{}),...(hooks?{hooks}:{}),...(customBeforeGates?{custom_before_gates:customBeforeGates}:{}),...(scoringPolicy?{scoring_policy:scoringPolicy}:{}),system_authoring_prompt:systemPrompt,project_name:source.workflow.project_name,answer_capabilities:answerCapabilities,authoring_contract:FRESH_AUTHORING_CONTRACT,title:source.workflow.title,...(designContext(source.workflow)?{design_context:designContext(source.workflow)}:{}),...(source.workflow.authoring_direction?{authoring_direction:source.workflow.authoring_direction}:{}),...(materialScope?{material_scope:materialScope}:{}),...(materialBundle?{material_bundle:materialBundle}:{}),question_id:questionId(source.workflow),source_files:'source_files'in source?source.source_files:sourceFiles(source.workflow),project_prompt:source.project_prompt,...materialIdentity({material_origin:source.origin}),materials:source.materials,...('model_materials'in source&&source.model_materials?{model_materials:source.model_materials}:{})};
  // 不为默认模式新增摘要字段，保留旧任务的身份与复用语义。
  if(mode&&mode!=='standard')frozen.authoring_mode=mode;
  if(projectGoal)frozen.authoring_goal=projectGoal;
  const input:FrozenInput={...frozen,digest:inputDigest(frozen)};
  await supersedeForeignPending(db,{kind:'step',id,ordinal:4});
  const previous=(await db.query("SELECT id FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal=4 AND input->>'digest'=$2 AND config=$3::jsonb AND status IN ('waiting','running') ORDER BY attempt DESC LIMIT 1",[id,input.digest,JSON.stringify(config)])).rows[0];
  if(previous&&batch&&previous.id!==batch.attempt)throw new HTTPException(409,{message:'此题已有另一出题任务'});
  if(previous){await db.query('COMMIT');forgetLocalRegistrations(db);withLogContext({component:'authoring',workflow_id:id,project_id:source.workflow.project_id,ordinal:4,attempt_id:previous.id,operation:'authoring_enqueue',provider:loggingConfig.provider??'codex',model:loggingConfig.model,reasoning_effort:loggingConfig.reasoning_effort},()=>logEvent('attempt.reused',{level:'info',state:'reused'}));return{id:previous.id,reused:true};}
  if((await db.query("SELECT id FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal=4 AND status IN ('waiting','running') LIMIT 1",[id])).rowCount)throw new HTTPException(409,{message:'此题目已有出题任务'});
  const attempt=batch?.attempt??crypto.randomUUID();
  await db.query("INSERT INTO ai_distill.step_attempts(id,workflow_id,ordinal,attempt,status,input,config) SELECT $2,$1::uuid,4,COALESCE(max(attempt),0)+1,'waiting',$3,$4 FROM ai_distill.step_attempts WHERE workflow_id=$1::uuid AND ordinal=4",[id,attempt,JSON.stringify(input),JSON.stringify(config)]);
  await registerLocalJob(db,attempt,'step',config.provider==='web'?'web':'agent','authoring');
  await db.query("UPDATE ai_distill.steps SET implemented=true,status='waiting',result=NULL,error=NULL,started_at=NULL,finished_at=NULL WHERE workflow_id=$1 AND ordinal=4",[id]);
  await db.query("UPDATE ai_distill.steps SET status='waiting',result=NULL,error=NULL,started_at=NULL,finished_at=NULL WHERE workflow_id=$1 AND ordinal=8",[id]);
  await db.query("UPDATE ai_distill.step_attempts SET status='skipped',error='题目更新，后续任务失效',finished_at=now() WHERE workflow_id=$1 AND ordinal=8 AND status IN ('waiting','running')",[id]);
  await invalidateDownstreamCustomSteps(db,currentLocalQueueRoot()??storageDirectory(),customStepRegistry,projectKey,id,4);
  await db.query("UPDATE ai_distill.workflows SET status='waiting' WHERE id=$1",[id]);
  await db.query("UPDATE ai_distill.project_exports SET status='stale',error='题目或评分标准更新',finished_at=now() WHERE project_id=$1 AND status IN ('running','succeeded')",[source.workflow.project_id]);
  await db.query('COMMIT');confirmCommittedLocalRegistrations(db);withLogContext({component:'authoring',workflow_id:id,project_id:source.workflow.project_id,ordinal:4,attempt_id:attempt,operation:'authoring_enqueue',provider:loggingConfig.provider??'codex',model:loggingConfig.model,reasoning_effort:loggingConfig.reasoning_effort},()=>logEvent('attempt.enqueued',{level:'info',state:'waiting',material_count:input.materials.length}));return{id:attempt,reused:false};
 }catch(error){await db.query('ROLLBACK');await releaseRolledBackRegistrations(db);throw error;}finally{db.release();}
}

type CurrentAuthoringBinding=false|{loaded_materials?:QuestionMaterials};
async function currentBindings(db:PoolClient,job:any):Promise<CurrentAuthoringBinding>{
 const workflow=(await db.query('SELECT id,project_id FROM ai_distill.workflows WHERE id=$1 AND deleted_at IS NULL',[job.workflow_id])).rows[0];
 if(!workflow||workflow.project_id!==job.project_id)return false;
 // 材料以题目及附件ID定位；提示词、正文摘要和执行环境变化不阻断已派发任务。
 return job.input.material_origin?.kind==='library_v1'?{loaded_materials:await readQuestionMaterials(db,job.workflow_id)}:{};
}

async function readMaterials(pool:Pool,_root:string,job:any,loaded?:Awaited<ReturnType<typeof readQuestionMaterials>>){
 const result=[];
 if(job.input.material_origin?.kind==='library_v1'){
  const source=loaded??await readQuestionMaterials(pool,job.workflow_id);
  for(const key of ['package_id','revision_id','redaction_id','bundle_id'] as const)if(((source.origin as any)[key]??null)!==(job.input.material_origin[key]??null))throw new Error('材料来源ID不匹配');
  const selected=job.input.model_materials??job.input.materials,available=job.input.model_materials?source.model_attachments:source.attachments;
  for(const item of selected){
   const attachment=available?.find(file=>file.id===item.id);
   if(!attachment||Buffer.byteLength(attachment.content)>30*1024*1024||!attachment.content.trim())throw new Error('stale library material');
   result.push({id:item.id,sha256:item.sha256,text:attachment.content,...(attachment.source_names.length?{source_names:attachment.source_names}:{})});
  }
  if(result.length!==selected.length)throw new Error('incomplete library materials');
  return result;
 }
 for(const item of job.input.materials){
  const row=(await pool.query("SELECT sha256,content,(SELECT input->'materials' FROM ai_distill.step_attempts ra WHERE ra.id=ar.attempt_id) AS sources FROM ai_distill.artifacts ar WHERE id=$1 AND workflow_id=$2 AND attempt_id=$3 AND kind='redacted_markdown'",[item.id,job.workflow_id,job.input.redaction_attempt_id])).rows[0];
  if(!row)throw new Error('stale material');
  if(typeof row.content!=='string')throw new Error('redacted database content missing');
  const bytes=Buffer.from(row.content);if(bytes.length>30*1024*1024)throw new Error('invalid material content');
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(!text.trim())throw new Error('empty material');
  // redacted_markdown 是同次脱敏的合并产物，没有单份 material_id；文件名来自该次冻结来源。
  const source_names=Array.isArray(row.sources)?row.sources.flatMap((source:any)=>typeof source?.original_name==='string'&&source.original_name?[source.original_name]:[]):[];
  result.push({id:item.id,sha256:item.sha256,text,...(source_names.length?{source_names}:{})});
 }
 return result;
}
async function readRules(job:any):Promise<AuthoringRule[]>{
 const root=job.input.rule_snapshot_path,files=job.input.rule_files;
 if(files.some((file:{path:string})=>!file.path.startsWith('skill/')))throw new HTTPException(409,{message:'旧任务包含非 skill 项目资料，请重新出题'});

 const result:AuthoringRule[]=[];
 for(const file of files){const bytes=await readRuleFile(root,file.path);result.push({path:file.path,bytes});}
 if(!result.some(file=>file.path==='skill/SKILL.md'))throw new Error('missing frozen skill');
 return result;
}
async function readProjectContext(job:any):Promise<AuthoringRule[]>{
 if(!job.input?.project_prompt)return readRules(job);
 const files=await readProjectPrompt(job.input.project_prompt);
 if(job.input.authoring_mode&&files.some(file=>hash(file.bytes)!==file.sha256)){
  throw new HTTPException(409,{message:'本次出题绑定的 Skill 内容已变更，请按当前版本重新派发'});
 }
 return files.map(file=>({path:file.path,bytes:file.bytes}));
}
/**
 * 将一次出题错误投影为可持久化的安全终态；不做重试或状态写入。
 * 恢复优先使用原检查点；不得用新的异常包装覆盖第一次失败的原因及结构化结果。
 */
function buildAuthoringFailure(error: unknown, failurePhase: string): import('../execution-queue/store').StepFailure {
    if (error instanceof RecordedStepFailure)
        return { status: 'failed', message: error.failure.message, result: error.failure.result };
    const reasonCode = error && typeof error === 'object' && 'reason_code' in error ? error.reason_code : undefined;
    const safeCode = typeof reasonCode === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(reasonCode) ? reasonCode : null;
    let message: string;
    // 保留历史reason_code的安全消息映射；当前接收不再按作答能力拒收题包。
    if (error instanceof StageHookError)
        message = '项目钩子执行失败，可查看钩子记录后续跑';
    else if (reasonCode === 'authoring_contract_changed')
        message = '普通出题任务契约已更新，请重新派发';
    else if (reasonCode === 'unsupported_answer_requirements')
        message = '被测作答器仅支持文字输入和文字答案，且不调用工具；作者Codex的工具能力不受此限制';
    else
        switch (reasonCode) {
            case 'attachment_reference_invalid':
                message = '出题返回的附件 ID 缺失、重复或不属于本题材料，请检查后重试';
                break;
            case 'result_missing':
                message = '出题会话已结束，但未生成 result.json；请检查本次附件路径和私有执行记录';
                break;
            case 'result_validation_failed':
                message = '出题结果无法转换为可保存的JSON题包，请检查本次私有执行记录';
                break;
            case 'web_offline_pending':
                message = '已导出离线作业台任务，等待交回网页回复';
                break;
            case 'codex_timeout':
                message = '出题执行超过本次时限，未取得可接收的完整结果';
                break;
            case 'incomplete_turn':
                message = '出题会话未完整结束，结果未被接收';
                break;
            default: message = '出题执行失败、取消或输入已变化，可检查后重试';
        }
    const errorCode = error instanceof StageHookError ? 'project_hook_failed' : safeCode;
    return { status: 'failed', message, result: {
            ...(errorCode ? { error_code: errorCode } : {}),
            failure_phase: failurePhase,
        } };
}

type Authorer=(options:Parameters<typeof runAuthoring>[0])=>Promise<AuthoringResult>;
async function stillCurrent(pool:Pool,job:any):Promise<CurrentAuthoringBinding>{
 const db=await pool.connect();try{await db.query('BEGIN');const current=await currentBindings(db,job);await db.query('COMMIT');forgetLocalRegistrations(db);return current;}catch(error){await db.query('ROLLBACK');await releaseRolledBackRegistrations(db);if(error instanceof HTTPException&&[404,409].includes(error.status))return false;throw error;}finally{db.release();}
}
/**
 * 领取当前版本出题尝试，在本次选定的 Skill 目录启动本地作者并保存草稿；作答输入单独筛选题面与附件。
 * 调用前核对冻结输入；返回后直接保存，仅按最新未取消任务身份写回，不复核材料/Skill指纹。
 */
export async function runNextAuthoring(pool: Pool, root: string, author: Authorer = runAuthoring, signal?: AbortSignal, workflowIds?: string[]) {
    if (signal?.aborted)
        return false;
    const db = await pool.connect();
    let job: any, staleRows: any[] = [];
    try {
        await db.query('BEGIN');
        await db.query("SELECT pg_advisory_xact_lock_shared(hashtext('ai_distill-dispatch'))");
        const stale = await db.query(`SELECT a.id,a.workflow_id,a.heartbeat_at,a.input,w.project_id FROM ai_distill.step_attempts a JOIN ai_distill.workflows w ON w.id=a.workflow_id WHERE a.ordinal=4 AND ($1::uuid[] IS NULL OR a.workflow_id=ANY($1)) AND a.status='running' AND COALESCE(a.heartbeat_at,a.started_at)<now()-interval '5 minutes' ${localClaimSql('a', true)}  ORDER BY w.id,a.id FOR UPDATE OF w,a SKIP LOCKED`, [workflowIds?.length ? workflowIds : null]);
        for (const row of stale.rows) {
            await recoverInterruptedStageHooks(db, row);
            const updated = await db.query("UPDATE ai_distill.step_attempts SET status='failed',error='出题进程中断，可重试',finished_at=now() WHERE id=$1 AND status='running' RETURNING id", [row.id]);
            await db.query("UPDATE ai_distill.steps SET status='failed',error='出题进程中断，可重试',finished_at=now() WHERE workflow_id=$1 AND ordinal=4 AND status='running' AND EXISTS(SELECT 1 FROM ai_distill.workflows w WHERE w.id=$1)", [row.workflow_id]);
            if (updated.rowCount)
                staleRows.push(row);
        }
        job = (await db.query(`SELECT a.*,w.project_id FROM ai_distill.step_attempts a JOIN ai_distill.workflows w ON w.id=a.workflow_id WHERE w.deleted_at IS NULL AND EXISTS(SELECT 1 FROM ai_distill.projects p WHERE p.id=w.project_id AND p.deleted_at IS NULL) AND a.ordinal=4 AND ($1::uuid[] IS NULL OR a.workflow_id=ANY($1)) AND ${localWaitingSql('a')} ${localClaimSql('a', false)}  ORDER BY a.started_at,a.id FOR UPDATE OF w,a SKIP LOCKED LIMIT 1`, [workflowIds?.length ? workflowIds : null])).rows[0];
        if (!job) {
            await db.query('COMMIT');forgetLocalRegistrations(db);
            for (const row of staleRows)
                withLogContext({ component: 'authoring', project_id: row.project_id, workflow_id: row.workflow_id, ordinal: 4, attempt_id: row.id, operation: 'authoring' }, () => logEvent('attempt.recovered_interrupted', { level: 'error', state: 'failed', threshold_ms: 300000, ...(row.heartbeat_at ? { last_heartbeat_at: new Date(row.heartbeat_at).toISOString() } : {}) }));
            return false;
        }
        await db.query("UPDATE ai_distill.step_attempts SET status='running',started_at=COALESCE(started_at,now()),heartbeat_at=now() WHERE id=$1", [job.id]);
        if (!readStepFailure())
            await db.query("UPDATE ai_distill.steps SET status='running',error=NULL,started_at=now() WHERE workflow_id=$1 AND ordinal=4", [job.workflow_id]);
        await db.query('COMMIT');forgetLocalRegistrations(db);
    }
    catch (error) {
        await db.query('ROLLBACK');await releaseRolledBackRegistrations(db);
        throw error;
    }
    finally {
        db.release();
    }
    for (const row of staleRows)
        withLogContext({ component: 'authoring', project_id: row.project_id, workflow_id: row.workflow_id, ordinal: 4, attempt_id: row.id, operation: 'authoring' }, () => logEvent('attempt.recovered_interrupted', { level: 'error', state: 'failed', threshold_ms: 300000, ...(row.heartbeat_at ? { last_heartbeat_at: new Date(row.heartbeat_at).toISOString() } : {}) }));
    const restoreLogContext = enterLogContext({ component: 'authoring', workflow_id: job.workflow_id, project_id: job.project_id, ordinal: 4, attempt_id: job.id, operation: 'authoring', provider: job.config?.provider === 'web' ? 'web' : (job.config?.provider ?? 'codex'), model: job.config?.provider === 'web' ? `web:${job.config.web?.provider}` : job.config?.model, reasoning_effort: job.config?.reasoning_effort });
    logEvent('attempt.claimed', { level: 'info', state: 'running' });
    logEvent('attempt.started', { level: 'info', state: 'running', material_count: job.input?.materials?.length ?? 0 });
    const cancellation = watchTaskCancellation(pool, job.id, signal, false);
    signal = cancellation.signal;
    const stopHeartbeat = startAttemptHeartbeat(pool, { component: 'authoring', project_id: job.project_id, workflow_id: job.workflow_id, ordinal: 4, attempt_id: job.id }, '第四步任务心跳写入失败');
    const directory = join(resolve(root), job.workflow_id, job.id);
    let output: string | undefined, packageBytes: Buffer | undefined, failurePhase = 'input_validation';
    try {
        resumeStepFailure();
        const goal=job.input?.authoring_goal;
        if (!job.input || (goal!==undefined && (job.input.authoring_mode!=='goal' || typeof goal?.text!=='string' || hash(goal.text)!==goal.sha256)))
            throw Object.assign(new Error('invalid snapshot'), { reason_code: 'authoring_input_digest_invalid' });
        if (job.input.authoring_contract !== FRESH_AUTHORING_CONTRACT)
            throw Object.assign(new Error('出题任务契约已更新，请重新派发'), { reason_code: 'authoring_contract_changed' });
        const binding = await stillCurrent(pool, job);
        if (!binding)
            throw Object.assign(new Error('stale input'), { reason_code: 'authoring_input_binding_changed' });
        let materials = await readMaterials(pool, root, job, binding.loaded_materials);
        const beforeGateObjs = job.input.custom_before_gates
            ? Object.entries(job.input.custom_before_gates).filter(([k]) => k !== 'repair_evaluation').map(([, v]) => v)
            : [];
        const expectsDbText = beforeGateObjs.some((g: any) => g?.input_mode === 'db_text');
        const expectsRawPassthrough = beforeGateObjs.some((g: any) => g?.input_mode === 'raw_passthrough');
        const expectsBinaryPdfOnly = beforeGateObjs.some(
            (g: any) => g?.input_mode === 'prepared_pdf_hybrid' || g?.input_mode === 'image_pdf',
        );
        const expectsMaterializedGateInputs = beforeGateObjs.some(
            (g: any) => g?.input_mode === 'prepared_docx' || g?.input_mode === 'prepared_pdf_hybrid' || g?.input_mode === 'image_pdf',
        );
        if (expectsDbText && job.input.custom_before_gates) {
            const lm = binding.loaded_materials;
            const sourceAtts = lm ? (job.input.model_materials && lm.model_attachments?.length ? lm.model_attachments : lm.attachments) : [];
            const fbDocx = lm && lm.attachments.length === 1 && !lm.attachments[0]?.prepared_documents
                ? await readCurrentRedactionForDocx(pool, job.workflow_id, root).catch(() => undefined)
                : undefined;
            const fbDocs = fbDocx && 'prepared_documents' in fbDocx && Array.isArray(fbDocx.prepared_documents)
                ? fbDocx.prepared_documents
                : undefined;
            const enriched = materials.map((mat) => {
                const srcAtt = sourceAtts.find((a) => a.id === mat.id);
                const docs = srcAtt?.prepared_documents ?? fbDocs;
                return { ...mat, ...(docs ? { prepared_documents: docs } : {}) };
            });
            const verifiedTextMaterials = resolveRegisteredBeforeGateTextMaterials({
                frozenGates: job.input.custom_before_gates,
                registry: customStepRegistry,
                materials: enriched,
            });
            if (verifiedTextMaterials) {
                materials = verifiedTextMaterials.map(({ prepared_documents: _docs, ...rest }) => rest);
            }
        }
        if (!expectsDbText) {
            // 非 db_text 锁定投影在挂载作者沙盒前统一做确定性纯净化；正文发生变化时同步更新挂载 sha256，确保 author_work.py 清单校验一致。
            materials = materials.map((mat) => {
                const purified = purifyMaterialText(mat.text, { englishOnlyParagraphs: false });
                if (purified !== mat.text && purified.trim()) {
                    return { ...mat, text: purified, sha256: hash(purified) };
                }
                return mat;
            });
        }
        const rawMeta = job.input.material_origin?.kind === 'library_v1' && job.input.material_origin.material_mode === 'original'
            ? await readRawPassthroughMeta(pool, job.workflow_id, { allowUnorganizedOriginalFallback: expectsRawPassthrough, storageRoot: root })
            : undefined;
        let rawFiles: Array<{ name: string; sha256: string; bytes: Uint8Array }> | undefined = rawMeta
            ? (rawMeta.verified ?? await readOriginalFilesForDelivery(pool, job.workflow_id, root, rawMeta.expected)).map(f => ({ name: f.name, sha256: f.sha256, bytes: f.bytes }))
            : undefined;
        if (!rawFiles && expectsMaterializedGateInputs && binding.loaded_materials) {
            const lm = binding.loaded_materials;
            const fbDocx = lm.attachments.length === 1 && !lm.attachments[0]?.prepared_documents
                ? await readCurrentRedactionForDocx(pool, job.workflow_id, root).catch(() => undefined)
                : undefined;
            const fbDocs = fbDocx && 'prepared_documents' in fbDocx && Array.isArray(fbDocx.prepared_documents)
                ? fbDocx.prepared_documents
                : undefined;
            const sourceAtts = job.input.model_materials && lm.model_attachments?.length ? lm.model_attachments : lm.attachments;
            rawFiles = await materializeRegisteredBeforeGateInputs({
                frozenGates: job.input.custom_before_gates,
                registry: customStepRegistry,
                attachments: sourceAtts.map(att => ({
                    id: att.id,
                    text: att.content,
                    prepared_documents: att.prepared_documents ?? fbDocs,
                })),
                storageRoot: root,
            });
        }
        const projectContextFiles = await readProjectContext(job);
        if (job.config?.provider === 'web') {
            try {
                validateWebAgentSettings(job.config.web);
            }
            catch (error) {
                throw Object.assign(new Error('invalid frozen config', { cause: error }), { reason_code: 'authoring_frozen_config_invalid' });
            }
        }
        else if (!isRegisteredAgentProvider(job.config?.provider) || typeof job.config.model !== 'string' || !job.config.model.trim() || typeof job.config.reasoning_effort !== 'string' || !['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(job.config.reasoning_effort))
            throw new Error('invalid frozen config');
        logEvent('attempt.input_validated', { level: 'info', material_count: materials.length });
        const legacyRulesInput = job.input.rule_version_id ? { version_id: job.input.rule_version_id, source_digest: job.input.rule_source_digest, files: projectContextFiles } : undefined;
        failurePhase = 'agent_execution';
        await emitLifecycle(pool,'before', {stage:'authoring',execution_id:job.id,workflow_id:job.workflow_id,project_id:job.project_id,signal});
        const hookContext = { pool, attempt_id: job.id, workflow_id: job.workflow_id, stage: 'authoring' as const, binding_digest: hash(canonicalJson({ input: job.input.digest, config: job.config })), input: { title: job.input.title, materials: materials.map((m, i) => ({ name: `附件${i + 1}`, text: m.text })), ...(job.input.scoring_policy ? { scoring_policy: job.input.scoring_policy } : {}) }, hooks: job.input.hooks, signal };
        const result = await executeWithStageHooks({
            ...hookContext,
            runMain: additions => cachedExternalCall('authoring_complete', () => {
                const authoringDirection = [
                    job.input.design_context?.scenario ? `任务场景：${job.input.design_context.scenario}` : null,
                    job.input.design_context?.role_perspective ? `角色视角：${job.input.design_context.role_perspective}` : null,
                    job.input.design_context?.target_level ? `目标等级：${job.input.design_context.target_level}（设计目标，不代表项目方认证）` : null,
                    job.input.design_context?.question_tags?.length ? `设计标签：${job.input.design_context.question_tags.join('、')}` : null,
                    job.input.authoring_direction
                ].filter(Boolean).join('\n') || undefined;
                const authorOptions: Parameters<Authorer>[0] = {
                    ...(job.input.content_contract ? {
                        content_contract: job.input.content_contract
                    } : {}),
                    ...(job.input.scoring_policy ? {
                        scoring_policy: job.input.scoring_policy
                    } : {}),
                    ...(job.input.material_scope?{material_scope:job.input.material_scope}:{}),
                    ...(job.input.material_bundle?{material_bundle:job.input.material_bundle}:{}),
                    workspace_path: resolveProjectPath(job.input.project_prompt.workspace_path),
                    skill_path: resolveProjectPath(job.input.project_prompt.skill_path),
                    authoring_mode: job.input.authoring_mode ?? 'standard',
                    ...(goal ? {goal_text: goal.text} : {}),
                    root: join(directory, 'private'),
                    project_name: job.input.project_name,
                    answer_capabilities: job.input.answer_capabilities,
                    question: job.input.title,
                    authoring_direction: authoringDirection,
                    question_id: job.input.question_id ?? job.input.title,
                    source_files: expectsBinaryPdfOnly && rawFiles?.length
                        ? rawFiles.map(rf => ({ name: rf.name, path: `input/raw/${rf.name}` }))
                        : (job.input.source_files ?? []),
                    materials: expectsBinaryPdfOnly && rawFiles?.length
                        ? materials.map(m => ({
                            id: m.id,
                            sha256: m.sha256,
                            text: `【合册混合PDF原件解析模式】本题已屏蔽数据库预提取纯文本，请直接通过工具解析 input/raw/ 下的 ${rawFiles.length} 份合册混合 PDF 原件（${rawFiles.map(rf => rf.name).join('、')}）：矢量排版页使用 pdfinfo / pdftotext -layout 切分文书与续表，无文本扫描页使用 pdfimages -list / pdftoppm -r 200 -png + tesseract -l chi_sim 识别并执行表内行列守恒及跨卷核验。\n`,
                        }))
                        : materials,
                    ...(rawFiles ? { raw_files: rawFiles } : {}),
                    ...(legacyRulesInput ? {
                        rules: legacyRulesInput
                    } : {
                        project_context: {
                            source_digest: job.input.project_prompt.source_digest, files: projectContextFiles
                        }
                    }),
                    ...(job.config.provider==='web'&&job.config.web.mode==='gemini-native'?{native_web_author:true}:{}),
                    solution_anchors: job.config.provider !== 'web' && job.config.solution_anchors === true,
                    system_authoring_prompt: job.input.system_authoring_prompt ?? '',
                    step_prompt: (job.config.prompt ?? DEFAULT_STEP_PROMPTS[4])
                        + (job.input.custom_before_gates && Object.entries(job.input.custom_before_gates).some(([k]) => k !== 'repair_evaluation')
                            ? `\n\n<前置关卡冻结输入锁定>\n${JSON.stringify(Object.fromEntries(Object.entries(job.input.custom_before_gates).filter(([k]) => k !== 'repair_evaluation')), null, 2)}\n以上为本次冻结来源原件的权威锁定路径与 SHA-256（必须在 task_card.json.inputFiles/inputs 与 tests/grade.py 的输入哈希中逐字节原样保留，严禁删改或重命名）；若所属项目垂类 Skill 要求通过 environment_files 配套生成补充卷宗/实验档案或明细表，须将上述冻结原件与补充 data/* 文件一并完整登记入输入清单与哈希校验。\n</前置关卡冻结输入锁定>`
                            : '')
                        + (job.input.custom_before_gates?.repair_evaluation ? `\n\n<上轮标定与质检返修诊断>\n${JSON.stringify(job.input.custom_before_gates.repair_evaluation, null, 2)}\n以上诊断为上一版真实标定与质检数据，案件事实以本次附件为准，修订时必须严守【返修归层隔离铁律】：① 属于标准参考成果（公式、提取、引条、跨件一致性）或评分细则（原子拆分、消除重复扣分、开放有据保留意见）的缺陷，仅在参考成果与评分细则层内闭环修正，绝对禁止为通过阶段一质检而把内部工作表名蓝图、分步核查清单、卷内异常坐标/批次数/年度、具体救济专条或动态改参测试输入值抄进公开题面；② 当盲测均分偏高时，剥离公开题面中的过度喂题指令（保留必交文件路径、自洽保密边界及非唯一商业/计费假设），严禁靠隐瞒必要假设、降低实质标准或捆绑复合项制造伪难。\n</上轮标定与质检返修诊断>` : '')
                        + hookAdditionText(additions),
                    model: job.config.provider === 'web' ? `web:${job.config.web.provider}` : job.config.model,
                    reasoning_effort: job.config.provider === 'web' ? 'none' : job.config.reasoning_effort,
                    provider: job.config.provider,
                    // 使用派发时冻结的墙钟时限；传 0/null 表示不设总超时，未设置默认 2 小时。
                    timeout_ms: job.config.timeout_ms === null ? 0 : (job.config.timeout_ms ?? 7_200_000),
                    signal,
                    execute: options => runExternalCall({
                        attempt_id: job.id, operation: 'author'
                    }, call_id => (job.config.provider !== 'web' ? runAgent :
                        job.config.web.mode === 'gemini-native'
                            ? geminiAuthoringExecutor({workflow:job.workflow_id,attempt:job.id,digest:job.input.digest},root)
                            : webAuthoringExecutor(job.config.web))({
                        ...options, call_id, task_type: 'question_authoring', provider: job.config.provider
                    }))
                };
                return author(authorOptions);
            }),
            outputForHooks: value => ({
                draft: value.draft
            })
        });
        const draft = result.draft;
        const storedResult = { ...draft, ...(job.input.scoring_policy ? { scoring_policy: job.input.scoring_policy } : {}), question_id: result.question_id, question_version: result.question_version, rubric_version: result.rubric_version, codex: { author: result.codex } };
        failurePhase = 'result_persistence';
        // 落库事务会锁同一行step_attempts；先停心跳，避免10秒心跳与提交争抢行锁和连接池。
        stopHeartbeat();
        if (signal?.aborted)
            throw new Error('cancelled');
        const publicPackage = Buffer.from(renderPublicQuestionPackage({ project_name:job.input.project_name, question: job.input.title, question_id: job.input.question_id, source_files: job.input.source_files ?? [], materials }, draft));
        const packagePath = join(directory, 'authored_question.md');
        packageBytes = publicPackage;
        output = packagePath;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(packagePath, publicPackage, { mode: 0o600, flag: 'w' });
        await withRetryableTx(pool, async tx => {
            if (signal?.aborted || !(await tx.query("SELECT id FROM ai_distill.step_attempts WHERE id=$1 AND status='running' AND id=(SELECT id FROM ai_distill.step_attempts WHERE workflow_id=$2 AND ordinal=4 ORDER BY attempt DESC LIMIT 1) FOR UPDATE", [job.id, job.workflow_id])).rowCount)
                throw new Error('inactive');
            if(job.input.material_scope)await saveMaterialScopeSelection(tx,job.project_id,job.workflow_id,job.id,draft.material_scope_selection);
            await tx.query("UPDATE ai_distill.step_attempts SET status='succeeded',result=$2,session_id=$3,error=NULL,finished_at=now() WHERE id=$1", [job.id, JSON.stringify(storedResult), result.codex.session_id]);
            await tx.query("UPDATE ai_distill.steps SET status='succeeded',result=$2,error=NULL,finished_at=now() WHERE workflow_id=$1 AND ordinal=4", [job.workflow_id, JSON.stringify(storedResult)]);
            await tx.query('INSERT INTO ai_distill.artifacts(id,workflow_id,attempt_id,kind,storage_path,sha256,size_bytes,content) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [crypto.randomUUID(), job.workflow_id, job.id, 'authored_question', relative(resolve(root), packagePath), hash(publicPackage), publicPackage.length, publicPackage.toString('utf8')]);
            await prepareCommittedStageHooks({...hookContext,pool:tx}, { draft: result.draft });
        });
        notifyLocalBusinessCommit(job.id);
        logEvent('attempt.completed', { level: 'info', state: 'succeeded' });
        await runCommittedStageHooks(hookContext, { draft: result.draft });
        await emitLifecycle(pool,'committed', {stage:'authoring',execution_id:job.id,workflow_id:job.workflow_id,project_id:job.project_id,signal,data:{result:storedResult}});
    }
    catch (error) {
        stopHeartbeat();
        deferLocalPublication(error);
        await emitLifecycle(pool,signal?.aborted?'cancelled':'failed', {stage:'authoring',execution_id:job.id,workflow_id:job.workflow_id,project_id:job.project_id,signal});
        logEvent('attempt.failed', { level: 'error', state: 'failed', ...classifyLogError(error), failure_phase: failurePhase });
        // 先保存终态，再清理产物/结算PG；断网后只补交同一次失败，不重跑作者。
        const failure = saveStepFailure(buildAuthoringFailure(error, failurePhase));
        const failureMessage = failure.message, failureResult = failure.result;
        if (output)
            try {
                const artifact = await pool.query("SELECT id FROM ai_distill.artifacts WHERE workflow_id=$1 AND attempt_id=$2 AND kind='authored_question'", [job.workflow_id, job.id]);
                if (!artifact.rowCount)
                    await rm(output, { force: true });
            }
            catch (cleanupError) {
                logEvent('file.cleanup_or_commit_check_failed', { level: 'error', file_kind: 'authored_question', ...classifyLogError(cleanupError) });
            }
        await withRetryableTx(pool, async tx => {
            const current = (await tx.query("SELECT id FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal=4 ORDER BY attempt DESC LIMIT 1", [job.workflow_id])).rows[0]?.id === job.id;
            const failed = await tx.query("UPDATE ai_distill.step_attempts SET status='failed',result=$2,error=$3,finished_at=now() WHERE id=$1 AND status='running'", [job.id, JSON.stringify(failureResult), failureMessage]);
            if (current && failed.rowCount)
                await tx.query("UPDATE ai_distill.steps SET status='failed',result=$2,error=$3,finished_at=now() WHERE workflow_id=$1 AND ordinal=4 AND status='running' AND EXISTS(SELECT 1 FROM ai_distill.workflows w WHERE w.id=$1 AND w.deleted_at IS NULL) AND (SELECT id FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal=4 ORDER BY attempt DESC LIMIT 1)=$4", [job.workflow_id, JSON.stringify(failureResult), failureMessage, job.id]);
        });
    }
    finally {
        cancellation.dispose();
        stopHeartbeat();
        restoreLogContext();
    }
    return true;
}
