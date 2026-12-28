/** 完整迁移边界验收：固定输入对比作者策略与项目笼边界，串联入库→脱敏→作者→项目交付，不调用外部服务。 */
import type {AuthoringOptions} from '../authoring/executor';
import {test,expect} from 'bun:test';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {projectStepPolicies,resolveStepProjectKey} from './steps';
import {workflowStepReadiness} from '../project-folders';
import {singleQuestionPerPackage} from '../material-library/questions';
import {validateDraft} from '../authoring/receive';
import {SyncProjectImplementations} from './project-registry';
import {lifecycle,emitProjectLifecycle} from './index';

function sampleDraft(work=false):any {
 const value:any={task_name:'合成核算',task_type:'合成分析',header:{industry_l1:'法律',industry_l2:'法律服务',task_form:'single_round',occupation_l1:'专业人员',occupation_l2:'律师'},question:'仅依据附件核算100元。',attachment_ids:['a'],rubric:[{id:'r',criterion:'核清金额',max_score:1}],answer_approach:'对照附件',reference_answer:'100元',answer_requirements:{input_mode:'text',output_mode:'text',tools:[]}};
 if(work)Object.assign(value,{content_contract:'work_legal_v1',task_metadata:{instruction:{background:'合成背景',requests:['给出意见'],baseline_date:null,hard_constraints:[]}},input_files:[{attachment_id:'a',name:'附件1',description:'合成材料'}],deliverables:[{id:'d',path:'意见.docx',format:'docx',description:'核算意见',required:true}],reference_outputs:[{deliverable_id:'d',content:'完整合成意见',sheets:[]}],research_records:[],task_requirements:{input_mode:'text',output_mode:'file',tools:[]},content_status:{status:'complete',issues:[]},rubric:[{id:'r',metadata:{statement:'核清金额',type:'binary',priority:'Important',score:7,points:null,trigger_count:null}}]});
 if(work){delete value.question;delete value.reference_answer;}
 return value;
}

