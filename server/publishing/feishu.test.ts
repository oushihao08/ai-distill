/** 验证同步编排的旧记录回读、补ID、重复、版本变化与网络失败；所有数据库、DOCX、飞书均用替身，无真实写入。 */
import {expect,test,mock} from 'bun:test';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildDocx} from '../document-generation/docx';
import {feishuTextFields} from './feishu-verification';
import {packInputArchive} from './input-archives';
import {listZipEntries} from '../materials/raw-package-inspector';
// mock.module为进程级替身；隔离子进程，避免污染同次运行的材料/路由测试。
if(process.env.AI_DISTILL_FEISHU_TEST_ISOLATED!=='1'){
 test('飞书同步各分支在隔离进程中通过',()=>{
  const result=spawnSync(process.execPath,['test',import.meta.path],{env:{...process.env,AI_DISTILL_FEISHU_TEST_ISOLATED:'1'},encoding:'utf8'});
  if(result.status!==0)throw new Error(result.stderr);expect(result.status).toBe(0);
 });
}else{
const id='11111111-1111-4111-8111-111111111111',base='base1234567890',table='tbl123456789',bytes=Buffer.from('verified docx');
const filename='001-民事起诉状.docx';
const archive=packInputArchive([{name:filename,bytes}]);
const legal='315407cd-43db-49d1-8eb3-c2dff77af859';
const revision='95e1e1d7-a567-4d48-90a6-3191821d93d6';
const medical='e23bfcec-5403-42df-ad92-ea071f6ab24a';
let state:any;
const materials={...await import('../materials/redacted-docx-export')};
mock.module('../materials/redacted-docx-export',()=>({...materials,exportCurrentMaterialDocx:async(...args:any[])=>{state.exportOptions=args[5];return{artifacts:[{artifact_id:'docx'}]};},readCurrentMaterialDocx:async()=>({bytes:state.docxBytes??bytes,filename}),readCurrentRedactionForDocx:async()=>undefined}));
const targets={...await import('./feishu-targets')};
mock.module('./feishu-targets',()=>({...targets,readFeishuDeliveryConfig:async()=>({default_target:{base_token:base,table_id:table}}),validateFeishuTarget:(x:any)=>x}));
const materialPdf={...await import('./material-pdf')};
mock.module('./material-pdf',()=>({...materialPdf,materialPdfAttachments:async()=>state.pdfs}));
const logging={...await import('../logging')};
mock.module('../logging',()=>({...logging,logEvent:()=>{},classifyLogError:(error:unknown)=>({error_message:error instanceof Error?error.message:String(error)})}));
mock.module('./feishu-api',()=>({SyncError:class extends Error{constructor(public code:string){super(code);}},ensureFeishuSchema:async()=>{},createFeishuTable:async()=>({table_id:table}),removeEmptyFeishuRows:async()=>{},feishuClient:async()=>({close:async()=>{state.closed=true;},list:async(path:string)=>path.endsWith('/records')?state.rows:[],download:async(token:string)=>state.remote.get(token),call:async(path:string,method='GET',body?:any)=>{
 state.calls.push({path,method,body});if(state.networkError)throw new Error('network');
 if(path.includes('/records/search'))return{items:state.rows};
 if(path.includes('upload_all')){
  state.uploaded=body.get('file_name');
  state.remote.set('uploaded',Buffer.from(await body.get('file').arrayBuffer()));
  state.onUpload?.();
  return{file_token:'uploaded'};
 }
 if(method==='PUT'||method==='POST'){
  if(method==='POST')state.fields={};
  Object.assign(state.fields,body.fields);
  if(body.fields['输入附件'])state.fields['输入附件']=[{file_token:'uploaded',name:state.uploaded}];
  state.rows=[{record_id:'record',fields:state.fields}];
  return{record:{record_id:'record'}};
 }
 if(state.changeOnRead)state.snapshot.question={...state.snapshot.question,question_version:'new'};
 return{record:{record_id:'record',fields:state.fields}};
}})}));
const {syncAuthoredWorkflowToFeishu,syncArchivedWorkflowToFeishu,clearFeishuDeliverySessionCache}=await import('./feishu');
function setup(existing=true,group=legal){
 clearFeishuDeliverySessionCache();
 const question={question_version:'q1',rubric_version:'r1',task_name:'任务',task_type:'服务',question:'正文',rubric:['考点'],answer_approach:'思路',reference_answer:'答案'};
 state={snapshot:{question,acceptance:{decision:'accepted'},archive:{question_version:'q1',rubric_version:'r1',source_digest:'digest'},archive_attempt_id:'archive',authoring_input:{materials:[{id:'a',sha256:'h'}]}},fields:{...feishuTextFields(id,question),'输入附件':[{file_token:'token',name:archive.name}]},rows:existing?[{record_id:'record',fields:{'系统同步ID':id}}]:[],calls:[],receipts:[],heldDb:0,remote:new Map([['token',archive.bytes]])};
 const db={release:()=>{state.heldDb--;},query:async(sql:string,args:any[])=>{
  if(sql.startsWith('SELECT q.result AS question'))return{rows:[structuredClone(state.snapshot)]};
  if(sql.startsWith('SELECT id,jsonb_build_object'))return{rows:[{id:'author',input:structuredClone(state.snapshot.authoring_input),input_digest:'digest'}]};
  if(sql.startsWith('SELECT id FROM ai_distill.step_attempts'))return{rows:[{id:state.snapshot.archive_attempt_id}]};
  if(sql.startsWith('SELECT q.result=$2::jsonb'))return{rows:[{unchanged:state.snapshot.question.question_version==='q1'}]};
  if(sql.includes('WITH saved AS')){state.receipts.push(JSON.parse(args[1]));return{rows:[],rowCount:1};}
  if(sql.includes('pg_try_'))return{rows:[{locked:true}]};return{rows:[],rowCount:1};
 }};
 return{connect:async()=>{state.heldDb++;return db;},query:async(sql:string,args:any[])=>sql.startsWith('SELECT w.project_id')?{rows:[{project_id:'project',project_group_id:group,phase_name:'第六期'}]}:db.query(sql,args)} as any;
}
test('普通归档与返修草稿各传一份 ZIP，仅含按原序生成的两册 PDF',async()=>{
 for(const group of [legal,revision]){
  const pool=setup(false,group);
  state.pdfs=[{name:'案卷第一册.pdf',bytes:Buffer.from('pdf-1')},{name:'案卷第二册.pdf',bytes:Buffer.from('pdf-2')}];
  const result=group===legal?await syncArchivedWorkflowToFeishu(pool,id,'storage','assets',undefined,false,'pdf'):
   await syncAuthoredWorkflowToFeishu(pool,id,'storage','assets',undefined,undefined,'pdf');
  expect(result.status).toBe('succeeded');
  expect(state.fields['输入附件']).toEqual([{name:packInputArchive(state.pdfs).name,file_token:'uploaded'}]);
  const entries=listZipEntries(state.remote.get('uploaded'));
  expect([...entries.keys()]).toEqual(state.pdfs.map((f:any)=>f.name));
  for(const file of state.pdfs)expect(entries.get(file.name)!()).toEqual(file.bytes);
  expect(result.verification.attachment_identity).toBe('names_and_upload_tokens');
 }
});
test('普通与返修归档均可独立复核，成功和失败都不改原上传件',async()=>{
 const folder=await mkdtemp(join(tmpdir(),'archive-review-'));
 const before=process.env.AI_DISTILL_ATTACHMENT_REVIEW;
 try{
  process.env.AI_DISTILL_ATTACHMENT_REVIEW='1';
  for(const group of [legal,revision]){
   const payload=await buildDocx(group);
   const pool=setup(false,group);
   state.docxBytes=payload;
   const result=await syncArchivedWorkflowToFeishu(pool,id,folder,'assets',undefined,false,'docx');
   expect(result.status).toBe('succeeded');
   const root=join(folder,'attachment-reviews',id);
   const pointer=JSON.parse(await readFile(join(root,'latest.json'),'utf8'));
   const report=JSON.parse(await readFile(join(root,pointer.id,'report.json'),'utf8'));
   expect(report.files).toHaveLength(1);
   const zip=listZipEntries(state.remote.get('uploaded'));
   expect(zip.size).toBe(1);
   expect(zip.get(report.files[0].name)!()).toEqual(Buffer.from(payload));
  }
  const result=await syncArchivedWorkflowToFeishu(setup(false),id,folder,'assets',undefined,false,'docx');
  expect(result.status).toBe('succeeded');
  expect(state.remote.get('uploaded')).toEqual(archive.bytes);
 }finally{
  if(before===undefined)delete process.env.AI_DISTILL_ATTACHMENT_REVIEW;
  else process.env.AI_DISTILL_ATTACHMENT_REVIEW=before;
  await rm(folder,{recursive:true,force:true});
 }
});
test('医疗与其他项目仍按原文件上传',async()=>{
 for(const group of [medical,'other']){
  const pool=setup(false,group);
  const result=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');
  expect(result.status).toBe('succeeded');
  expect(state.uploaded).toBe(filename);
  expect(state.remote.get('uploaded')).toEqual(bytes);
 }
});
test('同版未完成散件草稿下载核字节后才可换 ZIP 并升归档',async()=>{
 const pool=setup();
 state.fields['题目是否完成']='未完成';
 state.fields['输入附件'][0].name=filename;
 state.remote.set('token',bytes);
 const result=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');
 expect(result.status).toBe('succeeded');
 expect(state.fields['输入附件'][0].name).toBe(archive.name);
 expect(state.fields['题目是否完成']).toBe('已完成');
 expect(state.calls.filter((c:any)=>c.method==='PUT')).toHaveLength(1);
});
test('下载核验期间有人编辑旧草稿，写前回读发现冲突后保留人工修改',async()=>{
 const pool=setup();
 state.fields['题目是否完成']='未完成';
 state.fields['输入附件'][0].name=filename;
 state.remote.get=()=>{state.fields.prompt='人工编辑';return bytes;};
 const result=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');
 expect(result.reason_code).toBe('feishu_draft_changed');
 expect(state.fields['题目是否完成']).toBe('未完成');
 expect(state.fields.prompt).toBe('人工编辑');
 expect(state.calls.some((c:any)=>c.method==='PUT')).toBe(false);
});
test('已完成旧件、异版散件、同名异件 ZIP 和正文冲突均不得覆盖或误升完成',async()=>{
 for(const [status,name,remote,prompt] of [
  ['已完成',filename,bytes,'正文'],
  ['未完成',filename,Buffer.from('changed'),'正文'],
  ['未完成',archive.name,Buffer.from('changed'),'正文'],
  ['未完成',filename,bytes,'人工改稿'],
  ['已完成',archive.name,Buffer.from('changed'),'正文'],
 ] as const){
  const pool=setup();
  state.fields['题目是否完成']=status;
  state.fields['输入附件'][0].name=name;
  state.fields.prompt=prompt;
  state.remote.set('token',remote);
  const result=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');
  expect(result.status).toBe('failed');
  expect(state.calls.some((c:any)=>c.method==='PUT'||c.path.includes('upload_all'))).toBe(false);
 }
});
test('草稿和归档均在写飞书前核对清单冻结的出题尝试',async()=>{
 for(const mode of ['draft','archived']){
  const pool=setup();
  const r=mode==='draft'?await syncAuthoredWorkflowToFeishu(pool,id,'storage','assets',undefined,undefined,undefined,false,undefined,'stale'):
    await syncArchivedWorkflowToFeishu(pool,id,'storage','assets',undefined,false,undefined,false,'stale');
  expect((r as any).reason_code).toBe('feishu_authoring_version_changed');expect(state.calls).toHaveLength(0);
 }
});
test('新记录写可见题目ID，六字段回读通过才成功，且媒体上传不持有PG连接',async()=>{const pool=setup(false);let uploadHeldDb=-1;const r=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');uploadHeldDb=state.heldDb;expect(r.status).toBe('succeeded');expect((r as any).verification.status).toBe('passed');expect(state.fields['题目ID']).toBe(id);expect(state.exportOptions.deliveryLayout).toBeUndefined();expect(state.exportOptions.expectedAuthoringInput).toEqual(state.snapshot.authoring_input);expect(state.closed).toBe(true);expect(uploadHeldDb).toBe(0);});
test('仅同版未完成草稿可补空题目ID，已完成行缺ID保留原值',async()=>{
 for(const status of ['未完成','已完成']){
  const pool=setup();
  state.fields['题目是否完成']=status;
  delete state.fields['题目ID'];
  const result=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');
  expect(result.status).toBe(status==='未完成'?'succeeded':'failed');
  expect(state.fields['题目ID']).toBe(status==='未完成'?id:undefined);
  expect(state.calls.some((c:any)=>c.method==='PUT')).toBe(status==='未完成');
  expect(state.calls.some((c:any)=>c.method==='POST'&&!c.path.includes('/records/search'))).toBe(false);
 }
});
test('无标答分件声明的归档拒绝远端残留答案，不补 ID、不升完成、不误报同版',async()=>{
 for(const status of ['未完成','已完成']){
  const pool=setup();
  state.fields['题目是否完成']=status;
  if(status==='未完成')delete state.fields['题目ID'];
  state.fields['标准答案-附件']=[{name:'别版.docx',file_token:'stale'}];
  const result=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');
  expect(result.reason_code).toBe('feishu_snapshot_attachment_mismatch');
  expect(result.verification.fields).toContain('标准答案-附件');
  expect(state.calls.some((c:any)=>c.method==='PUT')).toBe(false);
 }
});
test('法律文字修订只更新同版未完成草稿，拒绝降级和下载期间人工改动',async()=>{
 for(const scenario of ['current','completed','edited']){
  const pool=setup();
  state.fields['题目是否完成']=scenario==='completed'?'已完成':'未完成';
  state.fields.prompt='旧正文';
  state.snapshot.question.manual_revision={attempt_id:'rev',before:'旧正文'};
  if(scenario==='edited')state.remote.get=()=>{state.fields.prompt='人工编辑';return archive.bytes;};
  const result=await syncAuthoredWorkflowToFeishu(pool,id,'storage','assets',undefined,'rev');
  expect(result.status).toBe(scenario==='current'?'succeeded':'failed');
  expect(state.fields['题目是否完成']).toBe(scenario==='completed'?'已完成':'未完成');
  expect(state.fields.prompt).toBe(scenario==='current'?'正文':scenario==='edited'?'人工编辑':'旧正文');
  expect(state.calls.some((c:any)=>c.method==='PUT')).toBe(scenario==='current');
 }
});
test('主体改名仅有旧文件名时拒绝换卷',async()=>{
 const pool=setup();
 const question=state.snapshot.question;
 state.fields['题目是否完成']='未完成';
 state.fields.prompt='旧正文';
 state.fields['输入附件'][0].name=filename;
 question.manual_revision={kind:'subject_names',attempt_id:'rev',
  before:{question:{...question,question:'旧正文'},attachment_names:[filename],material_binding:{materials:[{id:'old',sha256:'old'}]}},
  after:{question:{...question},material_binding:state.snapshot.authoring_input}};
 const result=await syncAuthoredWorkflowToFeishu(pool,id,'storage','assets',undefined,'rev');
 expect(result.reason_code).toBe('feishu_revision_old_value_conflict');
 expect(result.verification.fields).toContain('输入附件');
 expect(state.calls.some((c:any)=>c.method==='PUT'||c.path.includes('upload_all'))).toBe(false);
});
test('显式指定替换可保留已完成状态换卷，上传时记录变更则拒写',async()=>{
 for(const changed of [false,true]){
  const pool=setup();
  state.fields.prompt='旧正文';
  state.fields['输入附件'][0].name=filename;
  if(changed)state.onUpload=()=>{state.fields.prompt='人工编辑';};
  const result=await syncAuthoredWorkflowToFeishu(pool,id,'storage','assets',undefined,undefined,undefined,false,'record');
  expect(result.status).toBe(changed?'failed':'succeeded');
  expect(state.fields['题目是否完成']).toBe('已完成');
  expect(state.fields.prompt).toBe(changed?'人工编辑':'正文');
  expect(state.fields['输入附件'][0].name).toBe(changed?filename:archive.name);
  expect(state.calls.some((c:any)=>c.method==='PUT')).toBe(!changed);
 }
});
test('已有记录正文截断返回具体差异，绝不覆写',async()=>{const pool=setup();state.fields.prompt='';const r:any=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');expect(r.status).toBe('failed');expect(r.verification.status).toBe('failed');expect(r.verification.differences[0].field).toBe('prompt');expect(state.fields.prompt).toBe('');expect(state.calls.some((c:any)=>c.method==='POST'&&!c.path.includes('/records/search')&&!c.path.includes('upload_all'))).toBe(false);});
test('不同的人工题目ID不被覆盖',async()=>{const pool=setup();state.rows[0].fields['题目ID']='manual';state.fields['题目ID']='manual';const r:any=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');expect(r.status).toBe('failed');expect(r.verification.fields).toContain('题目ID');expect(state.calls.some((c:any)=>c.method==='PUT')).toBe(false);});
test('重复记录失败而非任选一条',async()=>{const pool=setup();state.rows.push(state.rows[0]);const r:any=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');expect(r.reason_code).toBe('feishu_duplicate_question_records');expect(r.verification.status).toBe('failed');});
test('网络读取失败是未完成，不是内容差异',async()=>{const pool=setup();state.networkError=true;const r:any=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');expect(r.status).toBe('failed');expect(r.verification.status).toBe('incomplete');expect(state.receipts.at(-1).verification.status).toBe('incomplete');});
test('回读时题目版本变化拒绝成功',async()=>{const pool=setup();state.changeOnRead=true;const r:any=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');expect(r.status).toBe('failed');expect(r.reason_code).toBe('feishu_source_changed');});
test('飞书附件缺失不能算核对通过',async()=>{const pool=setup();state.fields['输入附件']=[];const r:any=await syncArchivedWorkflowToFeishu(pool,id,'storage','assets');expect(r.status).toBe('failed');expect(r.verification.fields).toContain('输入附件');});

}
