/** 验证目录扫描/批量登记、步骤设置与就绪规则；使用临时目录和 Pool 替身，合法 PDF 样本会调用本机 pdfinfo，不访问业务数据库或模型服务。 */
import {validateCodexModel} from './codex/models';
import type { Pool,PoolClient } from 'pg';
import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanProjectFolder, validateFolder, validateStepConfig, validateStepConfigForExecution, registerQuestionFolders,projectStepSummary,readProjectWorkflowStepRows,isWorkflowStepReady,workflowStepReadiness,splitIntoBatches,readBatchChunkSize } from './project-folders';
import {STEP_REGISTRY} from '../shared/step-registry';
const roots: string[] = [];

test('步骤 4 记事本开关保留显式关闭，拒绝字符串布尔值',()=>{
 const settings={provider:'agy',model:'fixture',reasoning_effort:'low'};
 expect(validateStepConfig(4,settings)).not.toHaveProperty('solution_anchors');
 expect(validateStepConfig(4,{...settings,solution_anchors:false})).toHaveProperty('solution_anchors',false);
 expect(()=>validateStepConfigForExecution(4,{...settings,solution_anchors:'false'})).toThrow('解题锚点须为布尔值');
});

test('出题超时支持自定义毫秒数及显式不超时（0/null），旧配置仍保持默认',()=>{
 const base={provider:'codex',model:'gpt-6.1-sol',reasoning_effort:'low',prompt:'出题'};
 expect(validateStepConfigForExecution(4,base)).not.toHaveProperty('timeout_ms');
 expect(validateStepConfigForExecution(4,{...base,timeout_ms:3600000})).toMatchObject({timeout_ms:3600000});
 expect(validateStepConfigForExecution(4,{...base,timeout_ms:0})).toMatchObject({timeout_ms:0});
 expect(validateStepConfigForExecution(4,{...base,timeout_ms:null})).toMatchObject({timeout_ms:0});
 for(const timeout_ms of [-1,999,2147483648,1.5,'3600000'])expect(()=>validateStepConfigForExecution(4,{...base,timeout_ms})).toThrow();
});
test('项目出题 workflow 配置往返保留且默认钩子同步',()=>{
 const workflow={contract:'model_report_v1',rules_text:'按条目加扣分；否决单列。',reference_answer:'calibration',hooks:{before:[{id:'check',script:'hooks/check.ts',files:['hooks/check.ts'],params:{strict:true}}],after:[]}};
 const result=validateStepConfigForExecution(4,{provider:'codex',model:'test-model',reasoning_effort:'low',prompt:'按项目规则出题',workflow});
 expect(result).toMatchObject({workflow:{...workflow,hooks:{before:[{...workflow.hooks.before[0],mode:'sync',timeout_ms:60000,idempotent:false}],after:[]}}});
});
test('项目 workflow 不接受未知契约或越界钩子路径',()=>{
 for(const workflow of [{contract:'unknown'},{contract:'model_report_v1',hooks:{before:[{id:'bad',script:'../bad.ts',files:['../bad.ts']}],after:[]}}]){
  expect(()=>validateStepConfigForExecution(4,{model:'test',reasoning_effort:'low',workflow})).toThrow();
 }
});
afterEach(async () => { try { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); } catch (error) { throw error; } });
test('folder is required, absolute and readable', async () => {
 for (const value of ['', 'relative', '/missing-ai-distill-fixture']) await expect(validateFolder(value)).rejects.toThrow();
 const root = await mkdtemp(join(tmpdir(), 'project-folder-')); roots.push(root);
 expect(await validateFolder(root)).toBe(await realpath(root));
});
test('each direct question directory gets a stable manifest; nested PDFs stay in their question', async () => {
 const root = await mkdtemp(join(tmpdir(), 'project-folder-')); roots.push(root);
 await mkdir(join(root, '题目 1', '补充'), { recursive: true }); await mkdir(join(root, '题目 2'));
 // 目录扫描现在会读取PDF页数，fixture必须是真实PDF，不能用仅有文件头的坏文件冒充。
 const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>'];
 let pdf='%PDF-1.4\n';const offsets=[0];for(const [i,body] of objects.entries()){offsets.push(Buffer.byteLength(pdf));pdf+=`${i+1} 0 obj\n${body}\nendobj\n`;}
 const xref=Buffer.byteLength(pdf);pdf+=`xref\n0 4\n0000000000 65535 f \n${offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n ').join('\n')}\ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
 await writeFile(join(root,'题目 1','a.pdf'),pdf);await writeFile(join(root,'题目 1','补充','a.pdf'),pdf);await writeFile(join(root,'题目 2','b.pdf'),pdf);
 const result = await scanProjectFolder(root);
 expect(result.map(q => q.key)).toEqual(['题目 1', '题目 2']);
 expect(result[0]?.files.map(f => f.name)).toEqual(['a.pdf', '补充/a.pdf']);
 expect(result[0]?.files.every(f => f.sha256.length === 64)).toBe(true);
 expect(result[1]?.files).toHaveLength(1);
 await symlink('/tmp', join(root, '题目 1', 'outside'));
 expect((await scanProjectFolder(root))[0]?.files).toHaveLength(2);
});
test('step configuration accepts the correct provider and rejects unsupported parameters', () => {
 expect(()=>validateStepConfig(2,{model:'glm-5.3-flash',reasoning_effort:'low'})).toThrow('没有模型设置');
 expect(() => validateStepConfig(2, { provider: 'codex', model: 'x' })).toThrow();
 expect(() => validateStepConfig(4, { model: 'gpt-6.1-sol', reasoning_effort: 'bad effort' })).toThrow();
 expect(() => validateStepConfig(1, { model: 'x' })).toThrow();
});
test('authoring persists three processing modes with one consistent material source',async()=>{
 const {validateStepConfigForExecution}=await import('./project-folders');
 const base={model:'fixture',reasoning_effort:'medium',prompt:'使用本次材料'};
 expect(validateStepConfigForExecution(4,base)).toMatchObject({material_processing_mode:'aliases',material_source_mode:'redacted'});
 for(const mode of ['original','mask','aliases'] as const)expect(validateStepConfigForExecution(4,{...base,material_processing_mode:mode})).toMatchObject({material_processing_mode:mode,material_source_mode:mode==='original'?'original':'redacted'});
 expect(validateStepConfigForExecution(4,{...base,material_source_mode:'original'})).toMatchObject({material_processing_mode:'original'});
 expect(()=>validateStepConfigForExecution(4,{...base,material_processing_mode:'aliases',material_source_mode:'original'})).toThrow('不一致');
 expect(()=>validateStepConfig(4,{...base,material_processing_mode:'mask'})).toThrow('已退役');
});

test('saved Codex step settings are not blocked by a stale advertised model catalog at dispatch',()=>{
 expect(validateStepConfigForExecution(4,{provider:'codex',model:'gpt-6.1-sol',reasoning_effort:'low'})).toMatchObject({provider:'codex',model:'gpt-6.1-sol',reasoning_effort:'low'});
});

test('registering 100 folders keeps unique workflow and stable step identities',async()=>{
 const calls:{sql:string;values?:unknown[]}[]=[];
 const db={query:async(sql:string,values?:unknown[])=>{try{calls.push({sql,values});return {rows:[],rowCount:0};}catch(error){throw error;}}} as unknown as PoolClient;
 const result=await registerQuestionFolders(db,'11111111-1111-4111-8111-111111111111','project',Array.from({length:100},(_,i)=>({key:`题目 ${i+1}`,files:[]})));
 expect(result).toEqual({discovered:100,added:100,changed:0});const stepWrites=calls.filter(call=>call.sql.startsWith('INSERT INTO ai_distill.steps'));expect(stepWrites).toHaveLength(100*STEP_REGISTRY.length);for(const group of new Set(stepWrites.map(call=>call.values?.[0])))expect(stepWrites.filter(call=>call.values?.[0]===group).map(call=>call.values?.[1])).toEqual(STEP_REGISTRY.map(step=>step.ordinal));
 const inserted=JSON.parse(String(calls[1]?.values?.[1]));expect(new Set(inserted.map((row:any)=>row.id)).size).toBe(100);
});
test('材料包模式登记目录为材料包，派生题目不能派发入库，材料包不能派发出题',async()=>{
 const calls:{sql:string;values?:unknown[]}[]=[];
 const db={query:async(sql:string,values?:unknown[])=>{calls.push({sql,values});return{rows:[],rowCount:0};}} as unknown as PoolClient;
 await registerQuestionFolders(db,'11111111-1111-4111-8111-111111111111','项目',[{key:'材料A',files:[]}],'material_packages');
 expect(calls.find(call=>call.sql.startsWith('INSERT INTO ai_distill.workflows'))?.values?.[2]).toBe('material_package');
 const packageSteps=new Map<number,any>([[1,{ordinal:1,status:'succeeded',enabled:true,active:false,workflow_kind:'material_package'}],[9,{ordinal:9,status:'succeeded',enabled:true,active:false,workflow_kind:'material_package'}],[4,{ordinal:4,status:'waiting',enabled:true,active:false,workflow_kind:'material_package'}]]);
 expect(isWorkflowStepReady(4,packageSteps)).toBe(false);
 const questionSteps=new Map<number,any>([[1,{ordinal:1,status:'succeeded',enabled:true,active:false,source_workflow_id:'package'}],[9,{ordinal:9,status:'succeeded',enabled:true,active:false,source_workflow_id:'package'}],[4,{ordinal:4,status:'waiting',enabled:true,active:false,source_workflow_id:'package'}]]);
 expect(isWorkflowStepReady(1,questionSteps)).toBe(false);
 expect(isWorkflowStepReady(9,questionSteps)).toBe(false);
 expect(isWorkflowStepReady(4,questionSteps)).toBe(true);
});
test('legacy project shared-package questions skip legacy ingest and redaction steps',()=>{
 const steps=new Map<number,any>([
  [1,{ordinal:1,status:'waiting',enabled:true,active:false,library_source:true}],
  [2,{ordinal:2,status:'waiting',enabled:true,active:false,library_source:true}],
  [4,{ordinal:4,status:'waiting',enabled:true,active:false,library_source:true}],
  [9,{ordinal:9,status:'waiting',enabled:true,active:false,library_source:true}],
 ]);
 expect(isWorkflowStepReady(1,steps)).toBe(false);
 expect(isWorkflowStepReady(2,steps)).toBe(false);
 expect(isWorkflowStepReady(9,steps)).toBe(false);
 expect(isWorkflowStepReady(4,steps)).toBe(true);
});
test('Codex settings preserve database choices independently of the local catalog',()=>{
 const catalog=[{slug:'gpt-6-luna',supported_reasoning_levels:[{effort:'low'},{effort:'max'}]}];
 expect(()=>validateCodexModel('gpt-6-luna','max',catalog)).not.toThrow();
 expect(()=>validateCodexModel('gpt-6-luna','ultra',catalog)).not.toThrow();
 expect(()=>validateCodexModel('gpt-6-luna','bad effort',catalog)).toThrow('推理强度');
 expect(()=>validateCodexModel('unknown-model','low',catalog)).not.toThrow();
 expect(()=>validateCodexModel('bad model','low',catalog)).toThrow('模型');
 expect(()=>validateCodexModel('gpt-6-luna','low',[])).not.toThrow();
});
test('unsaved Codex project steps inherit the system model and reasoning defaults',async()=>{
 const pool={query:async(sql:string)=>{
  if(sql.startsWith('SELECT COALESCE(jsonb_agg(jsonb_build_array('))return{rows:[],rowCount:0};
  if(sql.startsWith('SELECT ordinal,config FROM ai_distill.project_step_configs'))return{rows:[],rowCount:0};
  if(sql.startsWith('SELECT codex_model,codex_reasoning_effort FROM ai_distill.projects'))return{rows:[{codex_model:null,codex_reasoning_effort:null}],rowCount:1};
  if(sql.startsWith('SELECT credential_home,model,reasoning_effort'))return{rows:[{credential_home:null,model:'gpt-system',reasoning_effort:'high'}],rowCount:1};
  throw new Error(`Unexpected query: ${sql}`);
 }} as unknown as Pool;
 const steps=await projectStepSummary(pool,'project');
 expect(steps.find(step=>step.ordinal===4)).toMatchObject({config:{provider:'codex',model:'gpt-system',reasoning_effort:'high'},config_source:'system'});
 expect(steps.find(step=>step.ordinal===9)?.config).toMatchObject({provider:'api',api:{model:expect.any(String)},prompt:expect.any(String)});
});
test('project Codex defaults feed authoring step while an explicit step config remains highest priority',async()=>{
 const pool={query:async(sql:string)=>{
  if(sql.startsWith('SELECT COALESCE(jsonb_agg(jsonb_build_array('))return{rows:[],rowCount:0};
  if(sql.startsWith('SELECT ordinal,config FROM ai_distill.project_step_configs'))return{rows:[{ordinal:4,config:{provider:'codex',model:'gpt-6-astra',reasoning_effort:'ultra'}}],rowCount:1};
  if(sql.startsWith('SELECT codex_model,codex_reasoning_effort FROM ai_distill.projects'))return{rows:[{codex_model:'gpt-6-astra',codex_reasoning_effort:'ultra'}],rowCount:1};
  if(sql.startsWith('SELECT credential_home,model,reasoning_effort'))return{rows:[{credential_home:null,model:'gpt-system',reasoning_effort:'medium'}],rowCount:1};
  throw new Error(`Unexpected query: ${sql}`);
 }} as unknown as Pool;
 const steps=await projectStepSummary(pool,'project');
 expect(steps.find(step=>step.ordinal===4)).toMatchObject({config:{model:'gpt-6-astra',reasoning_effort:'ultra'},config_source:'step'});
 expect(steps.find(step=>step.ordinal===9)).toMatchObject({config:{provider:'api',api:{model:expect.any(String)}},config_source:'system'});
});
test('legacy step configs in database do not appear in active project summary',async()=>{
 const stored={provider:'qwen',model:'qwen/qwen-plus'};
 const steps=await projectStepSummary({query:async()=>{throw new Error('只使用预读数据');}} as unknown as Pool,'project','library_v1',Promise.resolve({rows:[]} as any),Promise.resolve({model:'gpt-6-luna',reasoning_effort:'high',source:'system'} as any),{rows:[{ordinal:5,config:stored}]});
 expect(steps.map(step=>step.ordinal)).toEqual([4,8]);
});
test('PDF model settings reject unverified model protocols',()=>{
 expect(()=>validateStepConfig(2,{model:'unknown-vision-model',reasoning_effort:'low'})).toThrow('模型');
});

test('batch eligibility routes step 4 directly to publishing (8) and rejects removed ordinals',()=>{
 const steps=new Map<number,any>([
  [1,{ordinal:1,status:'succeeded',enabled:true,active:false,has_pdf:false}],
  [9,{ordinal:9,status:'succeeded',enabled:true,active:false}],
  [4,{ordinal:4,status:'waiting',enabled:true,active:false}],
  [8,{ordinal:8,status:'waiting',enabled:true,active:false}],
 ]);
 for(const removed of [5,6,7])expect(workflowStepReadiness(removed,steps)).toMatchObject({ready:false,reason:'此步骤不支持批量执行'});
 expect(isWorkflowStepReady(8,steps)).toBe(false);
 steps.get(4)!.status='succeeded';
 expect(isWorkflowStepReady(8,steps)).toBe(true);
});

test('library project summary exposes only authoring through publishing even before its first question',async()=>{
 const pool={query:async(sql:string)=>{
  if(sql.startsWith('SELECT COALESCE(jsonb_agg(jsonb_build_array(')||sql.startsWith('SELECT ordinal,config FROM ai_distill.project_step_configs'))return{rows:[],rowCount:0};
  if(sql.startsWith('SELECT codex_model,codex_reasoning_effort FROM ai_distill.projects'))return{rows:[{codex_model:null,codex_reasoning_effort:null}],rowCount:1};
  if(sql.startsWith('SELECT credential_home,model,reasoning_effort'))return{rows:[{credential_home:null,model:'gpt-6-luna',reasoning_effort:'medium'}],rowCount:1};
  throw new Error(`Unexpected query: ${sql}`);
 }} as unknown as Pool;
 expect((await projectStepSummary(pool,'project','library_v1')).map(step=>step.ordinal)).toEqual([4,8]);
});

test('project summary counts database running state from another executor without double-counting local running',async()=>{
 const base={workflow_id:'foreign-running',ordinal:4,status:'running',enabled:true,active:false,library_source:true,workflow_kind:'question'};
 const foreign={...base,executions:[{source:'shared_attempt',scope:'other_executor',state:'running',active:false}]};
 const local={...base,workflow_id:'local-running',active:true,executions:[{source:'local_queue',scope:'local',state:'running',active:true}]};
 const steps=await projectStepSummary({query:async()=>{throw new Error('只使用预读数据');}} as unknown as Pool,'project','library_v1',Promise.resolve({rows:[foreign,local]} as any),Promise.resolve({model:'gpt-6.1-sol',reasoning_effort:'high',source:'system'} as any),{rows:[]});
 expect(steps.find(step=>step.ordinal===4)).toMatchObject({total:2,running:2,queued:0,succeeded:0,failed:0,ready:0});
});


test('步骤状态聚合传输后还原原rows结构并保留筛选参数',async()=>{
 const rows=[['fixture','project','question',null,false,4,'succeeded',null,null,null,{content_contract:'work_legal_v1'},true,true,false,null,null,null,null,false,null]];
 let received:any[]=[];
 const pool={query:async(sql:string,args:unknown[])=>{expect(sql).toContain('jsonb_agg(jsonb_build_array(');received=args;return{rows:[{items:[[...rows[0]!.slice(0,5),[rows[0]!.slice(5),[8,'waiting',null,null,null,null,true,true,false,null,null,null,null,false,null]]]]}],rowCount:1};}} as unknown as Pool;
 const result=await readProjectWorkflowStepRows(pool,'phase',['fixture']);
 expect(result.rows[0]).toMatchObject({workflow_id:'fixture',project_key:'project',ordinal:4,status:'succeeded',result:rows[0]![10],enabled:true,active:false});expect(result.rows[1]).toMatchObject({workflow_id:'fixture',ordinal:8,status:'waiting'});expect(result.rowCount).toBe(2);expect(received).toEqual(['phase',['fixture']]);
 const empty=await readProjectWorkflowStepRows({query:async()=>({rows:[{items:[]}],rowCount:1})} as unknown as Pool,'empty');
 expect(empty.rows).toEqual([]);expect(empty.rowCount).toBe(0);
});


test('project batch work is split into the configured chunk size without dropping workflows',()=>{
 expect(splitIntoBatches([1,2,3,4,5],2)).toEqual([[1,2],[3,4],[5]]);
 expect(splitIntoBatches([],2)).toEqual([]);
 expect(()=>splitIntoBatches([1],0)).toThrow('批次大小');
 expect(readBatchChunkSize('')).toBe(100);
 expect(readBatchChunkSize('37')).toBe(37);
 for(const value of ['0','1001','1.5','invalid'])expect(()=>readBatchChunkSize(value)).toThrow('BATCH_DISPATCH_CHUNK_SIZE');
});

test('项目根目录的材料不被忽略，损坏PDF不能作为可解析材料同步',async()=>{
 const root=await mkdtemp(join(tmpdir(),'project-folder-'));roots.push(root);await mkdir(join(root,'题目 1'));
 await writeFile(join(root,'说明.md'),'原件');await expect(scanProjectFolder(root)).rejects.toThrow('根目录');await rm(join(root,'说明.md'));
 await writeFile(join(root,'题目 1','bad.pdf'),'broken');await expect(scanProjectFolder(root)).rejects.toThrow();
});