test('项目覆盖不污染后续默认计划或输入配置，每次返回独立配置对象',()=>{
 const base=Object.freeze({type:'object',properties:Object.freeze({})});
 const options=Object.freeze({materials:[],scoring_policy:{contract:'model_report_v1'}}) as any;
 const input={options,base};
 const original=projectStepPolicies.authoringPlan.execute(null,input);
 const work=projectStepPolicies.authoringPlan.execute('Work法律全场景',input);
 expect(work.validation_options.requireHarborMetadata).toBe(true);
 expect(work.prompt_suffix).toContain('Work 出题元数据');
 work.validation_options.requireHarborMetadata=false;
 work.delivery_fields.changed=true;
 const next=projectStepPolicies.authoringPlan.execute('未知项目',input);
 expect(next).toEqual(original);
 expect(next).not.toBe(original);
 expect(next.validation_options).not.toBe(original.validation_options);
 expect(next.delivery_fields).not.toBe(original.delivery_fields);
 expect(next.schema).toBe(base);
 expect(options).not.toHaveProperty('content_contract');
});
test('项目身份解析兼容主项目名、期次、旧目录及冻结契约，不改显式key',()=>{
 for(const identity of [{parent_name:'Work法律全场景'},{project_name:'Work法律全场景 - 一期'},{workspace_path:'/tmp/Work法律全场景'},{content_contract:'work_legal_v1'}])expect(resolveStepProjectKey(identity)).toBe('Work法律全场景');
 expect(resolveStepProjectKey({project_key:'其他项目',content_contract:'work_legal_v1'})).toBe('其他项目');
 expect(resolveStepProjectKey({name:'豆包高经济价值 - 第六期'})).toBe('豆包高经济价值');expect(resolveStepProjectKey()).toBeNull();
});
test('法律返修期使用法律出题提示词和文件需求 schema，其他主项目保留默认策略',()=>{
 const base={properties:{answer_requirements:{properties:{output_mode:{enum:['text']}}}}};
 const input={options:{materials:[]} as unknown as AuthoringOptions,base};
 const planFor=(name:string)=>projectStepPolicies.authoringPlan.execute(resolveStepProjectKey({project_name:name}),input);
 const repair=planFor('豆包高经济价值-返修 - 第六期');
 expect(repair).toEqual(planFor('豆包高经济价值 - 第六期'));
 expect(repair.schema.properties.answer_requirements.properties.output_mode.enum).toContain('file');
 expect(repair.runner_instruction).toContain('output_mode=file');
 expect(repair.task_instruction).toContain('交办可实际使用的文件');
 expect(planFor('其他项目 - 第六期').schema).toBe(base);
});
test('只有Work一包一题，其他项目及无上下文维持通用能力',()=>{
 expect(singleQuestionPerPackage({parent_name:'Work法律全场景'})).toBe(true);
 for(const project of [{name:'其他项目'},{parent_name:'豆包高经济价值'},{}])expect(singleQuestionPerPackage(project)).toBe(false);
 expect(projectStepPolicies.materialQuestion.execute(null,{project:{},active:true})).toBeNull();
 expect(projectStepPolicies.materialQuestion.execute('Work法律全场景',{project:{},active:false})).toBeNull();
});
test('同步策略失败传播且不执行其他项目或默认实现',()=>{
 const calls:string[]=[],r=new SyncProjectImplementations<number,number>(n=>{calls.push('default');return n;});
 r.register('A',()=>{calls.push('A');throw new Error('required');});r.register('B',n=>{calls.push('B');return n+1;});
 expect(()=>r.execute('A',0)).toThrow('required');expect(calls).toEqual(['A']);expect(r.execute('B',0)).toBe(1);expect(r.execute('unknown',2)).toBe(2);
});
test('各阶段可按主项目key订阅；无注册不查库，无项目材料不套项目回调',async()=>{
 const stages=['intake','extract','redact','authoring','delivery'];let reads=0;
 const pool={query:async()=>{reads++;return{rows:[{parent_name:'Work法律全场景',name:'Work法律全场景 - 一期'}]};}} as any;
 for(const stage of stages){
  const calls:string[]=[];
  const unsub=lifecycle.register({id:`flow-${stage}`,stage,event:'before',project_key:'Work法律全场景',run:context=>{expect(context.project_key).toBe('Work法律全场景');calls.push(stage);}});
  try{
   await emitProjectLifecycle(pool,'before',{stage,execution_id:'test'});expect(calls).toEqual([]);
   await emitProjectLifecycle(pool,'before',{stage,execution_id:'test',project_id:'p'});expect(calls).toEqual([stage]);
  }finally{unsub();}
 }
 expect(reads).toBe(stages.length);
 await emitProjectLifecycle(pool,'before',{stage:'future-step',execution_id:'test',project_id:'p'});expect(reads).toBe(stages.length);
});
test('公共步骤仅调用生命周期门面，项目行为不从兼容路径偷偷引入',async()=>{
 const files=['intake.ts','materials/jobs.ts','materials/redaction-jobs.ts','material-library/runner.ts','material-library/questions.ts','authoring/executor.ts','authoring/receive.ts','authoring/restore.ts','publishing/jobs.ts','publishing/tasks.ts','project-folders.ts','workflow-execution-routes.ts'];
 for(const file of files){
  const source=(await readFile(fileURLToPath(new URL(`../${file}`,import.meta.url)),'utf8')).replace(/^import type .*$/gm,'');
  expect(source).not.toMatch(/content_contract\s*[!=]==?\s*['"]work_legal_v1['"]/);
  expect(source).not.toMatch(/(?:from\s*|require\()\s*['"][^'"\n]*(?:projects\/Work|\.\/work-contract)['"]/);
 }
});

test('入库→脱敏→出题→项目交付顺序串联',async()=>{
 const {mkdtemp,rm}=await import('node:fs/promises');const {join}=await import('node:path');const {tmpdir}=await import('node:os');
 const {installLibraryBlob,readLibraryBlob}=await import('../material-library/storage');const {extractLocalDocument}=await import('../materials/document');
 const {runAuthoring}=await import('../authoring/executor');
 const {LifecycleRegistry}=await import('./registry');const {executeProjectDelivery}=await import('./project-delivery');const {completeProjectPublication}=await import('./publication');
 for(const projectKey of ['普通项目','豆包高经济价值','豆包高经济价值-返修','Work法律全场景']){
  const root=await mkdtemp(join(tmpdir(),'lifecycle-chain-')),events:string[]=[],registry=new LifecycleRegistry();
  for(const stage of ['intake','redact','authoring','delivery'])for(const event of ['before','committed'] as const)registry.register({id:`${stage}-${event}`,stage,event,project_key:projectKey,run:()=>{events.push(`${stage}.${event}`);}});
  async function step<T>(stage:string,run:()=>Promise<T>):Promise<T>{
   await registry.emit('before',{stage,project_key:projectKey,execution_id:'synthetic'});
   const result=await run();await registry.emit('committed',{stage,project_key:projectKey,execution_id:'synthetic'});return result;
  }
  try{
   const extracted=await step('intake',async()=>{
    const blob=await installLibraryBlob(root,new TextEncoder().encode('张某的合成金额100元'),'text/plain','local');
    const bytes=await readLibraryBlob(root,blob.storage_path,blob.sha256);expect(bytes.byteLength).toBe(blob.size_bytes);
    return extractLocalDocument(bytes,'txt');
   });
   // 脱敏模型以固定返回值替代；真实编译/来源校验由材料库agent-redaction回归覆盖。
   const material=await step('redact',async()=>({id:'a',sha256:'a'.repeat(64),text:extracted.pages.map(p=>p.text).join('\n').replace('张某','合成当事人')}));
   const modern=projectKey==='Work法律全场景';
   const author=await step('authoring',()=>runAuthoring({root,workspace_path:root,project_name:projectKey,question:'合成任务',materials:[material],project_context:{source_digest:'b'.repeat(64),files:[{path:'skill/SKILL.md',text:'合成规则'}]},model:'fixture',reasoning_effort:'medium',...(modern?{content_contract:'work_legal_v1' as const,scoring_policy:{contract:'model_report_v1' as const,rules_text:'合成规则',reference_answer:'none' as const}}:{}),execute:async call=>({result:call.validate(sampleDraft(modern)),session_id:'synthetic',usage:null,duration_ms:1}) as any}));
   await step('delivery',async()=>{
    let prepared=false,delivered=false,archived=false,uploaded=false;
    await executeProjectDelivery(projectKey,{delivery:{mode:'noop',digest:'synthetic'},input:{question:author.draft} as any,outputDir:root,archive:{pool:{} as any,workflowId:'synthetic',storageRoot:root,frozen:{}},prepare:async()=>{prepared=true;},deliver:async()=>{expect(prepared).toBe(true);delivered=true;},checkpoint:async run=>{await run();}});
    expect(delivered).toBe(true);archived=true;
    await completeProjectPublication(projectKey,{pool:{} as any,workflowId:'synthetic',root,exportsRoot:root,signal:new AbortController().signal,sync:(async()=>{expect(archived).toBe(true);uploaded=true;return{status:'succeeded'};}) as any});
    expect(uploaded).toBe(projectKey==='豆包高经济价值'||projectKey==='豆包高经济价值-返修');
   });
   expect(events).toEqual(['intake','redact','authoring','delivery'].flatMap(stage=>[`${stage}.before`,`${stage}.committed`]));
  }finally{await rm(root,{recursive:true,force:true});}
 }
});


test('新的项目key可接入作者转换与渲染策略，公共步骤无需新增项目分支',async()=>{
 const key='合成自定义项目';
 const removeNormalize=projectStepPolicies.normalize.register(key,({value})=>({...value,task_name:'自定义任务'}));
 const removeProjection=projectStepPolicies.packageProjection.register(key,input=>({...projectStepPolicies.packageProjection.execute(null,input),private_sections:['项目自定义部分']}));
 try{
  const value=validateDraft(sampleDraft(),[{id:'a',text:'材料'}],'legacy',{project_key:key});expect(value.task_name).toBe('自定义任务');
  const {renderPrivateQuestionPackage}=await import('../authoring/executor');
  expect(renderPrivateQuestionPackage({project_key:key,question:'合成题'},value)).toContain('项目自定义部分');
  const states=new Map<any,any>([[4,{project_key:key,status:'succeeded',result:value,enabled:true,active:false}],[8,{project_key:key,status:'waiting',enabled:true,active:false}]]);
  expect(workflowStepReadiness(8,states)).toEqual({ready:true});
  expect(validateDraft(sampleDraft(),[{id:'a',text:'材料'}]).task_name).toBe('合成核算');
 }finally{removeNormalize();removeProjection();}
});


test('可选通知身份查询失败不破坏主步骤；不猜测项目，通用回调仍执行',async()=>{
 let generic=0,scoped=0;
 const removeA=lifecycle.register({id:'identity-generic',stage:'authoring',event:'committed',run:()=>{generic++;}});
 const removeB=lifecycle.register({id:'identity-scoped',stage:'authoring',event:'committed',project_key:'Work法律全场景',run:()=>{scoped++;}});
 try{
  const main={saved:true};
  await expect(emitProjectLifecycle({query:async()=>{throw new Error('synthetic unavailable');}} as any,'committed',{stage:'authoring',execution_id:'test',project_id:'test',data:{result:main}})).resolves.toEqual([{id:'identity-generic',status:'succeeded'}]);
  expect(main.saved).toBe(true);expect(generic).toBe(1);expect(scoped).toBe(0);
 }finally{removeA();removeB();}
});
