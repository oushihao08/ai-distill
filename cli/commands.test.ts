/** CLI 命令契约测试：题目1为合成夹具，验证范围、稳定步骤身份、多模型派发、轻量／完整等待和只读结果边界。 */
import {describe, expect, test} from 'bun:test';
import {mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ApiClient} from './client';
import {HELP,runCommand} from './commands';
import {deliverySources,publicInputZip} from '../server/publishing/public-input';
import {buildXlsx,buildZip} from '../server/document-generation/xlsx';
import {buildDocx} from '../server/document-generation/docx';
import {listZipEntries} from '../server/materials/raw-package-inspector';
import {sha256Hex} from './shared';
import {validateManifest} from '../server/batch-dispatch/manifest';

const project = '00000000-0000-4000-8000-000000000001';
const question = '00000000-0000-4000-8000-000000000002';
const attempt = '00000000-0000-4000-8000-000000000003';
const second = '00000000-0000-4000-8000-000000000004';
function fixture(reply: (url: URL, init?: RequestInit) => unknown) {
  const calls: {url:URL;init?:RequestInit}[] = [];
  const client = new ApiClient(undefined, async (input, init) => {
    const url = new URL(String(input)); calls.push({url,init});
    return Response.json(reply(url,init));
  });
  return {client,calls};
}

describe('命令范围和结果', () => {
  test('私有审阅：元数据快验独立、回收另存原单、拒绝旧版本和缺项',async()=>{
    const root=await mkdtemp(join(tmpdir(),'review-sheet-'));
    const input=join(root,'input'),answer=join(root,'answer'),file=join(root,'question.json'),store=join(root,'review');
    const {client,calls}=fixture(()=>{throw new Error('unexpected HTTP');});
    try{
      await Promise.all([mkdir(input),mkdir(answer),writeFile(file,JSON.stringify({
        task_name:'本地夹具',task_type:'测试',question:'核准',rubric:['核对'],reference_answer:'说明',answer_approach:'复算',
      }))]);
      await Promise.all([writeFile(join(input,'原件.docx'),await buildDocx('样件')),
        writeFile(join(answer,'附件.docx'),await buildDocx('样件正文'))]);
      const pack=async(dir:string)=>(await runCommand(['feishu','local-pack','--workflow',question,'--attempt',attempt,
        '--file',file,'--input-dir',input,'--answer-dir',answer,'--out-dir',join(root,dir)],client)).data.manifest;
      const review=(path:string,...opts:string[])=>runCommand(['feishu','local-review','--manifest',path,'--review-dir',store,...opts],client);
      const one=await pack('v1');
      const meta=(await review(one,'--metadata-only')).data;
      expect(meta.mode).toBe('metadata-only');
      expect(JSON.parse(await readFile(meta.report,'utf8')).files[0].word.marks.ins.count).toBe(0);
      expect(await readdir(join(store,question))).not.toContain('latest.json');
      await expect(review(one,'--metadata-only','--expert-sheet')).rejects.toThrow('互斥');
      const {form}= (await review(one,'--expert-sheet')).data.expert;
      const returned=join(root,'合成测试单.docx');
      await expect(review(one,'--review-file',form)).rejects.toThrow('本人');
      const fill=Bun.spawnSync([process.env.PYTHON3_PATH||'python3','-I','-B','-c',`
from docx import Document
import sys
doc=Document(sys.argv[1])
person,items=doc.tables
for row,value in zip(person.rows[-3:],['合成夹具','2020-01-01T00:00+00:00','TEST']):
    row.cells[1].text=value
for row in items.rows[1:]:
    row.cells[1].text='通过'
    row.cells[2].text='仅验证表单结构'
items.rows[-1].cells[1].text='退改'
doc.save(sys.argv[2])
`,form,returned]);
      expect(fill.exitCode).toBe(0);
      const entry=(await review(one,'--review-file',returned)).data.expert;
      expect(entry).toMatchObject({status:'recorded',claimed_decision:'退改',reused:false});
      expect(JSON.parse(await readFile(entry.receipt,'utf8')).form_sha256).toBe(sha256Hex(await readFile(returned)));
      expect((await review(one,'--review-file',returned)).data.expert.reused).toBe(true);
      await writeFile(join(answer,'附件.docx'),await buildDocx('修订件'));
      const two=await pack('v2');
      expect((await review(two,'--expert-sheet')).data.redlines).toHaveLength(1);
      await expect(review(one,'--review-file',returned)).rejects.toThrow('旧单');
      await expect(review(two,'--review-file',returned)).rejects.toThrow('版本或对象');
      expect(calls).toEqual([]);
    }finally{await rm(root,{recursive:true,force:true});}
  },30000);
  test('私有附件复核：同工作流不同角色隔离、实际两版正文差异、重复复用、缓存对账和防篡改',async()=>{
    const root=await mkdtemp(join(tmpdir(),'review-cli-'));
    const input=join(root,'input'),answer=join(root,'answer'),file=join(root,'question.json'),store=join(root,'review');
    const {client,calls}=fixture(()=>{throw new Error('unexpected HTTP');});
    try{
      await Promise.all([mkdir(input),mkdir(answer),writeFile(file,JSON.stringify({
        task_name:'核对',task_type:'法律',question:'核准',rubric:['核对'],reference_answer:'说明',answer_approach:'复算',
      }))]);
      const workbook=buildXlsx([{name:'核对',columns:['金额','对照'],rows:[
        {金额:12,对照:{formula:'A2*2',cached_value:24}},{金额:2,对照:{formula:'A3+2',cached_value:5}},
      ]}]);
      const first=await buildDocx('原金额 10', {attachment:{name:'意见.docx',role:'标准答案-附件'}});
      const last=await buildDocx('新金额 12');
      await Promise.all([writeFile(join(input,'意见.docx'),first),writeFile(join(answer,'意见.docx'),first),
        writeFile(join(answer,'试算.xlsx'),workbook)]);
      const pack=(dir:string,id:string)=>runCommand(['feishu','local-pack','--workflow',question,'--attempt',id,
        '--file',file,'--input-dir',input,'--answer-dir',answer,'--out-dir',join(root,dir),'--review-dir',store],client);
      const one=(await pack('v1',attempt)).data.review;
      expect(one).toMatchObject({reused:false,redlines:[],warnings:1});
      const firstReport=JSON.parse(await readFile(one.report,'utf8'));
      expect(firstReport.report_version).toBe(2);
      expect(firstReport.files[1].office).toMatchObject({
        creator_present:false,last_modifier_present:false,
        application:'文档导出服务',
      });
      const file1Rev=Number(firstReport.files[1].office.revision);
      const file1Time=Number(firstReport.files[1].office.editing_minutes);
      expect(file1Rev).toBeGreaterThanOrEqual(2);
      expect(file1Rev).toBeLessThanOrEqual(12);
      expect(file1Time).toBeGreaterThanOrEqual(18);
      expect(file1Time).toBeLessThanOrEqual(165);
      expect(Date.parse(firstReport.files[1].office.created)).toBeLessThan(Date.parse(firstReport.files[1].office.modified));
      expect(firstReport.files[2].office.revision).toBeNull();
      expect(firstReport.files[2].workbook.issues).toEqual([{sheet:'核对',cell:'B3',reason:'数值与缓存不一致'}]);
      await writeFile(join(answer,'意见.docx'),last);
      const two=(await pack('v2',second)).data;
      expect(two.review.redlines).toHaveLength(1);
      const diff=listZipEntries(await readFile(two.review.redlines[0])).get('word/document.xml')!().toString();
      expect(diff).toContain('<w:delText xml:space="preserve">原金额 10</w:delText>');
      expect(diff).toContain('<w:t xml:space="preserve">新金额 12</w:t>');
      expect(diff).toContain('w:author="系统版本比较"');
      const report=JSON.parse(await readFile(two.review.report,'utf8'));
      expect(report.files.map((item:any)=>item.status)).toEqual(['unchanged','changed','unchanged']);
      expect(sha256Hex(await readFile(join(root,'v2','标答附件','意见.docx')))).toBe(sha256Hex(last));
      expect((await readdir(join(root,'v2','公开','案卷')))).toEqual(['意见.docx']);
      const retry=['feishu','local-review','--manifest',two.manifest,'--review-dir'];
      const runs=await Promise.all([runCommand([...retry,store],client),runCommand([...retry,store],client)]);
      for(const run of runs)expect(run.data).toMatchObject({reused:true,report:two.review.report});
      await expect(runCommand([...retry,join(root,'v2','公开','bad')],client)).rejects.toThrow('分开');
      await writeFile(two.review.redlines[0],'changed');
      await expect(runCommand([...retry,store],client)).rejects.toThrow('校验失败');
      expect(await readdir(store)).toEqual([question]);
      expect(calls).toHaveLength(0);
    }finally{await rm(root,{recursive:true,force:true});}
  });
  test('作者用量仅投影本地数值，区分增量、轮合计、AGY 原始回执和缺失记录', async () => {
    const root=await mkdtemp(join(tmpdir(),'usage-cli-'));
    const {client,calls}=fixture(()=>{throw new Error('unexpected HTTP');});
    const args=['workflow','authoring','usage','--workspace',root,'--json'];
    const path=join(root,'output','events.jsonl');
    try {
      await mkdir(join(root,'output'));
      const delta={input_tokens:10,cached_input_tokens:7,output_tokens:3,reasoning_output_tokens:1};
      const usage={input_tokens:20,cached_input_tokens:14,output_tokens:6,reasoning_output_tokens:2};
      const events=[
        {type:'turn.started'}, {type:'distill.usage_delta',delta}, {type:'distill.usage_delta',delta},
        {type:'turn.completed',usage}, {type:'turn.started'}, {type:'distill.usage_delta',delta},
        {type:'turn.completed',usage}, {type:'turn.started'}, {type:'turn.completed',usage},
        {type:'distill.acp_turn',usage:{inputTokens:5,cachedReadTokens:3}},
        {event:'result',result:{response:'private',usage:{input_tokens:8,other:123}}},
      ];
      await writeFile(path,events.map(e=>JSON.stringify(e)).join('\n')+'\n{');
      const {data}=await runCommand(args,client);
      expect(data.invalid_lines).toBe(1);
      expect(data.records.map((r:any)=>r.reconciled).filter((x:any)=>x!==undefined)).toEqual([true,false,null]);
      expect(data.records[2]).toMatchObject({source:'codex.turn',turn:1,usage:{uncached_input_tokens:6}});
      expect(data.records.slice(-2)).toEqual([
        {source:'agy.acp_turn',line:10,usage:{inputTokens:5,cachedReadTokens:3}},
        {source:'agy.result',line:11,usage:{input_tokens:8}},
      ]);
      await rm(path);
      await writeFile(join(root,'other'),'{}');
      await symlink(join(root,'other'),path);
      await expect(runCommand(args,client)).rejects.toThrow('无法读取');
      expect(calls).toHaveLength(0);
    } finally {
      await rm(root,{recursive:true,force:true});
    }
  });
  test('authoring-mode 仅透传到本地作者，本地旧命令保持原请求体', async () => {
    const {client,calls}=fixture(()=>({results:[{workflow_id:question,status:'queued',attempt_id:attempt}]}));
    const args=['step','dispatch','author_question','--project',project,'--ids',question];
    await runCommand(args,client);
    expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({workflow_ids:[question]});
    const modes=[['codex','standard'],['codex','goal'],['codex','fork'],['agy','goal'],['agy','fork'],['agy','standard']] as const;
    for(const [provider,mode] of modes){
      await runCommand([...args,'--provider',provider,'--authoring-mode',mode],client);
      expect(JSON.parse(String(calls.at(-1)!.init!.body))).toEqual({
        workflow_ids:[question],authoring_settings:{provider,authoring_mode:mode},
      });
    }
    await expect(runCommand([...args,'--authoring-mode','invalid'],client)).rejects.toThrow('authoring-mode');
    await expect(runCommand([...args,'--web','gemini','--authoring-mode','goal'],client)).rejects.toThrow('authoring-mode');
    await expect(runCommand([...args,'--provider','gemini-web','--authoring-mode','fork'],client)).rejects.toThrow('authoring-mode');
    await expect(runCommand(['step','dispatch','publish_export','--authoring-mode','fork'],client)).rejects.toThrow('authoring-mode');
    expect(calls).toHaveLength(1+modes.length);
  });
  test('Gemini 盲测按步骤 4 版本分发公开文本与八栏，拒绝跨版、错卷和覆盖',async()=>{
    const root=await mkdtemp(join(tmpdir(),'ale-blind-'));
    const zip=join(root,'case.zip'), input=join(root,'input'), output=join(root,'output');
    const answer=join(root,'answer.txt');
    const item={id:'R1',score:100,target_and_points:'a',pass_criteria:'b',professional_rationale:'c',
      source_location:'d',numeric_and_tolerance:'e',acceptable_alternatives:'f',failure_candidates:'g'};
    const pkg={schema_version:'ale_expert_v1',domain_l2_code:'LEG-01',starter_project_files:[],
      input_material_manifest:[{filename:'卷.txt',sha256:sha256Hex('材料')}],
      rubric_items:[{...item,private:'x'}],reference_files:['private']};
    const result={question:'公开',reference_answer:'私有',question_version:'q',rubric_version:'r',
      rubric:[{id:'R1',max_score:100}],ale_expert_package:pkg};
    const {client}=fixture(()=>({workflow:{id:question},project:{parent_name:'ALE专家出题'},
      steps:[{ordinal:4,status:'succeeded',result}]}));
    const args=['gemini','blind','answer','--workflow',question,'--file',zip,'--out-dir',input];
    const grade=['gemini','blind','grade','--workflow',question,'--input-dir',input,'--file',answer,'--out-dir',output];
    try{
      await writeFile(zip,buildZip([{name:'卷.txt',data:'另一卷'}]));
      await expect(runCommand(args,client)).rejects.toThrow('SHA-256');
      await writeFile(zip,buildZip([{name:'卷.txt',data:'材料'},{name:'authoring-contract.txt',data:'内部'}]));
      const sent=await runCommand(args,client);
      const text='公开\n\n===== 卷.txt =====\n材料\n';
      expect(await readFile(sent.data.upload,'utf8')).toBe(text);
      await expect(runCommand(args,client)).rejects.toThrow();
      await writeFile(answer,'答卷');
      result.rubric_version='r2';
      await expect(runCommand(grade,client)).rejects.toThrow('跨版');
      result.rubric_version='r';
      const graded=await runCommand(grade,client);
      expect(await readFile(graded.data.upload,'utf8')).toBe(
        text+'\n【冻结评分细则】\n'+JSON.stringify([item],null,2)+'\n【实际答卷】\n答卷');
    } finally {await rm(root,{recursive:true,force:true});}
  });
  test('原生 Gemini 冻结到步骤 4，拒绝混用模型和恢复活动尝试',async()=>{
    expect((await runCommand(['gemini','task','status','--help'])).help).toContain('space、page 和 URL');
    const {client,calls}=fixture(url=>url.pathname.endsWith('/recover-draft')
      ?{id:attempt,input_digest:'abc',status:'running'}:{results:[{workflow_id:question,status:'queued',attempt_id:attempt}]});
    const args=['step','dispatch','author_question','--project',project,'--ids',question,'--provider','gemini-web','--skill-path','legal'];
    await runCommand(args,client);
    expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({workflow_ids:[question],web_settings:{provider:'gemini',mode:'gemini-native'},authoring_settings:{skill_path:'legal'}});
    await expect(runCommand([...args,'--effort','high'],client)).rejects.toThrow('gemini-web');
    await expect(runCommand(['gemini','task','resume','--workflow',question,'--attempt',attempt],client)).rejects.toThrow('失败');
    expect(calls).toHaveLength(2);
  });
  test('送测与飞书共用分件命名，显式合册仅接收已合并的单一来源',()=>{
    const volumes=['案卷材料-卷01.docx','案卷材料-卷02.docx'].map(filename=>({filename,bytes:Buffer.from(filename)}));
    expect(deliverySources(volumes,false)).toEqual({pdfSources:volumes,docxNames:volumes.map(file=>file.filename)});
    const sources=['001-核定书.docx','002-明细.docx'].map(filename=>({filename,bytes:Buffer.from(filename)}));
    expect(deliverySources(sources,false)).toEqual({pdfSources:sources,docxNames:sources.map(file=>file.filename)});
    expect(()=>deliverySources(sources,true)).toThrow('合册输入');
    expect(deliverySources(sources.slice(0,1),true)).toEqual({pdfSources:[{filename:'案卷材料.docx',bytes:sources[0]!.bytes}],docxNames:['材料.docx']});
  });
  test('送测导出只落公开题面和交付卷，保留顺序，独占目录',async()=>{
    const root=await mkdtemp(join(tmpdir(),'public-input-'));
    const out=join(root,'公开');
    const api=new ApiClient(undefined,async(url,init)=>{
      expect(String(url)).toEndWith('/api/workflows/'+question+'/public-input');
      expect(init?.method).toBe('POST');
      const zip=publicInputZip('核算',[{name:'案卷.pdf',bytes:Buffer.from('%PDF-1.4')}]);
      return new Response(Uint8Array.from(zip).buffer);
    });
    try{
      const args=['workflow','public-input','export','--workflow',question,'--out-dir',out];
      const result=await runCommand(args,api);
      expect(result.data.files.map((f:any)=>f.path)).toEqual(['题面.txt','案卷/案卷.pdf']);
      expect((await readdir(out)).sort()).toEqual(['案卷','题面.txt']);
      expect(await readdir(join(out,'案卷'))).toEqual(['案卷.pdf']);
      expect(await readFile(join(out,'题面.txt'),'utf8')).toBe('核算');
      await expect(runCommand(args,api)).rejects.toThrow();
      const combined=new ApiClient(undefined,async(url)=>{
        expect(String(url)).toEndWith('/public-input?combined=true');
        return new Response(Uint8Array.from(publicInputZip('核算',[{name:'材料.docx',bytes:Buffer.from('sample')}])).buffer);
      });
      await runCommand([...args.slice(0,-1),join(root,'合册'),'--combined'],combined);
    }finally{await rm(root,{recursive:true,force:true});}
  });
  test('双附件本地封包隔离公开卷与标答，摘要不匹配和同名换件均在联网前拒绝',async()=>{
    const root=await mkdtemp(join(tmpdir(),'local-question-'));
    const input=join(root,'input'),answer=join(root,'answer'),file=join(root,'question.json'),out=join(root,'packed');
    try{
      await Promise.all([mkdir(input),mkdir(answer),writeFile(file,JSON.stringify({
        task_name:'对账',task_type:'法律',question:'核数',rubric:[{criterion:'核准金额'}],reference_answer:'参考值',answer_approach:'复算',
      }))]);
      await Promise.all([writeFile(join(input,'卷.pdf'),'%PDF-1.4'),writeFile(join(answer,'意见.pdf'),'%PDF-1.5')]);
      const packed=await runCommand(['feishu','local-pack','--workflow',question,'--attempt',attempt,'--file',file,'--input-dir',input,'--answer-dir',answer,'--out-dir',out]);
      const manifest=join(out,'manifest.json');
      expect((await runCommand(['feishu','local-check','--manifest',manifest])).data).toEqual(packed.data);
      expect(await readFile(join(out,'公开','题面.txt'),'utf8')).toBe('核数');
      expect(packed.data.answers[0].name).toBe('意见.pdf');
      expect(HELP).toContain('--input-zip');
      await expect(runCommand(['feishu','local-sync','--input-zip','--manifest',manifest,'--base-token','baseTestToken12345','--table','tblTestTable12345','--out',join(root,'r.json')])).rejects.toThrow('manifest-sha256');
      await expect(runCommand(['feishu','local-sync','--manifest',manifest,'--base-token','baseTestToken12345','--table','tblTestTable12345','--out',join(root,'r.json')])).rejects.toThrow('manifest-sha256');
      const stray=join(out,'公开','内部说明.txt');
      await writeFile(stray,'未登记');
      await expect(runCommand(['feishu','local-check','--manifest',manifest])).rejects.toThrow('未列入快照');
      await rm(stray);
      await writeFile(join(out,'标答附件','意见.pdf'),'%PDF-1.6');
      await expect(runCommand(['feishu','local-check','--manifest',manifest])).rejects.toThrow('已变化');

      // E1 新旗标：--plain-text-answer + --proof-dir 隔离在 公开/ 之外，且禁止走旧 local-sync
      const proofDir=join(root,'proof');
      const outProof=join(root,'packed-proof');
      await mkdir(proofDir);
      await writeFile(join(proofDir,'截图.png'),Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x00,0x00,0x0d]));
      const packedProof=await runCommand(['feishu','local-pack','--workflow',question,'--attempt',attempt,'--file',file,'--input-dir',input,'--plain-text-answer','--proof-dir',proofDir,'--max-input-bytes','15000000','--out-dir',outProof]);
      expect(packedProof.data.answers).toEqual([]);
      expect(packedProof.data.answer_mode).toBe('plain_text');
      expect(packedProof.data.proofs[0].name).toBe('截图.png');
      expect((await readdir(join(outProof,'公开'))).sort()).toEqual(['案卷','题面.txt']);
      expect((await runCommand(['feishu','local-check','--manifest',packedProof.data.manifest,'--max-input-bytes','15000000'])).data).toEqual(packedProof.data);
      await expect(runCommand(['feishu','local-sync','--manifest',packedProof.data.manifest,'--manifest-sha256',packedProof.data.manifest_sha256,'--base-token','baseTestToken12345','--table','tblTestTable12345','--out',join(root,'r2.json')])).rejects.toThrow('不支持旧版 feishu local-sync');
    }finally{await rm(root,{recursive:true,force:true});}
  });
  test('批量派发将已归档跳过视为明确完成回执，不要求重新创建attempt',async()=>{
    const {client,calls}=fixture(()=>({results:[{workflow_id:question,status:'already_archived',reason:'题目已归档，已跳过'}]}));
    const result=await runCommand(['step','dispatch','author_question','--project',project,'--ids',question],client);
    expect(result.outcome).toBe('complete');expect(result.attempt_ids).toEqual([]);expect(result.dispatch[0].status).toBe('already_archived');expect(calls).toHaveLength(1);
  });
  test('材料包版本和建题走独立 API，并且普通题目清单排除材料包',async()=>{
    const {client,calls}=fixture((url,init)=>{
      if(url.pathname===`/api/projects/${project}/material-packages`)return{items:[{id:question,workflow_kind:'material_package'}],page:1,page_size:100,has_more:false};
      if(url.pathname===`/api/projects/${project}/questions`)return{workflows:[{id:second,workflow_kind:'question',source_workflow_id:question}],page:1,has_more:false};
      if(url.pathname.endsWith('/versions'))return[{id:attempt}];
      if(init?.method==='POST')return{id:second};
      return{};
    });
    expect((await runCommand(['material-package','list','--project',project],client)).data.items).toHaveLength(1);
    expect((await runCommand(['question','list','--project',project],client)).data).toEqual({items:[{id:second,workflow_kind:'question',source_workflow_id:question}],page:1,has_more:false});
    expect((await runCommand(['material-package','versions','--workflow',question],client)).data).toEqual([{id:attempt}]);
    await runCommand(['question','create','--material-package',question,'--title','题目二','--redaction-attempt',attempt,'--level','L4','--scenario','LS04'],client);
    const created=calls.at(-1)!;
    expect(created.url.pathname).toBe(`/api/material-packages/${question}/questions`);
    expect(JSON.parse(String(created.init?.body))).toMatchObject({title:'题目二',redaction_attempt_id:attempt,target_level:'L4',scenario:'LS04'});
  });
  test('等待默认请求轻量视图，即使旧服务返回正文也只保留状态元信息',async()=>{
    const {client,calls}=fixture(()=>({id:attempt,workflow_id:question,ordinal:4,status:'failed',completed:true,error:'可检查后重试',result:{text:'大段题包'},input:{secret:'不应输出'}}));
    const result=await runCommand(['attempt','wait','--ids',attempt],client);
    expect(calls[0].url.searchParams.get('view')).toBe('status');
    expect(result.attempts[0]).toMatchObject({id:attempt,workflow_id:question,ordinal:4,status:'failed',error:'可检查后重试',completed:true});
    expect(result.attempts[0]).not.toHaveProperty('result');expect(result.attempts[0]).not.toHaveProperty('input');
    expect(result.outcome).toBe('partial');
  });
  test('显式full等待与attempt show保留完整结果读取能力',async()=>{
    const {client,calls}=fixture(()=>({id:attempt,status:'succeeded',completed:true,result:{text:'完整题包'}}));
    const waited=await runCommand(['attempt','wait','--ids',attempt,'--full'],client);
    expect(waited.attempts[0].result.text).toBe('完整题包');expect(calls[0].url.searchParams.has('view')).toBe(false);
    const shown=await runCommand(['attempt','show','--attempt',attempt],client);
    expect(shown.data.result.text).toBe('完整题包');
  });
  test('四步平台流程可完整派发、归档与导出，任务关系不丢失', async () => {
    const posts:string[]=[];
    const {client}=fixture((url,init)=>{
      if(init?.method==='POST') {
        posts.push(url.pathname);
        if(url.pathname.endsWith('/export'))return {id:second,status:'succeeded',workflow_count:1};
        return {results:[{workflow_id:question,status:'queued',attempt_id:attempt,attempt_ids:[attempt,second]}]};
      }
      if(url.pathname.includes('/attempts/'))return {id:url.pathname.split('/').at(-1),status:'succeeded',completed:true};
      return {workflow:{id:question,title:'题目1'},steps:[{ordinal:4,status:'succeeded'},{ordinal:8,status:'succeeded'}]};
    });
    for(const key of ['receive_materials','redact_materials','author_question','publish_export']) {
      const dispatched=await runCommand(['step','dispatch',key,'--project',project,'--ids',question],client);
      const done=await runCommand(['attempt','wait','--ids',dispatched.attempt_ids.join(',')],client);
      expect(done.attempts).toHaveLength(2);expect(done.outcome).toBe('complete');
    }
    const result=await runCommand(['result','show','--workflow',question],client);
    expect(result.business).toEqual({execution_status:'succeeded',authoring_status:'succeeded',publication_status:'succeeded'});
    await runCommand(['export','create','--project',project],client);
    expect(posts).toHaveLength(5);
  });
  test('result show 原样映射出题与归档步骤状态，不伪造未完成状态', async () => {
    const {client}=fixture(()=>({steps:[{ordinal:4,status:'succeeded'},{ordinal:8,status:'waiting'}]}));
    const result=await runCommand(['result','show','--workflow',question],client);
    expect(result.business).toEqual({execution_status:'waiting',authoring_status:'succeeded',publication_status:'waiting'});
  });
  test('产物及Excel下载使用独立接口且禁止覆盖本机文件', async () => {
    const root=await mkdtemp(join(tmpdir(),'ai-distill-cli-test-'));
    const paths:string[]=[];
    const client=new ApiClient(undefined,async url=>{paths.push(new URL(url).pathname);return new Response('export bytes');});
    try {
      for(const kind of ['artifact','export']) {
        const out=join(root,`${kind}.txt`);
        await runCommand([kind,'download',`--${kind}`,second,'--out',out],client);
        expect(await readFile(out,'utf8')).toBe('export bytes');
        await expect(runCommand([kind,'download',`--${kind}`,second,'--out',out],client)).rejects.toThrow('无法写入');
      }
      expect(paths).toContain(`/api/artifacts/${second}/download`);expect(paths).toContain(`/api/exports/${second}/download`);
    } finally {await rm(root,{recursive:true,force:true});}
  });
  test('等待外层预算到期会中断本次读取，后台任务仍未取消', async () => {
    let methods:string[]=[];
    const client=new ApiClient(undefined,async (_input,init)=>{
      methods.push(init!.method!);
      return await new Promise<Response>((_resolve,reject)=>init!.signal!.addEventListener('abort',()=>reject(new Error('deadline')),{once:true}));
    });
    const result=await runCommand(['attempt','wait','--ids',attempt,'--timeout','10ms'],client);
    expect(result.outcome).toBe('waiting');expect(methods).toEqual(['GET']);
    expect(result.attempts[0].id).toBe(attempt);
  });
  test('空派发响应不能显示全部接受', async () => {
    const {client}=fixture(()=>({results:[]}));
    const result=await runCommand(['step','dispatch','author_question','--project',project,'--ids',question],client);
    expect(result.outcome).toBe('partial');
  });
  test.each([
    [{workflow_id:second,status:'queued',attempt_id:attempt},'其他题目的回执'],
    [{workflow_id:question,status:'unknown',attempt_id:attempt},'未知状态'],
    [{workflow_id:question,status:'queued',attempt_id:'not-a-uuid'},'无效attempt'],
  ])('派发回执拒绝%s，不能用数量相同冒充本次题目已受理',async(row)=>{
    const {client}=fixture(()=>({results:[row]}));
    const result=await runCommand(['step','dispatch','author_question','--project',project,'--ids',question],client);
    expect(result.outcome).toBe('partial');
    expect(result.dispatch).toEqual([]);
    expect(result.batches[0].error).toMatchObject({kind:'invalid_response',outcome_unknown:true});
  });
  test('删除题目要求匹配期次与精确标题，并拒绝存在活动尝试的题目', async () => {
    const {client,calls}=fixture((url,init)=>{
      if(url.pathname===`/api/workflows/${question}`&&init?.method==='DELETE')return{deleted:true};
      if(url.pathname===`/api/workflows/${question}`)return{workflow:{id:question,project_id:project,workflow_kind:'question',title:'重复题目'},attempts:[]};
      return{deleted:true};
    });
    await runCommand(['question','delete','--project',project,'--workflow',question,'--confirm-title','重复题目'],client);
    expect(calls.at(-1)?.init?.method).toBe('DELETE');
    const mismatch=await runCommand(['question','delete','--project',project,'--workflow',question,'--confirm-title','错误题目'],client).catch(error=>error);
    expect(mismatch).toBeInstanceOf(Error);
    expect(calls.filter(call=>call.init?.method==='DELETE')).toHaveLength(1);
    const activeClient=fixture(url=>({workflow:{id:question,project_id:project,workflow_kind:'question',title:'重复题目'},attempts:[{status:'waiting'}]})).client;
    await expect(runCommand(['question','delete','--project',project,'--workflow',question,'--confirm-title','重复题目'],activeClient)).rejects.toThrow('活动尝试');
  });
  test('所有可见步骤使用稳定身份，不依赖显示顺序', async () => {
    for(const [key,ordinal] of [['receive_materials',1],['redact_materials',9],['author_question',4],['publish_export',8]] as const) {
      const {client,calls}=fixture(()=>({results:[{workflow_id:question,status:'queued',attempt_id:attempt}]}));
      await runCommand(['step','dispatch',key,'--project',project,'--ids',question],client);
      expect(calls[0].url.pathname).toBe(`/api/projects/${project}/steps/${ordinal}/run-batch`);
    }
    for(const invalidKey of ['extract_text','load_rules','unknown_step']){
      const {client}=fixture(()=>({}));
      await expect(runCommand(['step','dispatch',invalidKey,'--project',project,'--ids',question],client)).rejects.toThrow('隐藏步骤');
    }
  });
  test('101道题分组，不扩大范围；后组断开仍保留已提交任务', async () => {
    const selected=Array.from({length:101},(_,i)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`);
    let count=0;
    const client=new ApiClient(undefined,async(_url,init)=>{
      const body=JSON.parse(String(init?.body));count++;
      if(count===2)throw new Error('disconnected');
      expect(body.workflow_ids).toHaveLength(100);
      return Response.json({results:body.workflow_ids.map((workflow_id:string)=>({workflow_id,status:'queued',attempt_id:attempt}))});
    });
    const result=await runCommand(['step','dispatch','author_question','--project',project,'--ids',selected.join(',')],client);
    expect(result.outcome).toBe('partial');expect(result.dispatch).toHaveLength(100);
    expect(result.attempt_ids).toEqual([attempt]);expect(count).toBe(2);
    expect(result.batches[1].error.outcome_unknown).toBe(true);
  });
  test('批量状态读取分100条并指出不存在题目', async () => {
    const {client,calls}=fixture(()=>({}));
    const result=await runCommand(['workflow','status','--project',project,'--ids',question],client);
    expect(result.outcome).toBe('partial');expect(result.missing_workflow_ids).toEqual([question]);
    expect(calls[0].url.pathname).toBe(`/api/projects/${project}/workflow-status`);
  });
  test('等待保留多模型各自终态和单项读取失败', async () => {
    const {client}=fixture(url=>url.pathname.endsWith(attempt)
      ? {id:attempt,status:'succeeded',completed:true,result:{model_id:'m1'}}
      : {id:second,status:'skipped',completed:true});
    const result=await runCommand(['attempt','wait','--ids',`${attempt},${second}`],client);
    expect(result.attempts.map((a:any)=>a.status)).toEqual(['succeeded','skipped']);
    expect(result.outcome).toBe('complete');
  });
  test('模拟题目1从入库走到交付归档，目标处无额外派发', async () => {
    let current=0;
    const order=[1,9,4,8];
    const {client,calls}=fixture((url,init)=>{
      if(init?.method==='POST') {
        expect(url.pathname).toBe(`/api/projects/${project}/steps/${order[current++]}/run-batch`);
        return {results:[{workflow_id:question,status:'queued',attempt_id:attempt}]};
      }
      if(url.pathname.includes('/attempts/'))return {id:attempt,status:'succeeded',completed:true};
      return {workflow:{id:question,title:'题目1'},steps:[{ordinal:8,status:'succeeded'}]};
    });
    for(const step of ['receive_materials','redact_materials','author_question','publish_export']) {
      const submitted=await runCommand(['step','dispatch',step,'--project',project,'--ids',question],client);
      await runCommand(['attempt','wait','--ids',submitted.attempt_ids.join(',')],client);
      await runCommand(['result','show','--workflow',question],client);
    }
    expect(current).toBe(4);
    expect(calls.filter(c=>c.init?.method==='POST')).toHaveLength(4);
    expect(calls.some(c=>/export|revisions|\/steps\/(5|6|7)\//.test(c.url.pathname))).toBe(false);
  });
  test('workflow publish 无参不发空 JSON 对象，带参仅发对应字段', async () => {
    const noArg=fixture(()=>({id:attempt,reused:false}));
    await runCommand(['workflow','publish','--workflow',question],noArg.client);
    expect(noArg.calls[0].url.pathname).toBe(`/api/workflows/${question}/publish`);
    expect(noArg.calls[0].init?.method).toBe('POST');
    expect(noArg.calls[0].init?.body).toBeUndefined();

    const skipOpt=fixture(()=>({id:attempt,reused:false}));
    await runCommand(['workflow','publish','--workflow',question,'--pilot-skip-optional'],skipOpt.client);
    expect(JSON.parse(String(skipOpt.calls[0].init?.body))).toEqual({pilot_skip_optional:true});

    const withId=fixture(()=>({id:attempt,reused:false}));
    await runCommand(['workflow','publish','--workflow',question,'--task-id','LAW-001','--org','org-1'],withId.client);
    expect(JSON.parse(String(withId.calls[0].init?.body))).toEqual({delivery_identity:{task_id:'LAW-001',org:'org-1'}});
  });
  test('只读命令和显式写入命令映射到现有 API', async () => {
    const matrix:[string[],string,string,unknown?][]=[
      [['project','list'],'/api/projects','GET'],
      [['project','show','--project',project],`/api/projects/${project}`,'GET'],
      [['question','list','--project',project],`/api/projects/${project}/questions`,'GET'],
      [['material-package','list','--project',project],`/api/projects/${project}/material-packages`,'GET'],
      [['rules','list','--project',project],`/api/projects/${project}/rules`,'GET'],
      [['models','api-catalog'],'/api/llm-api/models','GET'],
      [['attempt','show','--attempt',attempt],`/api/attempts/${attempt}`,'GET'],
      [['result','list'],'/api/results','GET'],
      [['export','list','--project',project],`/api/projects/${project}/exports`,'GET'],
      [['monitor','show'],'/api/monitor','GET'],
      [['project','sync','--project',project],`/api/projects/${project}/sync-folder`,'POST',{}],
      [['export','create','--project',project,'--batch','本批'],`/api/projects/${project}/export`,'POST',{batch:'本批'}],
      [['project','create','--name','测试','--material-backend','legacy','--material-root','/tmp/questions','--skill-path','/tmp/skill'], '/api/projects','POST',{name:'测试',description:'',material_backend:'legacy',material_root:'/tmp/questions',local_skill_path:'/tmp/skill'}],
      [['project','create','--name','测试 - 第五期','--parent-name','测试','--phase-name','第五期','--material-backend','legacy','--material-root','/tmp/测试/第五期/questions'], '/api/projects','POST',{name:'测试 - 第五期',description:'',material_backend:'legacy',material_root:'/tmp/测试/第五期/questions',parent_name:'测试',phase_name:'第五期'}],
    ];
    for(const [args,path,method,body] of matrix) {
      const {client,calls}=fixture((url,init)=>init?.method==='POST'&&url.pathname==='/api/projects'?{id:project}:{workflows:[]});await runCommand(args,client);
      expect(calls[0].url.pathname).toBe(path);expect(calls[0].init?.method).toBe(method);
      if(body)expect(JSON.parse(String(calls[0].init?.body))).toEqual(body);
    }
  });
  test('规则路径正确编码，不解释为额外参数', async () => {
    const {client,calls}=fixture(()=>({text:'skill'}));
    await runCommand(['rules','file','--project',project,'--path','skill/规则 &说明.md'],client);
    expect(calls[0].url.searchParams.get('path')).toBe('skill/规则 &说明.md');
    expect(calls[0].url.searchParams.size).toBe(1);
  });
  test('等待读取失败保留其他任务结果，中断不触发写请求', async () => {
    const client=new ApiClient(undefined,async input=>input.includes(attempt)?Response.json({id:attempt,status:'succeeded'}):new Response('',{status:404}));
    const result=await runCommand(['attempt','wait','--ids',`${attempt},${second}`],client);
    expect(result.outcome).toBe('partial');expect(result.attempts[0].status).toBe('succeeded');
    expect(result.attempts[1].read_error.http_status).toBe(404);
    const controller=new AbortController();controller.abort();
    await expect(runCommand(['attempt','wait','--ids',attempt],client,controller.signal)).rejects.toThrow('中断');
  });
  test('脱敏使用 ordinal 9，保留所有模型任务和部分失败', async () => {
    const {client,calls} = fixture(() => ({results:[
      {workflow_id:question,status:'queued',attempt_id:attempt,attempt_ids:[attempt,second]},
      {workflow_id:second,status:'not_ready',reason:'前置未完成'},
    ]}));
    const result = await runCommand(['step','dispatch','redact_materials','--project',project,'--ids',`${question},${second}`],client);
    expect(calls[0].url.pathname).toBe(`/api/projects/${project}/steps/9/run-batch`);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({workflow_ids:[question,second]});
    expect(result.outcome).toBe('partial');
    expect(result.attempt_ids).toEqual([attempt,second]);
  });
  test('拒绝未选范围、混用范围、隐藏步骤和未知参数，且不发请求', async () => {
    const {client,calls} = fixture(() => ({}));
    for (const args of [
      ['step','dispatch','author_question','--project',project],
      ['step','dispatch','author_question','--project',project,'--ids',question,'--all'],
      ['step','dispatch','load_rules','--project',project,'--ids',question],
      ['step','dispatch','author_question','--project',project,'--ids',question,'--reset'],
    ]) await expect(runCommand(args,client)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
  test('all 先冻结项目题目 ID，再按明确数组派发', async () => {
    const {client,calls} = fixture(url => url.pathname===`/api/projects/${project}/workflow-ids`
      ? {items:[{id:question,workflow_kind:'question'}],page:1,page_size:500,has_more:false} : {results:[]});
    await runCommand(['step','dispatch','author_question','--project',project,'--all'],client);
    expect(calls[0]!.url.pathname).toBe(`/api/projects/${project}/workflow-ids`);
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({workflow_ids:[question]});
  });
  test('脱敏文本始终指定 redacted_only，不读原件', async () => {
    const {client,calls}=fixture(()=>({text:'脱敏正文'}));
    await runCommand(['material','text','--workflow',question,'--material',second,'--redacted-only'],client);
    expect(calls[0].url.searchParams.get('redacted_only')).toBe('true');
  });
  test('等待到失败也是终态但不能报告成功；单次等待不超过30秒', async () => {
    let count=0;
    const {client,calls}=fixture(()=>++count===1?{id:attempt,status:'running',completed:false}:{id:attempt,status:'failed',completed:true,error:'invalid_response'});
    const result=await runCommand(['attempt','wait','--ids',attempt,'--timeout','1h'],client);
    expect(result.outcome).toBe('partial');
    expect(calls.every(call=>Number(call.url.searchParams.get('wait_ms'))<=30000)).toBe(true);
    expect(calls.every(call=>!call.init?.method||call.init.method==='GET')).toBe(true);
  });
  test('超时不取消、不重新派发', async () => {
    const {client,calls}=fixture(()=>({id:attempt,status:'running',completed:false}));
    const result=await runCommand(['attempt','wait','--ids',attempt,'--timeout','0s'],client);
    expect(result.outcome).toBe('waiting');
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.method).toBe('GET');
  });

  test('主项目期次、材料候选、本期加载及建题映射当前共享材料 API', async () => {
    const link = '00000000-0000-4000-8000-000000000005';
    const packageId = '00000000-0000-4000-8000-000000000006';
    const redactionId = '00000000-0000-4000-8000-000000000007';
    const {client,calls}=fixture((url,init)=>{
      if(init?.method==='POST')return{id:question,reused:false};
      if(url.pathname==='/api/project-groups')return{items:[{id:project,name:'Work'}]};
      if(url.pathname.endsWith('/phases'))return{group:{id:project,name:'Work'},items:[]};
      if(url.pathname.endsWith('/material-candidates'))return{items:[{id:packageId,usage_status:'in_use'}],page:1};
      if(url.pathname.endsWith('/loaded-materials'))return{items:[{id:link,lock_version:4,selected_redaction_id:redactionId}]};
      return{};
    });
    await runCommand(['project-group','list'],client);
    await runCommand(['project-group','phases','--group',project],client);
    await runCommand(['project','material','candidates','--project',project,'--source-mode','redacted'],client);
    await runCommand(['project','materials','list','--project',project],client);
    await runCommand(['project','materials','load','--project',project,'--package',packageId,'--redaction',redactionId],client);
    await runCommand(['project','materials','question','--project',project,'--link',link,'--version','4','--redaction',redactionId,'--title','样例题','--request-key',attempt,'--role','代理律师','--scenario','证据审查','--direction','先核对文件'],client);
    expect(calls.map(call=>call.url.pathname)).toEqual([
      '/api/project-groups',`/api/project-groups/${project}/phases`,
      `/api/projects/${project}/material-candidates`,`/api/projects/${project}/loaded-materials`,
      `/api/projects/${project}/loaded-materials`,`/api/projects/${project}/loaded-materials/${link}/questions`,
    ]);
    expect(calls[2].url.searchParams.get('source_mode')).toBe('redacted');
    expect(JSON.parse(String(calls[4].init?.body))).toEqual({package_id:packageId,redaction_id:redactionId});
    expect(JSON.parse(String(calls[5].init?.body))).toMatchObject({request_key:attempt,expected_link_version:4,redaction_id:redactionId,title:'样例题',role_perspective:'代理律师',scenario:'证据审查',authoring_direction:'先核对文件'});
  });

  test('材料库版本上传保留文件集合、脱敏声明、幂等键和版本锁', async () => {
    const root=await mkdtemp(join(tmpdir(),'ai-distill-library-cli-'));
    try {
      const source=join(root,'附件.docx'),manifest=join(root,'manifest.json');
      await writeFile(source,'test material');
      await writeFile(manifest,JSON.stringify({files:[{path:source,redaction_mode:'declared_redacted',image_review_required:true}]}));
      const {client,calls}=fixture(()=>({id:second,reused:false}));
      await runCommand(['library','revision','create','--package',question,'--version','3','--request-key',attempt,'--manifest',manifest,'--pdf-provider','glm-ocr','--preserve-images'],client);
      const call=calls[0];
      expect(call.url.pathname).toBe(`/api/material-library/packages/${question}/revisions`);
      expect(call.init?.headers).toMatchObject({'If-Match':'3'});
      expect(call.init?.body).toBeInstanceOf(FormData);
      const form=call.init?.body as FormData;
      expect(form.get('request_key')).toBe(attempt);
      expect(form.get('pdf_provider')).toBe('glm-ocr');
      expect(form.get('redaction_modes')).toBe('["declared_redacted"]');
      expect(form.get('preserve_images')).toBe('true');
      expect(form.get('image_review_files')).toBe('[true]');
      expect((form.get('files') as File).name).toBe('附件.docx');
    } finally { await rm(root,{recursive:true,force:true}); }
  });

  test('材料库导入拒绝把临时恢复产物当成原件', async () => {
    const root=await mkdtemp(join(tmpdir(),'ai-distill-library-recovery-cli-'));
    try {
      const source=join(root,'扫描恢复.txt'),manifest=join(root,'manifest.json');
      await writeFile(source,'扫描全能王 创建');
      await writeFile(manifest,JSON.stringify({version:1,recovery:'pdf-to-text',files:[{path:source,source_pdf:'原件.pdf',characters:8}]}));
      const {client,calls}=fixture(()=>({id:second}));
      await expect(runCommand(['library','import','--name','错误恢复包','--request-key',attempt,'--manifest',manifest],client)).rejects.toThrow('临时恢复清单不能作为材料原件入库');
      expect(calls).toHaveLength(0);
      await writeFile(manifest,JSON.stringify({files:[{path:source,source_pdf:'原件.pdf',characters:8}]}));
      await expect(runCommand(['library','import','--name','去掉恢复标记的错误包','--request-key',attempt,'--manifest',manifest],client)).rejects.toThrow('不支持的来源或恢复字段');
      expect(calls).toHaveLength(0);
    } finally { await rm(root,{recursive:true,force:true}); }
  });

  test('CLI区分需预处理格式与不支持直接入库格式',async()=>{
    const root=await mkdtemp(join(tmpdir(),'ai-distill-library-format-cli-'));
    try{
      const {client,calls}=fixture(()=>({id:second})),manifest=join(root,'manifest.json');
      await writeFile(join(root,'legacy.doc'),'source');await writeFile(manifest,JSON.stringify({files:[{path:'legacy.doc'}]}));
      await expect(runCommand(['library','import','--name','需转换','--request-key',attempt,'--manifest',manifest],client)).rejects.toThrow('library files prepare');
      await writeFile(join(root,'sheet.xlsx'),'source');await writeFile(manifest,JSON.stringify({files:[{path:'sheet.xlsx'}]}));
      await expect(runCommand(['library','import','--name','不支持','--request-key',attempt,'--manifest',manifest],client)).rejects.toThrow('不支持直接入库');expect(calls).toHaveLength(0);
    }finally{await rm(root,{recursive:true,force:true});}
  });

  test('新材料任务保留执行目标和 request key，读取与取消复用任务 ID', async () => {
    const revision='00000000-0000-4000-8000-000000000008';
    const job='00000000-0000-4000-8000-000000000009';
    const {client,calls}=fixture((url,init)=>init?.method==='POST'?{id:job,status:'queued',reused:false}:{id:job,status:'running'});
    await runCommand(['library','job','start','--revision',revision,'--kind','extract','--target','server','--request-key',attempt,'--pdf-provider','glm-ocr'],client);
    await runCommand(['library','job','show','--job',job],client);
    await runCommand(['library','job','cancel','--job',job],client);
    expect(calls.map(call=>call.url.pathname)).toEqual([`/api/material-library/revisions/${revision}/jobs`,`/api/material-library/jobs/${job}`,`/api/material-library/jobs/${job}/cancel`]);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({kind:'extract',request_key:attempt,execution_target:'server',pdf_provider:'glm-ocr'});
  });
  test('材料任务将期次上下文交给服务端选择模式',async()=>{
    const {client,calls}=fixture(()=>({id:second,status:'queued'}));
    await runCommand(['library','job','start','--revision',second,'--kind','extract','--target','local','--request-key',attempt,'--project',project],client);
    expect(JSON.parse(String(calls[0].init?.body)).project_id).toBe(project);
  });

  test('脱敏模板按ID读取，并在Agent化名派发中显式冻结选择', async () => {
    const revision='00000000-0000-4000-8000-000000000014';
    const extraction='00000000-0000-4000-8000-000000000015';
    const template={id:'aliases',name:'Agent化名模板',workflow:'codex_plan',digest:'a'.repeat(64),redaction:{provider:'codex',prompt:'按整包主体表化名'}};
    const {client,calls}=fixture((url,init)=>{
      if(url.pathname==='/api/material-library/redaction-templates')return{items:[template]};
      if(init?.method==='POST')return{id:second,status:'queued',reused:false};
      return{};
    });
    expect((await runCommand(['library','template','list'],client)).data.items).toEqual([template]);
    expect((await runCommand(['library','template','show','--template','aliases'],client)).data).toEqual(template);
    await runCommand(['library','job','start','--revision',revision,'--kind','redact','--target','local','--request-key',attempt,'--extraction-job',extraction,'--template','aliases'],client);
    expect(JSON.parse(String(calls.at(-1)!.init?.body))).toEqual({kind:'redact',request_key:attempt,execution_target:'local',template_id:'aliases',extraction_job_id:extraction});
  });

  test('Codex材料计划通过CLI请求既有HTTP导入接口并保留完整计划', async () => {
    const root=await mkdtemp(join(tmpdir(),'ai-distill-material-plan-'));
    try{
      const revision='00000000-0000-4000-8000-000000000016',planPath=join(root,'plan.json');
      const plan={format:'codex-material-export-v1',revision_id:revision,extraction_job_id:attempt,template_id:'aliases',template_digest:'b'.repeat(64),files:[{file_id:question,text_sha256:'a'.repeat(64)}],edits:[],documents:[{id:'d1',title:'测试材料',segments:[{file_id:question,page:1,start:0,end:1}]}]};
      await writeFile(planPath,JSON.stringify(plan));
      const {client,calls}=fixture(()=>({job_id:second,redaction_id:question,reused:false}));
      await runCommand(['library','documents','import','--plan',planPath,'--request-key',project],client);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url.pathname).toBe(`/api/material-library/revisions/${revision}/prepared-redactions`);
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({request_key:project,plan});
    }finally{await rm(root,{recursive:true,force:true});}
  });

  test('新材料项目创建可明确绑定稳定主项目和期号', async () => {
    const group='00000000-0000-4000-8000-000000000010';
    const {client,calls}=fixture(url=>url.pathname==='/api/projects'?{id:project}:{project:{id:project,skill_exists:true},steps:[]});
    await runCommand(['project','create','--name','Work - 第二期','--parent-name','Work','--project-group',group,'--phase-no','2','--phase-name','第二期','--material-backend','library_v1','--workspace-path','/tmp/work'],client);
    expect(calls[0].url.pathname).toBe('/api/projects');
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({name:'Work - 第二期',parent_name:'Work',project_group_id:group,phase_no:2,phase_name:'第二期',material_backend:'library_v1',workspace_path:'/tmp/work'});
  });

  test('材料库管理、加载、返修状态和旧材料导入都使用现有API及版本锁', async () => {
    const root=await mkdtemp(join(tmpdir(),'ai-distill-library-update-'));
    const metadata=join(root,'metadata.json');await writeFile(metadata,JSON.stringify({name:'新名称',tags:['更新']}));
    const link='00000000-0000-4000-8000-000000000011';
    const use='00000000-0000-4000-8000-000000000012';
    const legacy='00000000-0000-4000-8000-000000000013';
    const {client,calls}=fixture(()=>({id:second,reused:false,lock_version:5}));
    await runCommand(['library','package','create','--name','合同材料','--tags','合同,借款'],client);
    await runCommand(['library','package','update','--package',question,'--version','2','--file',metadata],new ApiClient(undefined,async (_url,init)=>{
      calls.push({url:new URL(String(_url)),init});return Response.json({id:question});
    }));
    await runCommand(['project','materials','update','--project',project,'--link',link,'--version','4','--position','2'],client);
    await runCommand(['project','materials','remove','--project',project,'--link',link,'--version','4'],client);
    await runCommand(['project','materials','restore','--project',project,'--link',link,'--version','4'],client);
    await runCommand(['project','material','use','update','--project',project,'--use',use,'--version','3','--status','in_use','--reason','返修'],client);
    await runCommand(['project','legacy-materials','import','--project',project,'--workflow',question,'--request-key',attempt],client);
    await runCommand(['project','legacy-materials','import','--project',project,'--workflow',question,'--request-key',second,'--apply','--digest','a'.repeat(64)],client);
    await runCommand(['project','legacy-materials','activate','--project',project,'--import',legacy],client);
    expect(calls.map(call=>call.url.pathname)).toEqual([
      '/api/material-library/packages',`/api/material-library/packages/${question}`,
      `/api/projects/${project}/loaded-materials/${link}`,`/api/projects/${project}/loaded-materials/${link}`,
      `/api/projects/${project}/loaded-materials/${link}/restore`,`/api/projects/${project}/material-uses/${use}`,
      `/api/projects/${project}/legacy-material-imports`,`/api/projects/${project}/legacy-material-imports`,`/api/projects/${project}/legacy-material-imports/${legacy}/activate`,
    ]);
    expect(calls[2].init?.headers).toMatchObject({'If-Match':'4'});
    expect(calls[3].init?.headers).toMatchObject({'If-Match':'4'});
    expect(calls[5].init?.headers).toMatchObject({'If-Match':'3'});
    expect(JSON.parse(String(calls[6].init?.body))).toMatchObject({source_workflow_id:question,request_key:attempt,dry_run:true});
    expect(JSON.parse(String(calls[7].init?.body))).toMatchObject({source_workflow_id:question,request_key:second,dry_run:false,expected_source_digest:'a'.repeat(64)});
    await rm(root,{recursive:true,force:true});
  });

  test('原件下载只写入新文件，来源需要明确指定文件ID',async()=>{
    const root=await mkdtemp(join(tmpdir(),'ai-distill-library-download-'));
    try{
      const out=join(root,'original.docx');
      const client=new ApiClient(undefined,async url=>new URL(url).pathname.endsWith('/content')?new Response('original bytes'):Response.json({}));
      const result=await runCommand(['library','file','download','--file',question,'--out',out],client);
      expect(await readFile(out,'utf8')).toBe('original bytes');expect(result.data.source).toBe('library_original');
      await expect(runCommand(['library','file','download','--file',question,'--out',out],client)).rejects.toThrow('无法写入');
    }finally{await rm(root,{recursive:true,force:true});}
  });
});

// 畸形模板不能在本地导出与正式导入间悄悄降级为旧计划。
test('CLI导入和导出共用模板身份校验，失败时不请求API',async()=>{
 const root=await mkdtemp(join(tmpdir(),'material-plan-invalid-'));const path=join(root,'计划.json');const {client,calls}=fixture(()=>({}));
 try{
  await writeFile(path,JSON.stringify({format:'codex-material-export-v1',revision_id:project,extraction_job_id:attempt,files:[{file_id:question,text_sha256:'a'.repeat(64)}],edits:[],documents:[{id:'d',title:'测试',segments:[]}],template_id:'',template_digest:'b'.repeat(64)}));
  await expect(runCommand(['library','documents','import','--plan',path,'--request-key',second],client)).rejects.toThrow('模板身份和摘要');
  await expect(runCommand(['library','documents','export','--plan',path,'--out',join(root,'新目录')],client)).rejects.toThrow('模板身份和摘要');
  expect(calls).toHaveLength(0);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('仅按稳定主项目ID创建期次时读取真实主项目名称，不把期次显示名当主项目',async()=>{
 const {client,calls}=fixture((url)=>url.pathname.endsWith('/phases')?{group:{id:second,name:'项目甲'},items:[]}:{id:project});
 await runCommand(['project','create','--name','第二期独立显示名','--project-group',second,'--phase-name','第二期','--phase-no','2','--material-backend','library_v1','--workspace-path','/tmp/test'],client);
 expect(calls[0]!.url.pathname).toBe(`/api/project-groups/${second}/phases`);
 expect(JSON.parse(String(calls[1]!.init?.body))).toMatchObject({project_group_id:second,parent_name:'项目甲',phase_name:'第二期',phase_no:2});
 const broken=fixture(()=>({items:[]}));
 await expect(runCommand(['project','create','--name','测试','--project-group',second,'--material-backend','library_v1','--workspace-path','/tmp/test'],broken.client)).rejects.toThrow('缺少名称');
 expect(broken.calls).toHaveLength(1);
});

test('材料库期次更新不要求旧材料目录，也不重绑未修改的推断Skill路径',async()=>{
 const {client,calls}=fixture((url,init)=>init?.method==='GET'?{project:{id:project,name:'测试第一期',description:'旧说明',material_backend:'library_v1',material_root:null,local_skill_path:'/missing/inferred/skill'}}:{id:project});
 await runCommand(['project','update','--project',project,'--description','新说明'],client);
 const body=JSON.parse(String(calls[1]!.init?.body));expect(body).toMatchObject({name:'测试第一期',description:'新说明'});
 expect(body).not.toHaveProperty('material_root');expect(body).not.toHaveProperty('local_skill_path');
 const legacy=fixture((url,init)=>init?.method==='GET'?{project:{id:project,name:'旧项目',description:'',material_root:'/tmp/legacy',local_skill_path:'/tmp/skill'}}:{id:project});
 await runCommand(['project','update','--project',project,'--description','更新'],legacy.client);
 expect(JSON.parse(String(legacy.calls[1]!.init?.body)).material_root).toBe('/tmp/legacy');
});

test('批量等待公平覆盖整组，不被最前四个长任务阻塞，终态不再查询',async()=>{
 const ids=Array.from({length:8},(_,i)=>`00000000-0000-4000-8000-${String(i+100).padStart(12,'0')}`);
 const reads=new Map<string,number>();const seen:string[]=[];
 const client=new ApiClient(undefined,async input=>{
  const url=new URL(input),id=url.pathname.split('/').at(-1)!;seen.push(id);reads.set(id,(reads.get(id)??0)+1);
  const index=ids.indexOf(id),status=index<4&&reads.get(id)===1?'running':'succeeded';
  return Response.json({id,status,completed:status==='succeeded'});
 });
 const result=await runCommand(['attempt','wait','--ids',ids.join(','),'--timeout','2s'],client);
 expect(result.outcome).toBe('complete');expect(new Set(seen.slice(0,8)).size).toBe(8);
 for(const id of ids.slice(4))expect(reads.get(id)).toBe(1);
});

test('CLI本机队列查询与取消命令直接调用对应HTTP接口，不隐式执行任务',async()=>{
 const {client,calls}=fixture(()=>({mode:'local',items:[]}));
 await runCommand(['queue','show'],client);await runCommand(['queue','cancel','--job',attempt],client);
 expect(calls.map(call=>[call.url.pathname,call.init?.method])).toEqual([['/api/system/execution-queue','GET'],[`/api/system/execution-queue/${attempt}/cancel`,'POST']]);
});

test('材料导出使用安全独立文件名，保留长标题、冒号和完整正文',async()=>{
 const {createHash}=await import('node:crypto');const {readdir}=await import('node:fs/promises');
 const {exportPreparedMaterials}=await import('./material-export');
 const root=await mkdtemp(join(tmpdir(),'cli-safe-documents-')),text='第一段\n第二段',hash=createHash('sha256').update(text).digest('hex');
 const title='../材料:长标题/'+ '😀'.repeat(100);
 const plan={format:'codex-material-export-v1',revision_id:project,extraction_job_id:attempt,files:[{file_id:question,text_sha256:hash}],edits:[],documents:[{id:'d1',title,segments:[{file_id:question,page:1,start:0,end:4}]},{id:'d2',title,segments:[{file_id:question,page:1,start:4,end:text.length}]}]};
 const {client,calls}=fixture(url=>url.searchParams.has('file_id')?{items:[{file_id:question,page_count:1,pages:[{page:1,text}]}]}:{items:[{file_id:question}]});
 try{
  const path=join(root,'plan.json'),out=join(root,'out');await writeFile(path,JSON.stringify(plan));
  expect((await exportPreparedMaterials(client,path,out)).document_count).toBe(2);
  const files=await readdir(join(out,'材料'));expect(files).toHaveLength(2);
  for(const file of files){expect(Buffer.byteLength(file)).toBeLessThan(255);expect(file).not.toContain('/');}
  const data=JSON.parse(await readFile(join(out,'出题材料.json'),'utf8'));expect(data.documents[0].title).toBe(title);expect(data.documents.map((d:any)=>d.text).join('')).toBe(text);
  expect(calls.every(c=>!c.init?.method||c.init.method==='GET')).toBe(true);
 }finally{await rm(root,{recursive:true,force:true});}
});

// 本轮新增入口仅验证HTTP契约及结果表达，不连接数据库、不执行模型或外部脚本。
describe('工作流配置与显式恢复入口',()=>{
 test('设计更新只发送指定字段，空文本可清空且不隐式派发',async()=>{
  const {client,calls}=fixture(()=>({updated:true}));
  await runCommand(['workflow','design','update','--workflow',question,'--direction','新方向','--role',''],client);
  expect(calls).toHaveLength(1);expect(calls[0].url.pathname).toBe(`/api/workflows/${question}/authoring-direction`);
  expect(calls[0].init?.method).toBe('PATCH');expect(JSON.parse(String(calls[0].init?.body))).toEqual({authoring_direction:'新方向',role_perspective:null});
  await expect(runCommand(['workflow','design','update','--workflow',question],client)).rejects.toThrow();
  await expect(runCommand(['workflow','design','update','--workflow','错误ID','--scenario','场景'],client)).rejects.toThrow();
  expect(calls).toHaveLength(1);
 });
 test('精确恢复、撤回和复核分别调用现有接口，失败复核不报完成',async()=>{
  const {client,calls}=fixture(url=>url.pathname.endsWith('/revalidate')?{id:second,valid:false,usable_for_question:false}:{id:attempt});
  await runCommand(['workflow','authoring','restore','--workflow',question,'--attempt',attempt],client);
  await runCommand(['workflow','archive','withdraw','--workflow',question],client);
  const result=await runCommand(['library','redaction','revalidate','--redaction',second],client);
  expect(calls.map(c=>[c.url.pathname,c.init?.method])).toEqual([
   [`/api/workflows/${question}/authoring-results/${attempt}/restore`,'POST'],
   [`/api/workflows/${question}/withdraw-archive`,'POST'],[`/api/material-library/redactions/${second}/revalidate`,'POST'],
  ]);expect(result.outcome).toBe('partial');
  const ok=fixture(()=>({valid:true,usable_for_question:true}));
  expect((await runCommand(['library','redaction','revalidate','--redaction',second],ok.client)).outcome).toBe('complete');
 });
 test('钩子查询和显式恢复保留副作用确认，不自行判断幂等性',async()=>{
  const {client,calls}=fixture(url=>url.pathname.endsWith('/hooks')?{available:true,runs:[]}:{id:attempt,status:'succeeded'});
  await runCommand(['workflow','hooks','show','--workflow',question],client);
  await runCommand(['hook','retry','--hook',second],client);
  await runCommand(['hook','retry','--hook',second,'--acknowledge-side-effects'],client);
  await runCommand(['attempt','resume-hooks','--attempt',attempt,'--acknowledge-side-effects'],client);
  expect(calls.map(c=>[c.url.pathname,c.init?.method])).toEqual([
   [`/api/workflows/${question}/hooks`,'GET'],[`/api/hooks/${second}/retry`,'POST'],
   [`/api/hooks/${second}/retry`,'POST'],[`/api/attempts/${attempt}/resume-hooks`,'POST'],
  ]);
  expect(calls.slice(1).map(c=>JSON.parse(String(c.init?.body)))).toEqual([{acknowledge_side_effects:false},{acknowledge_side_effects:true},{acknowledge_side_effects:true}]);
  const rejected=new ApiClient(undefined,async()=>Response.json({error:'副作用需核实'},{status:409}));
  await expect(runCommand(['hook','retry','--hook',second],rejected)).rejects.toMatchObject({detail:{http_status:409}});
  for(const status of ['failed','needs_review']){
   const bad=fixture(()=>({id:second,status}));
   expect((await runCommand(['hook','retry','--hook',second],bad.client)).outcome).toBe('partial');expect(bad.calls).toHaveLength(1);
  }
 });
 test('恢复命令无效参数时不产生HTTP请求',async()=>{
  const {client,calls}=fixture(()=>({}));
  for(const args of [
   ['workflow','authoring','restore','--workflow',question,'--attempt','bad'],
   ['workflow','archive','withdraw','--workflow','bad'],['workflow','hooks','show','--workflow','bad'],
   ['hook','retry','--hook','bad'],['attempt','resume-hooks','--attempt','bad'],
   ['library','redaction','revalidate','--redaction','bad'],
  ])await expect(runCommand(args,client)).rejects.toThrow();
  expect(calls).toHaveLength(0);
 });
 test('期次设置只回读锚点配置，区分继承与本期显式关闭',async()=>{
  const inherited=fixture(url=>url.pathname.endsWith('agent-settings')?{}:{
   project:{parent_name:'ALE专家出题'},steps:[{ordinal:4,config:{}}],
  });
  const defaults=await runCommand(['project','settings','show','--project',project],inherited.client);
  expect(defaults.data).toMatchObject({solution_anchors:{project_default:true,override:null,local_author:true}});
  expect(inherited.calls.every(call=>call.init?.method===undefined||call.init.method==='GET')).toBe(true);
  const {client}=fixture(url=>url.pathname.endsWith('agent-settings')?{}:{
   project:{parent_name:'ALE专家出题'},steps:[{ordinal:4,config:{solution_anchors:false}}],
  });
  const result=await runCommand(['project','settings','show','--project',project],client);
  expect(result.data).toMatchObject({solution_anchors:{project_default:true,override:false,local_author:false}});
 });
 test('仅允许通过设置文件修改出题步骤配置，非出题步骤被拒绝且不在CLI计算或派发',async()=>{
  const root=await mkdtemp(join(tmpdir(),'cli-decision-config-'));
  const {client,calls}=fixture(()=>({saved:true}));
  const author={model:'gpt-6.3-astra',reasoning_effort:'medium',prompt:'出题规则',solution_anchors:false};
  try{
   const path=join(root,'settings.json');await writeFile(path,JSON.stringify({steps:{author_question:author}}));
   expect((await runCommand(['project','settings','apply','--project',project,'--file',path],client)).outcome).toBe('complete');
   expect(calls.map(c=>c.url.pathname)).toEqual([`/api/projects/${project}/steps/4/config`]);
   expect(JSON.parse(String(calls[0]!.init?.body))).toEqual(author);
   await writeFile(path,JSON.stringify({steps:{publish_export:{prompt:'禁止'}}}));
   await expect(runCommand(['project','settings','apply','--project',project,'--file',path],client)).rejects.toThrow('不支持通过设置文件修改步骤');
  }finally{await rm(root,{recursive:true,force:true});}
 });
 test('等待仅确认attempt终态，不声称飞书尾段成功',async()=>{
  const {client,calls}=fixture(()=>({id:attempt,workflow_id:question,ordinal:8,status:'succeeded',completed:true}));
  const result=await runCommand(['attempt','wait','--ids',attempt],client);
  expect(result.outcome).toBe('complete');expect(result.completion_scope).toBe('attempt');
  expect(result.note).toContain('飞书');expect(calls).toHaveLength(1);
 });
 for(const status of ['pending','dispatching','unknown','failed','succeeded'])test(`交付查询区分本地归档与飞书${status}回执，不隐式同步`,async()=>{
  const receipt={status,verification:{status:status==='succeeded'?'passed':'incomplete'}};
  const {client,calls}=fixture(()=>({workflow:{id:question},steps:[{ordinal:8,status:'succeeded',result:{archived_at:'2026-10-27',feishu_sync:receipt,feishu_deliveries:{'base/table':receipt}}}]}));
  const result=await runCommand(['workflow','delivery','show','--workflow',question],client);
  expect(result.data.archive.status).toBe('succeeded');expect(result.data.feishu_sync).toEqual(receipt);
  expect(result.data.feishu_deliveries['base/table']).toEqual(receipt);expect(result.note).toContain('回执');
  expect(calls).toHaveLength(1);expect(calls[0].init?.method).toBe('GET');
 });
 test('交付缺回执保持未知，缺步骤或身份不符不伪造成功',async()=>{
  const missing=fixture(()=>({workflow:{id:question},steps:[]}));
  const result=await runCommand(['workflow','delivery','show','--workflow',question],missing.client);
  expect(result.data.archive.status).toBeNull();expect(result.data.feishu_sync).toBeNull();
  const wrong=fixture(()=>({workflow:{id:second},steps:[]}));
  await expect(runCommand(['workflow','delivery','show','--workflow',question],wrong.client)).rejects.toThrow('身份');
 });
 test('新增命令出现在帮助中',()=>{
  for(const command of ['workflow design update','workflow authoring restore','workflow archive withdraw','workflow hooks show','hook retry','attempt resume-hooks','library redaction revalidate','workflow delivery show'])expect(HELP).toContain(command);
 });
});

// 模拟丢失回执，恢复命令不得自动补确认或重复发送。
test('同步钩子补执行响应未知时只提交一次，保留可查询的原hook ID',async()=>{
 let calls=0;const client=new ApiClient(undefined,async()=>{calls++;throw new Error('模拟连接断开');});
 await expect(runCommand(['hook','retry','--hook',second],client)).rejects.toMatchObject({detail:{outcome_unknown:true}});
 expect(calls).toBe(1);
});

test('交付查询规范化UUID大小写，仍核对返回身份且只取轻量视图',async()=>{
 const workflow='abcdefab-0000-4000-8000-000000000001';
 const {client,calls}=fixture(()=>({workflow:{id:workflow},steps:[]}));
 expect((await runCommand(['workflow','delivery','show','--workflow',workflow.toUpperCase()],client)).data.workflow_id).toBe(workflow);
 expect(calls[0].url.searchParams.get('view')).toBe('status');
});

describe('材料整理与使用范围',()=>{
 test('整理启动、查询和任务等待只调用现有HTTP，不自动推进出题',async()=>{
  const f=fixture((url)=>url.pathname.endsWith('/prepare')?{id:attempt}:url.pathname.includes('/jobs/')?{id:attempt,status:'succeeded',result_summary:{preparation_id:attempt}}:{items:[]});
  await runCommand(['library','prepare','start','--revision',question,'--redaction',second,'--request-key',attempt,'--project',project],f.client);
  expect(JSON.parse(String(f.calls[0]!.init?.body))).toEqual({request_key:attempt,redaction_id:second,project_id:project});expect(f.calls[0]!.url.pathname).toBe(`/api/material-library/revisions/${question}/prepare`);
  const r=await runCommand(['library','job','wait','--job',attempt],f.client);expect(r.outcome).toBe('complete');expect(f.calls).toHaveLength(2);
 });
 test('建题不接收人工候选或文书过滤参数，整理结果由服务端按来源自动冻结',async()=>{
  const f=fixture(()=>({id:question}));const base=['project','materials','question','--project',project,'--link',second,'--redaction',attempt,'--version','1','--title','测试','--request-key',question];
  await runCommand(base,f.client);expect(JSON.parse(String(f.calls[0]!.init?.body))).not.toHaveProperty('preparation_id');
  await expect(runCommand([...base,'--candidate','C1'],f.client)).rejects.toThrow('未知参数');expect(f.calls).toHaveLength(1);
 });
 test('模型强度和来源参数错误在CLI提示，不写入任务',async()=>{
  const f=fixture(()=>({}));await expect(runCommand(['library','prepare','start','--revision',question,'--request-key',attempt],f.client)).rejects.toThrow('只能');expect(f.calls).toHaveLength(0);
 });
});

test('整理show的content开关不要求值，完整内容只按需GET',async()=>{
 const f=fixture(()=>({documents:[{id:'doc-a',text:'完整正文'}]}));
 const r=await runCommand(['library','prepare','show','--preparation',attempt,'--content'],f.client);
 expect(f.calls).toHaveLength(1);expect(f.calls[0]!.url.searchParams.get('include_content')).toBe('true');expect((r.data as any).documents[0].text).toBe('完整正文');
});


test('材料整理CLI冻结单次预算，显式续作只发送一次原job请求',async()=>{
 const {client,calls}=fixture(()=>({id:second,reused:false}));
 await runCommand(['library','prepare','start','--revision',question,'--redaction',attempt,'--request-key',project,'--execution-timeout','30m'],client);
 expect(JSON.parse(String(calls[0]!.init?.body)).execution_timeout_ms).toBe(1800000);
 await runCommand(['library','prepare','resume','--job',attempt,'--request-key',project,'--execution-timeout','1h'],client);
 expect(calls[1]!.url.pathname).toBe(`/api/material-library/jobs/${attempt}/prepare-resume`);
 expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({request_key:project,execution_timeout_ms:3600000});expect(calls).toHaveLength(2);
});

test('材料整理CLI诊断只返回安全计数和停止原因，不输出摘要正文',async()=>{
 const {client,calls}=fixture(url=>url.pathname.includes('/jobs/')?{id:attempt,kind:'prepare',status:'succeeded',result_summary:{preparation_id:attempt}}:{result:{package_summary:'私有正文',document_count:1,unassigned_group_count:0,unassigned_block_count:0,documents:[{summary:'私有摘要',visibility:'visible',notes:'私有备注'},{summary:'已有成果',visibility:'hidden'}],combinations:[{direction:'私有方向'}],warnings:['私有警告']}});
 const out=await runCommand(['library','prepare','diagnose','--job',attempt],client);
 expect(out.data).toMatchObject({document_count:1,entry_count:2,visible_count:1,hidden_count:1,summary_count:2,combination_count:1,warning_count:1});
 expect(JSON.stringify(out)).not.toContain('私有');expect(calls.every(call=>!call.init?.method||call.init.method==='GET')).toBe(true);
});

describe('材料库 CLI 与 HTTP 契约映射',()=>{
 test('只读命令逐项命中唯一对应接口且不产生写请求',async()=>{
  const cases:[string[],string][]=[
   [['library','package','list','--page','2','--page-size','10','--ready-only'], '/api/material-library/packages'],
   [['library','package','show','--package',question],`/api/material-library/packages/${question}`],
   [['library','package','usage','--package',question],`/api/material-library/packages/${question}/usage`],
   [['library','package','revisions','--package',question],`/api/material-library/packages/${question}/revisions`],
   [['library','imports','list'],'/api/material-library/imports'],
   [['library','job','show','--job',attempt],`/api/material-library/jobs/${attempt}`],
   [['library','documents','show','--revision',question,'--extraction-job',attempt],`/api/material-library/revisions/${question}/documents`],
   [['library','redaction','show','--redaction',second],`/api/material-library/redactions/${second}/preview`],
   [['library','processing','show'],'/api/material-library/processing-settings'],
   [['library','prepare','list','--package',question],`/api/material-library/packages/${question}/preparations`],
   [['library','prepare','show','--preparation',attempt],`/api/material-library/preparations/${attempt}`],
  ];
  for(const [command,path] of cases){
   const f=fixture(()=>({items:[]}));
   await runCommand(command,f.client);
   expect(f.calls).toHaveLength(1);expect(f.calls[0]!.url.pathname).toBe(path);
   expect(f.calls[0]!.init?.method??'GET').toBe('GET');
  }
 });

 test('模板查询、复核和取消分别保持查询与显式写入语义',async()=>{
  const f=fixture((url)=>url.pathname.endsWith('/redaction-templates')?{items:[{id:'standard',name:'标准'}]}:{ok:true});
  const shown=await runCommand(['library','template','show','--template','standard'],f.client);
  expect((shown.data as any).id).toBe('standard');
  await runCommand(['library','redaction','revalidate','--redaction',second],f.client);
  await runCommand(['library','job','cancel','--job',attempt],f.client);
  expect(f.calls.map(call=>[call.url.pathname,call.init?.method??'GET'])).toEqual([
   ['/api/material-library/redaction-templates','GET'],
   [`/api/material-library/redactions/${second}/revalidate`,'POST'],
   [`/api/material-library/jobs/${attempt}/cancel`,'POST'],
  ]);
 });

 test('版本化修改只发送文件内容与If-Match，不把本机路径传给服务端',async()=>{
  const root=await mkdtemp(join(tmpdir(),'cli-library-contract-'));
  const update=join(root,'update.json'),settings=join(root,'settings.json');
  await writeFile(update,JSON.stringify({name:'新名称'}));await writeFile(settings,JSON.stringify({material_processing_mode:'aliases'}));
  try{
   const f=fixture(()=>({ok:true}));
   await runCommand(['library','package','update','--package',question,'--version','3','--file',update],f.client);
   await runCommand(['library','package','archive','--package',question,'--version','4'],f.client);
   await runCommand(['library','package','restore','--package',question,'--version','5'],f.client);
   await runCommand(['library','processing','update','--version','6','--file',settings],f.client);
   expect(f.calls.map(call=>[call.url.pathname,call.init?.method])).toEqual([
    [`/api/material-library/packages/${question}`,'PATCH'],
    [`/api/material-library/packages/${question}`,'DELETE'],
    [`/api/material-library/packages/${question}/restore`,'POST'],
    ['/api/material-library/processing-settings','PUT'],
   ]);
   expect(f.calls.map(call=>new Headers(call.init?.headers).get('If-Match'))).toEqual(['3','4','5','6']);
   expect(String(f.calls[0]!.init?.body)).toBe(JSON.stringify({name:'新名称'}));
   expect(String(f.calls[0]!.init?.body)).not.toContain(root);
  }finally{await rm(root,{recursive:true,force:true});}
 });

 test('任务启动只发送稳定记录ID、幂等键和明确执行目标',async()=>{
  const f=fixture(()=>({id:attempt}));
  await runCommand(['library','job','start','--revision',question,'--kind','extract','--target','local','--request-key',attempt],f.client);
  expect(f.calls[0]!.url.pathname).toBe(`/api/material-library/revisions/${question}/jobs`);
  expect(JSON.parse(String(f.calls[0]!.init?.body))).toEqual({kind:'extract',request_key:attempt,execution_target:'local'});
 });
});

// Siriser与其他下载入口共用文件安全逻辑，交付语义保持独立。
test('Siriser下载保留原接口和回执，不覆盖已有文件',async()=>{
 const root=await mkdtemp(join(tmpdir(),'cli-siriser-download-'));const paths:string[]=[];
 const client=new ApiClient(undefined,async url=>{paths.push(new URL(url).pathname);return new Response('archive bytes');});
 const out=join(root,'siriser.zip');
 try{
  const result=await runCommand(['siriser','download','--workflow',question,'--out',out],client);
  expect(result).toEqual({outcome:'complete',data:{path:out,bytes:13,package:'siriser_five_piece',submission_performed:false}});
  await expect(runCommand(['siriser','download','--workflow',question,'--out',out],client)).rejects.toThrow('无法写入');
  expect(await readFile(out,'utf8')).toBe('archive bytes');
  expect(paths).toEqual([`/api/workflows/${question}/siriser-zip`,`/api/workflows/${question}/siriser-zip`]);
 }finally{await rm(root,{recursive:true,force:true});}
});

describe('网页Agent派发参数', () => {
  const revision = '00000000-0000-4000-8000-000000000010', request = '00000000-0000-4000-8000-000000000011', extraction = '00000000-0000-4000-8000-000000000012';
  test('author_question 带 --web 时把冻结设置放进批量派发请求体，其余步骤拒绝',async()=>{
    const {client,calls}=fixture(()=>({results:[{workflow_id:question,status:'queued',attempt_id:attempt}]}));
    await runCommand(['step','dispatch','author_question','--project',project,'--ids',question,'--web','gemini','--web-thinking','on','--web-model-label','Code'],client);
    const post=calls.find(call=>call.url.pathname.endsWith('/steps/4/run-batch'));
    expect(JSON.parse(String(post?.init?.body))).toEqual({workflow_ids:[question],web_settings:{provider:'gemini',thinking:true,model_label:'Code'}});
    await expect(runCommand(['step','dispatch','publish_export','--project',project,'--ids',question,'--web','gemini'],client)).rejects.toThrow('author_question');
    await expect(runCommand(['step','dispatch','load_rules','--project',project,'--ids',question,'--web','gemini'],client)).rejects.toThrow('隐藏步骤');
    await expect(runCommand(['step','dispatch','author_question','--project',project,'--ids',question,'--web','chatgpt'],client)).rejects.toThrow();
    await expect(runCommand(['step','dispatch','author_question','--project',project,'--ids',question,'--web-thinking','on'],client)).rejects.toThrow('--web');
  });
  test('不带 --web 的出题派发请求体保持原样',async()=>{
    const {client,calls}=fixture(()=>({results:[{workflow_id:question,status:'queued',attempt_id:attempt}]}));
    await runCommand(['step','dispatch','author_question','--project',project,'--ids',question],client);
    expect(JSON.parse(String(calls.find(call=>call.url.pathname.endsWith('/steps/4/run-batch'))?.init?.body))).toEqual({workflow_ids:[question]});
  });
  test('整理任务把 web_settings 交给API，library job start（含redact）拒绝 --web',async()=>{
    const {client,calls}=fixture(()=>({id:request}));
    await runCommand(['library','prepare','start','--revision',revision,'--extraction-job',extraction,'--request-key',request,'--web','deepseek','--web-thinking','off'],client);
    expect(JSON.parse(String(calls.at(-1)?.init?.body)).web_settings).toEqual({provider:'deepseek',thinking:false});
    await expect(runCommand(['library','prepare','start','--revision',revision,'--extraction-job',extraction,'--request-key',request,'--web','deepseek','--agent-model','m','--reasoning-effort','low'],client)).rejects.toThrow();
    await expect(runCommand(['library','job','start','--revision',revision,'--kind','redact','--target','local','--request-key',request,'--extraction-job',extraction,'--web','deepseek'],client)).rejects.toThrow('不支持网页Agent');
    await expect(runCommand(['library','job','start','--revision',revision,'--kind','extract','--target','local','--request-key',request,'--web','deepseek'],client)).rejects.toThrow('不支持网页Agent');
  });
  test('web status 只投影web通道的本机队列项和容量',async()=>{
    const {client}=fixture(()=>({capacity:{web:{limit:6}},items:[{id:'a',lane:'web'},{id:'b',lane:'agent'}]}));
    const result=await runCommand(['web','status'],client);
    expect(result.data.items).toEqual([{id:'a',lane:'web'}]);expect(result.data.capacity).toEqual({limit:6});
  });
  test('分页与轻量过滤参数按契约转发，batch create 不拉取未分页项目详情且校验工作流类型',async()=>{
    const root=await mkdtemp(join(tmpdir(),'cli-paged-batch-'));
    try{
      const {client,calls}=fixture(url=>{
        if(url.pathname===`/api/projects/${project}/workflow-ids`)return{items:[{id:question,workflow_kind:'question'},{id:second,workflow_kind:'material_package'}],page:1,page_size:500,has_more:false};
        return{items:[],available:true};
      });
      await runCommand(['project','show','--project',project,'--workflow-page','2','--workflow-page-size','50'],client);
      expect(calls.at(-1)!.url.search).toBe('?workflow_page=2&workflow_page_size=50');
      await runCommand(['result','list','--page','2','--page-size','20','--q','合同','--publication','archived'],client);
      expect(calls.at(-1)!.url.search).toBe('?page=2&page_size=20&q=%E5%90%88%E5%90%8C&publication=archived');
      await runCommand(['library','imports','list','--page','2','--page-size','20'],client);
      expect(calls.at(-1)!.url.search).toBe('?page=2&page_size=20');
      await runCommand(['library','package','revisions','--package',project,'--page','2','--page-size','10'],client);
      expect(calls.at(-1)!.url.search).toBe('?page=2&page_size=10');
      await runCommand(['library','prepare','list','--package',project,'--summary-only','--page','1','--page-size','5'],client);
      expect(calls.at(-1)!.url.search).toBe('?page=1&page_size=5&summary_only=true');
      await runCommand(['queue','show','--history'],client);
      expect(calls.at(-1)!.url.search).toBe('?include_history=true');
      const out=join(root,'batch.json'),beforeBatch=calls.length;
      await runCommand(['batch','create','--project',project,'--ids',question,'--size','1','--to','author_question','--out',out],client);
      expect(calls.slice(beforeBatch).some(c=>c.url.pathname===`/api/projects/${project}`)).toBe(false);
      expect(calls.slice(beforeBatch).every(c=>c.url.pathname===`/api/projects/${project}/workflow-ids`)).toBe(true);
      await expect(runCommand(['batch','create','--project',project,'--ids',second,'--size','1','--to','author_question','--out',join(root,'bad.json')],client)).rejects.toThrow('材料包不能直接加入题目步骤批次');
    }finally{await rm(root,{recursive:true,force:true});}
  });
  test('前缀help、出题单次模型覆盖、轻量视图与运维恢复命令完整对齐HTTP契约',async()=>{
    const root=await mkdtemp(join(tmpdir(),'cli-agent-ergonomics-'));
    try{
      const scoped=await runCommand(['queue','--help']);
      expect(scoped.help).toContain('queue abandon-import');
      expect(scoped.help).toContain('queue reconcile-failed');
      const stepHelp=await runCommand(['step','dispatch','--help']);
      const pipelineHelp=await runCommand(['dispatch','pipeline','--help']);
      expect(stepHelp.help).toContain('豆包高经济价值（含返修）及 ALE专家出题（含 B 组）隐藏整理建议');
      expect(pipelineHelp.help).toContain('豆包高经济价值（含返修）及 ALE专家出题（含 B 组）隐藏整理建议');
      for(const result of [stepHelp,pipelineHelp]){
        expect(result.help).toContain('按业务填写 answer_requirements');
        expect(result.help).toContain('--reasoning-effort high 仅覆盖本次出题');
      }
      expect(stepHelp.help).toContain('以所选 Skill 目录为工作目录');
      expect(pipelineHelp.help).toContain('以所选 Skill 目录为工作目录');
      expect(scoped.help).not.toContain('siriser download');
      await expect(runCommand(['nonexistent-group','--help'])).rejects.toThrow('未知命令前缀');

      const jsonFile=join(root,'payload.json'),ruleFile=join(root,'rule.md');
      await writeFile(jsonFile,JSON.stringify({jobs:[{id:attempt,kind:'step'}]}));
      await writeFile(ruleFile,'项目规则内容');
      const settingsFile=join(root,'settings.json');
      await writeFile(settingsFile,JSON.stringify({codex:{model:'gpt-6.3-astra',reasoning_effort:'medium'}}));

      const {client,calls}=fixture(url=>{
        if(url.pathname===`/api/workflows/${question}`)return{workflow:{id:question,project_id:project},steps:[{ordinal:4,status:'succeeded'},{ordinal:8,status:'succeeded'}]};
        if(url.pathname===`/api/projects/${project}/feishu-delivery`)return{capabilities:{target_override:true,draft_sync:true,attachment_format:true,combined_material:true}};
        if(url.pathname.endsWith('/feishu-draft-sync'))return{status:'succeeded',verification:{status:'passed'}};
        if(url.pathname.endsWith('/run-batch'))return{results:[{workflow_id:question,status:'queued',attempt_id:attempt}]};
        return{ok:true,project:{id:project,skill_exists:true},model:'gpt-6.3-astra',reasoning_effort:'medium'};
      });

      await runCommand(['step','dispatch','author_question','--project',project,'--ids',question,'--provider','agy','--model','gemini-4-carbon','--reasoning-effort','high'],client);
      expect(JSON.parse(String(calls.at(-1)!.init?.body))).toEqual({workflow_ids:[question],authoring_settings:{provider:'agy',model:'gemini-4-carbon',reasoning_effort:'high'}});

      await runCommand(['question','show','--workflow',question,'--status'],client);
      expect(calls.at(-1)!.url.search).toBe('?view=status');
      await runCommand(['library','redaction','show','--redaction',attempt,'--metadata-only'],client);
      expect(calls.at(-1)!.url.search).toBe('?metadata_only=true');

      await runCommand(['feishu','draft-sync','--workflow',question,'--replace-record-id','recAbc123'],client);
      expect(JSON.parse(String(calls.at(-1)!.init?.body))).toMatchObject({replace_record_id:'recAbc123'});
      await expect(runCommand(['feishu','draft-sync','--workflow',question,'--replace-record-id','recAbc123','--revision-attempt',attempt],client)).rejects.toThrow('--replace-record-id');

      await runCommand(['project','settings','apply','--project',project,'--file',settingsFile],client);
      expect(calls.at(-1)!.url.pathname).toBe(`/api/projects/${project}/agent-settings`);
      const shownSettings=await runCommand(['project','settings','show','--project',project],client);
      expect(shownSettings.data).toHaveProperty('codex');

      await runCommand(['queue','adopt','--file',jsonFile],client);
      expect(calls.at(-1)!.url.pathname).toBe('/api/system/execution-queue/adopt');
      await expect(runCommand(['queue','abandon-import','--job',attempt],client)).rejects.toThrow('--acknowledge-unknown-result');
      await runCommand(['queue','abandon-import','--job',attempt,'--acknowledge-unknown-result'],client);
      expect(calls.at(-1)!.url.pathname).toBe(`/api/system/execution-queue/${attempt}/abandon-library-import`);
      await runCommand(['queue','abandon-job','--job',attempt,'--acknowledge-unknown-result'],client);
      expect(calls.at(-1)!.url.pathname).toBe(`/api/system/execution-queue/${attempt}/abandon-library-job`);
      await runCommand(['queue','reconcile-failed','--job',attempt,'--event',question,'--instance',second],client);
      expect(JSON.parse(String(calls.at(-1)!.init?.body))).toEqual({failure_event_id:question,failure_instance_id:second});

      await runCommand(['system','concurrency','show'],client);
      expect(calls.at(-1)!.url.pathname).toBe('/api/system/concurrency-settings');
      await runCommand(['agent','config','show'],client);
      expect(calls.at(-1)!.url.pathname).toBe('/api/agent/config');
      await runCommand(['agent','test'],client);
      expect([calls.at(-1)!.url.pathname,calls.at(-1)!.init?.method]).toEqual(['/api/agent/test','POST']);

      await runCommand(['workflow','attempts','--workflow',question,'--ordinal','4','--offset','20'],client);
      expect(calls.at(-1)!.url.pathname+calls.at(-1)!.url.search).toBe(`/api/workflows/${question}/steps/4/attempts?offset=20`);
      await runCommand(['workflow','restore-deleted','--project',project,'--deleted-after','2026-11-18T00:00:00Z','--expected-count','2'],client);
      expect(JSON.parse(String(calls.at(-1)!.init?.body))).toEqual({deleted_after:'2026-11-18T00:00:00Z',expected_count:2});

      await runCommand(['rules','update','--project',project,'--path','materials/guide.md','--file',ruleFile,'--expected-sha256','null'],client);
      expect(JSON.parse(String(calls.at(-1)!.init?.body))).toEqual({path:'materials/guide.md',text:'项目规则内容',expected_sha256:null});
      await runCommand(['rules','delete','--project',project,'--path','materials/guide.md','--expected-sha256','a'.repeat(64)],client);
      expect([calls.at(-1)!.url.pathname,calls.at(-1)!.init?.method]).toEqual([`/api/projects/${project}/rules/file`,'DELETE']);

      await runCommand(['project','skill','list','--project',project],client);
      expect(calls.at(-1)!.url.pathname).toBe(`/api/projects/${project}/skill/attempts`);
      await runCommand(['project','skill','adopt','--project',project,'--attempt',attempt],client);
      expect(calls.at(-1)!.url.pathname).toBe(`/api/projects/${project}/skill/attempts/${attempt}/adopt`);
    }finally{await rm(root,{recursive:true,force:true});}
  });

  test('项目定制步骤、批量交付对账、统一API通道与显式恢复扩展完整对齐服务端契约', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-extended-capabilities-'));
    try {
      const third = '00000000-0000-4000-8000-000000000005';
      const fourth = '00000000-0000-4000-8000-000000000006';
      const customStepFile = join(root, 'custom-step.json');
      const repairEvalFile = join(root, 'repair-eval.json');
      const apiSettingsFile = join(root, 'api-settings.json');
      const promptFile = join(root, 'prompt.txt');
      const expectedPromptFile = join(root, 'expected-prompt.txt');
      const modelFile = join(root, 'model.json');
      const systemPromptsFile = join(root, 'system-prompts.json');

      await writeFile(customStepFile, JSON.stringify({ preset: 'sample_3', max_parallel_subruns: 3 }));
      await writeFile(repairEvalFile, JSON.stringify({ verdict: 'needs_grader_patch', recommended_scope: 'grader_only_regrade', action_items: ['修正阈值'] }));
      await writeFile(apiSettingsFile, JSON.stringify({ provider: 'openrouter', model: 'z-ai/glm-5.3-flash', enable_thinking: false }));
      await writeFile(promptFile, '更新后的主项目步骤提示词');
      await writeFile(expectedPromptFile, '旧提示词');
      await writeFile(modelFile, JSON.stringify({ name: 'TestModel', config: { provider: 'siliconflow', model: 'Qwen/Qwen3-32B' } }));
      await writeFile(systemPromptsFile, JSON.stringify({ prompts: { author_question: '默认提示词' } }));

      let customPoll = 0;
      const calls: { url: URL; init?: RequestInit }[] = [];
      const client = new ApiClient(undefined, async (input, init) => {
        const url = new URL(String(input));
        calls.push({ url, init });
        if (url.pathname.endsWith('/skill-dependency-package') || url.pathname.endsWith('/download')) {
          return new Response(new Uint8Array([80, 75, 3, 4]));
        }
        if (url.pathname === `/api/workflows/${question}/custom-steps` && (!init?.method || init.method === 'GET')) {
          customPoll++;
          return Response.json({
            available: true,
            project_key: 'ale',
            source_digest: 'd1',
            steps: [
              {
                step_key: 'ale_calibrate_runs',
                status: customPoll < 2 ? 'running' : 'succeeded',
                active_sub_runs: customPoll < 2 ? 2 : 0,
              },
            ],
          });
        }
        if (url.pathname === `/api/projects/${project}/material-processing`) {
          return Response.json({ material_processing_mode: 'aliases', material_source_mode: 'redacted' });
        }
        if (url.pathname === `/api/projects/${project}/loaded-materials/summary`) {
          return Response.json({ loaded_count: 12, ready_count: 10, in_use_count: 6, submitted_count: 2 });
        }
        if (url.pathname === `/api/workflows/${question}`) {
          return Response.json({
            workflow: { id: question, title: '已验证题' },
            steps: [{ ordinal: 8, status: 'succeeded', result: { feishu_deliveries: { 'appBaseToken01:tblTarget1': { status: 'succeeded', record_id: 'recOk1', verification: { status: 'passed' } } } } }],
          });
        }
        if (url.pathname === `/api/workflows/${second}`) {
          return Response.json({
            workflow: { id: second, title: '待补传题' },
            steps: [{ ordinal: 8, status: 'succeeded', result: { feishu_deliveries: {} } }],
          });
        }
        if (url.pathname === `/api/workflows/${third}`) {
          return Response.json({
            workflow: { id: third, title: '核验失败题' },
            steps: [{ ordinal: 8, status: 'succeeded', result: { feishu_deliveries: { 'appBaseToken01:tblTarget1': { status: 'succeeded', record_id: 'recFail1', verification: { status: 'failed' } } } } }],
          });
        }
        if (url.pathname === `/api/workflows/${fourth}`) {
          return Response.json({
            workflow: { id: fourth, title: '未归档题' },
            steps: [{ ordinal: 8, status: 'waiting', result: null }],
          });
        }
        return Response.json({ ok: true, id: attempt });
      });

      const scopedCustom = await runCommand(['custom-step', '--help']);
      expect(scopedCustom.help).toContain('custom-step wait');
      expect(scopedCustom.help).toContain('custom-step repair-evaluation');

      await runCommand(['custom-step', 'list', '--workflow', question], client);
      expect(calls.at(-1)!.url.pathname).toBe(`/api/workflows/${question}/custom-steps`);
      customPoll = 0;

      await runCommand(['custom-step', 'run', '--workflow', question, '--step', 'ale_calibrate_runs', '--file', customStepFile], client);
      expect([calls.at(-1)!.url.pathname, JSON.parse(String(calls.at(-1)!.init?.body))]).toEqual([
        `/api/workflows/${question}/custom-steps/ale_calibrate_runs/run`,
        { preset: 'sample_3', max_parallel_subruns: 3 },
      ]);

      const waitedCustom = await runCommand(['custom-step', 'wait', '--workflow', question, '--step', 'ale_calibrate_runs', '--timeout', '5s'], client);
      expect(waitedCustom.outcome).toBe('complete');
      expect(waitedCustom.data.status).toBe('succeeded');
      expect(customPoll).toBe(2);

      await runCommand(['custom-step', 'cancel', '--workflow', question, '--step', 'ale_calibrate_runs'], client);
      expect([calls.at(-1)!.url.pathname, calls.at(-1)!.init?.method]).toEqual([`/api/workflows/${question}/custom-steps/ale_calibrate_runs/cancel`, 'POST']);

      await runCommand(['custom-step', 'repair-evaluation', '--workflow', question, '--step', 'ale_calibrate_runs', '--file', repairEvalFile], client);
      expect([calls.at(-1)!.url.pathname, calls.at(-1)!.init?.method]).toEqual([`/api/workflows/${question}/custom-steps/ale_calibrate_runs/repair-evaluation`, 'PUT']);

      // 批量交付回执对账
      const batchDelivery = await runCommand([
        'workflow', 'delivery', 'show',
        '--project', project,
        '--ids', [question, second, third, fourth].join(','),
        '--base-token', 'appBaseToken01',
        '--table', 'tblTarget1',
      ], client);
      expect(batchDelivery.outcome).toBe('complete');
      expect(batchDelivery.data.counts).toMatchObject({
        total: 4,
        archived: 3,
        not_archived: 1,
        verified_passed: 1,
        not_synced: 1,
        verification_failed: 1,
      });
      expect(batchDelivery.data.pending_sync_workflow_ids).toEqual([second, third]);

      // Skill Dependency 与材料原件下载、单题带身份归档、脱敏 DOCX 生成
      const skillZipPath = join(root, 'skill-dep.zip');
      const skillDownloaded = await runCommand(['skill-dependency', 'download', '--workflow', question, '--out', skillZipPath], client);
      expect(skillDownloaded.data).toMatchObject({ path: skillZipPath, bytes: 4, package: 'skill_dependency', submission_performed: false });

      const matOutPath = join(root, 'material.pdf');
      const matDownloaded = await runCommand(['material', 'download', '--material', second, '--out', matOutPath], client);
      expect(matDownloaded.data).toEqual({ path: matOutPath, bytes: 4 });
      expect(calls.at(-1)!.url.pathname).toBe(`/api/materials/${second}/download`);

      await runCommand(['workflow', 'redacted-docx', 'generate', '--workflow', question], client);
      expect([calls.at(-1)!.url.pathname, calls.at(-1)!.init?.method]).toEqual([`/api/workflows/${question}/redacted-docx`, 'POST']);

      await expect(runCommand(['workflow', 'publish', '--workflow', question, '--task-id', 'T-1'], client)).rejects.toThrow('--task-id 与 --org 须同时提供');
      await runCommand(['workflow', 'publish', '--workflow', question, '--task-id', 'T-1', '--org', 'OrgA'], client);
      expect(JSON.parse(String(calls.at(-1)!.init?.body))).toEqual({ delivery_identity: { task_id: 'T-1', org: 'OrgA' } });

      // 统一 API 模型通道（redact 与 prepare）及互斥校验
      await runCommand([
        'library', 'job', 'start',
        '--revision', question, '--kind', 'redact', '--target', 'local', '--request-key', attempt, '--extraction-job', second,
        '--api-provider', 'deepseek', '--api-model', 'deepseek-chat', '--api-thinking', 'off',
      ], client);
      expect(JSON.parse(String(calls.at(-1)!.init?.body)).api_settings).toEqual({
        provider: 'deepseek',
        model: 'deepseek-chat',
        enable_thinking: false,
      });

      await runCommand([
        'library', 'prepare', 'start',
        '--revision', question, '--redaction', second, '--request-key', attempt,
        '--api-settings-file', apiSettingsFile,
      ], client);
      expect(JSON.parse(String(calls.at(-1)!.init?.body)).api_settings).toEqual({
        provider: 'openrouter',
        model: 'z-ai/glm-5.3-flash',
        enable_thinking: false,
      });
      await expect(runCommand([
        'library', 'prepare', 'start',
        '--revision', question, '--redaction', second, '--request-key', attempt,
        '--agent-model', 'gpt-5', '--reasoning-effort', 'medium',
        '--api-provider', 'deepseek', '--api-model', 'deepseek-chat',
      ], client)).rejects.toThrow('不能同时提供');

      // 期次材料处理模式与自动汇总
      const modeRes = await runCommand(['project', 'materials', 'mode', '--project', project], client);
      expect(modeRes.data.material_processing_mode).toBe('aliases');
      const summaryRes = await runCommand(['project', 'materials', 'summary', '--project', project], client);
      expect(summaryRes.data.ready_count).toBe(10);
      expect(calls.at(-1)!.url.search).toBe('?processing_mode=aliases');

      // 工作流显式恢复与核查命令
      await runCommand(['workflow', 'material-scope', 'sync', '--workflow', question], client);
      expect(calls.at(-1)!.url.pathname).toBe(`/api/workflows/${question}/material-scope`);
      await runCommand(['workflow', 'authoring', 'select', '--workflow', question, '--attempt', attempt, '--expected-latest-attempt', second], client);
      expect([calls.at(-1)!.url.pathname, JSON.parse(String(calls.at(-1)!.init?.body))]).toEqual([
        `/api/workflows/${question}/authoring-results/${attempt}/select`,
        { expected_latest_attempt_id: second },
      ]);
      await runCommand(['workflow', 'library-history', '--workflow', question], client);
      expect(calls.at(-1)!.url.pathname).toBe(`/api/workflows/${question}/library-history`);
      await runCommand(['workflow', 'deleted-sources', '--project', project, '--ids', `${question},${second}`], client);
      expect(calls.at(-1)!.url.pathname + calls.at(-1)!.url.search).toBe(`/api/projects/${project}/deleted-question-sources?ids=${question},${second}`);

      // 系统健康、提示词、监控源与API模型目录
      await runCommand(['system', 'health'], client);
      expect(calls.at(-1)!.url.pathname).toBe('/api/health');
      await runCommand(['system', 'prompts', 'show'], client);
      expect(calls.at(-1)!.url.pathname).toBe('/api/system/step-prompts');
      await runCommand(['system', 'prompts', 'update', '--file', systemPromptsFile], client);
      expect([calls.at(-1)!.url.pathname, calls.at(-1)!.init?.method]).toEqual(['/api/system/step-prompts', 'PUT']);
      await runCommand(['project', 'prompt', 'update', '--project', project, '--ordinal', '4', '--file', promptFile, '--expected-prompt-file', expectedPromptFile], client);
      expect([calls.at(-1)!.url.pathname, JSON.parse(String(calls.at(-1)!.init?.body))]).toEqual([
        `/api/projects/${project}/steps/4/prompt`,
        { prompt: '更新后的主项目步骤提示词', expected_prompt: '旧提示词' },
      ]);
      await runCommand(['models', 'api-catalog'], client);
      expect(calls.at(-1)!.url.pathname).toBe('/api/llm-api/models');
      await runCommand(['monitor', 'sources'], client);
      expect(calls.at(-1)!.url.pathname).toBe('/api/monitor-sources');
      await runCommand(['monitor', 'show', '--source', 'local'], client);
      expect(calls.at(-1)!.url.pathname + calls.at(-1)!.url.search).toBe('/api/monitor?source=local');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('batch show 与 batch skip 支持原子更新、范围校验及 .lock 并发锁保护', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-batch-skip-'));
    try {
      const third = '00000000-0000-4000-8000-000000000005';
      const outsider = '00000000-0000-4000-8000-000000000099';
      const batchFile = join(root, 'batch.json');
      const { client } = fixture(() => ({
        items: [
          { id: question, workflow_kind: 'question' },
          { id: second, workflow_kind: 'question' },
          { id: third, workflow_kind: 'question' },
        ],
        has_more: false,
      }));

      await runCommand(['batch', 'create', '--project', project, '--ids', `${question},${second},${third}`, '--size', '2', '--to', 'author_question', '--out', batchFile], client);
      const shown = await runCommand(['batch', 'show', '--file', batchFile], client);
      expect(shown.data.batches.map((g: any) => g.remaining_workflow_ids)).toEqual([[question, second], [third]]);

      const skipped = await runCommand(['batch', 'skip', '--file', batchFile, '--ids', second, '--reason', '人工暂缓'], client);
      expect(skipped.data.batches.map((g: any) => g.remaining_workflow_ids)).toEqual([[question], [third]]);
      expect(skipped.data.skipped[second].reason).toBe('人工暂缓');

      await expect(runCommand(['batch', 'skip', '--file', batchFile, '--ids', outsider, '--reason', '越界'], client)).rejects.toThrow('必须属于本轮固定范围');

      const lockPath = `${batchFile}.lock`;
      await writeFile(lockPath, 'foreign-owner');
      await expect(runCommand(['batch', 'skip', '--file', batchFile, '--ids', third, '--reason', '锁冲突'], client)).rejects.toThrow('无法更新批次清单');
      expect(await readFile(lockPath, 'utf8')).toBe('foreign-owner');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('offline export/status/import 覆盖 prepare 翻页早停、4并发 --ids 与交回重放闭环', async () => {
    const { mkdir, readdir } = await import('node:fs/promises');
    const root = await mkdtemp(join(tmpdir(), 'cli-offline-e2e-'));
    const storageRoot = join(root, 'storage');
    const workbench = join(root, 'workbench');
    const prevStorage = process.env.STORAGE_DIR;
    process.env.STORAGE_DIR = storageRoot;
    try {
      const rReady = '00000000-0000-4000-8000-000000000101';
      const rPick1 = '00000000-0000-4000-8000-000000000102';
      const rPick2 = '00000000-0000-4000-8000-000000000103';
      const rSkipPage3 = '00000000-0000-4000-8000-000000000104';
      const pkg1 = '00000000-0000-4000-8000-000000000201';
      const pkg2 = '00000000-0000-4000-8000-000000000202';
      const rev1 = '00000000-0000-4000-8000-000000000301';
      const rev2 = '00000000-0000-4000-8000-000000000302';
      const jobExport1 = '00000000-0000-4000-8000-000000000401';
      const jobExport2 = '00000000-0000-4000-8000-000000000402';
      const jobResume1 = '00000000-0000-4000-8000-000000000403';

      let loadedPagesFetched = 0;
      const fakeZipFile = join(root, 'seed-round1.zip');
      await writeFile(fakeZipFile, 'PK\x03\x04fakezip');

      const writeExportedState = async (taskKey: string) => {
        const taskFolder = join(storageRoot, 'web-offline', taskKey, 'round-1');
        await mkdir(taskFolder, { recursive: true });
        await writeFile(join(taskFolder, 'prompt.md'), '请输出 JSON 材料整理结果');
        await writeFile(
          join(storageRoot, 'web-offline', taskKey, 'task.json'),
          JSON.stringify({
            task: taskKey,
            provider: 'deepseek',
            label: 'material_preparation',
            status: 'exported',
            round: 1,
            zip_path: fakeZipFile,
            updated_at: new Date(Date.now() + 1000).toISOString(),
          }),
        );
      };

      const client = new ApiClient(undefined, async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === `/api/projects/${project}/loaded-materials`) {
          const page = Number(url.searchParams.get('page'));
          loadedPagesFetched++;
          if (page === 1) {
            return Response.json({
              items: [
                { package_id: pkg1, package_name: '已整理包', selected_revision_id: rev1, selected_redaction_id: rReady },
                { package_id: pkg1, package_name: '待整理包一', selected_revision_id: rev1, selected_redaction_id: rPick1 },
              ],
              has_more: true,
            });
          }
          if (page === 2) {
            return Response.json({
              items: [
                { package_id: pkg2, package_name: '待整理包二', selected_revision_id: rev2, selected_redaction_id: rPick2 },
                { package_id: pkg2, package_name: '多余候选包', selected_revision_id: rev2, selected_redaction_id: rSkipPage3 },
              ],
              has_more: true,
            });
          }
          throw new Error('不应拉取第 3 页（须在集齐 count=2 后提前停止）');
        }
        if (url.pathname.endsWith('/preparations')) {
          const red = url.searchParams.get('redaction_id');
          expect(url.searchParams.get('summary_only')).toBe('true');
          return Response.json({ items: red === rReady ? [{ id: attempt }] : [] });
        }
        if (init?.method === 'POST' && url.pathname === `/api/material-library/revisions/${rev1}/prepare`) {
          const body = JSON.parse(String(init.body));
          await writeExportedState(body.web_settings.task);
          return Response.json({ id: jobExport1 });
        }
        if (init?.method === 'POST' && url.pathname === `/api/material-library/revisions/${rev2}/prepare`) {
          const body = JSON.parse(String(init.body));
          await writeExportedState(body.web_settings.task);
          return Response.json({ id: jobExport2 });
        }
        if (init?.method === 'POST' && url.pathname === `/api/material-library/jobs/${jobExport1}/prepare-resume`) {
          return Response.json({ id: jobResume1 });
        }
        if (url.pathname === `/api/material-library/jobs/${jobExport1}` || url.pathname === `/api/material-library/jobs/${jobExport2}`) {
          return Response.json({ id: url.pathname.split('/').at(-1), status: 'failed', error_code: 'web_offline_pending', error_message: '等待离线交回' });
        }
        if (url.pathname === `/api/material-library/jobs/${jobResume1}`) {
          return Response.json({ id: jobResume1, status: 'succeeded' });
        }
        if (url.pathname.includes('/redactions/') && url.pathname.endsWith('/preview')) {
          return Response.json({ package_id: pkg1, revision_id: rev1 });
        }
        if (url.pathname === `/api/material-library/packages/${pkg1}`) {
          return Response.json({ id: pkg1, name: '指定ID包' });
        }
        return Response.json({});
      });

      const exported = await runCommand(['offline', 'export', '--stage', 'prepare', '--project', project, '--count', '2', '--out', workbench], client);
      expect(loadedPagesFetched).toBe(2);
      expect(exported.data.exported).toBe(2);
      expect(exported.data.results.map((r: any) => r.status)).toEqual(['待交回', '待交回']);
      expect((await readdir(workbench)).filter((f: string) => f.endsWith('.tmp'))).toEqual([]);

      const statusBefore = await runCommand(['offline', 'status', '--out', workbench], client);
      expect(statusBefore.data.summary).toEqual({ 待交回: 2, 已入库: 0, 失败: 0 });

      // 为第 1 项在解压同名目录放入有效 JSON 回复并执行 offline import
      const firstZipRel = statusBefore.data.items[0].zip as string;
      const replyDir = join(workbench, firstZipRel.replace(/\.zip$/, ''), 'reply');
      await mkdir(replyDir, { recursive: true });
      await writeFile(join(replyDir, 'reply-1.md'), '```json\n{"overview":"摘要","documents":[],"combinations":[]}\n```');

      const imported = await runCommand(['offline', 'import', '--out', workbench], client);
      expect(imported.data.results[0].status).toBe('已入库');
      expect(imported.data.results[1].status).toBe('待交回');

      const statusAfter = await runCommand(['offline', 'status', '--out', workbench], client);
      expect(statusAfter.data.summary).toEqual({ 待交回: 1, 已入库: 1, 失败: 0 });

      // 验证 --ids 走 4 并发轻量元数据查询分支
      const workbenchIds = join(root, 'workbench-ids');
      const byIds = await runCommand(['offline', 'export', '--stage', 'prepare', '--ids', rPick1, '--out', workbenchIds], client);
      expect(byIds.data.exported).toBe(1);
      expect(byIds.data.results[0].title).toBe('指定ID包');
    } finally {
      if (prevStorage === undefined) delete process.env.STORAGE_DIR;
      else process.env.STORAGE_DIR = prevStorage;
      await rm(root, { recursive: true, force: true });
    }
  });

  test('CLI 支持多垂类 project skills、本地目录 direct-question、step dispatch --skill-path 及统一 delivery-package 下载', async () => {
    const tmpOutDir = await mkdtemp(join(tmpdir(), 'cli-cage-test-'));
    const calls: { method: string; path: string; body?: any }[] = [];
    const client = new ApiClient(undefined, async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: url.pathname, body });
      if (url.pathname === `/api/projects/${project}/skills`) {
        return Response.json({
          default_skill_path: 'projects/ALE/skill',
          items: [
            { name: 'ale-legal', label: 'ALE 法务', path: '/repo/projects/ALE/skills/legal', relative_path: 'projects/ALE/skills/legal', source: 'project_skills' },
            { name: 'ale-bio', label: 'ALE 生科', path: '/repo/projects/ALE/skills/life_science', relative_path: 'projects/ALE/skills/life_science', source: 'project_skills' },
          ],
        });
      }
      if (url.pathname === `/api/projects/${project}/direct-raw-questions`) {
        return Response.json({ id: question, reused: false, author_attempt_id: attempt });
      }
      if (url.pathname === `/api/projects/${project}/steps/4/run-batch`) {
        return Response.json({ results: [{ workflow_id: question, status: 'queued', attempt_id: attempt }] });
      }
      if (url.pathname === `/api/workflows/${question}/publish`) {
        return Response.json({ id: attempt, completed: false });
      }
      if (url.pathname === `/api/workflows/${question}/delivery-package/meta`) {
        return Response.json({ project_key: 'ALE', archived: true, has_package: true, download_label: '下载 ALE 标准交付包 ZIP' });
      }
      if (url.pathname === `/api/workflows/${question}/delivery-package`) {
        return new Response('PK\x03\x04standard-zip');
      }
      return Response.json({});
    });

    try {
      const skillsRes = await runCommand(['project', 'skills', '--project', project], client);
      expect(skillsRes.data.items).toHaveLength(2);

      const directRes = await runCommand(
        [
          'project',
          'materials',
          'direct-question',
          '--project',
          project,
          '--source-dir',
          'projects/ALE/raw-materials/案卷01',
          '--title',
          '生科直通测试题',
          '--request-key',
          second,
          '--skill-path',
          'life_science',
          '--auto-author',
        ],
        client,
      );
      expect(directRes.data.id).toBe(question);
      expect(calls.find((c) => c.path.endsWith('/direct-raw-questions'))?.body).toMatchObject({
        request_key: second,
        source_dir: 'projects/ALE/raw-materials/案卷01',
        title: '生科直通测试题',
        skill_path: 'life_science',
        auto_author: true,
      });

      await runCommand(
        ['step', 'dispatch', 'author_question', '--project', project, '--ids', question, '--skill-path', 'legal',
          '--provider', 'codex', '--model', 'gpt-6.3-astra', '--reasoning-effort', 'medium'],
        client,
      );
      expect(calls.find((c) => c.path.endsWith('/steps/4/run-batch'))?.body).toMatchObject({
        workflow_ids: [question],
        authoring_settings: { skill_path: 'legal', provider: 'codex', model: 'gpt-6.3-astra', reasoning_effort: 'medium' },
      });

      await runCommand(['workflow', 'publish', '--workflow', question, '--pilot-skip-optional'], client);
      expect(calls.find((c) => c.path.endsWith('/publish'))?.body).toEqual({ pilot_skip_optional: true });

      const metaRes = await runCommand(['workflow', 'delivery-package', 'meta', '--workflow', question], client);
      expect(metaRes.data.has_package).toBe(true);
      expect(HELP).toContain('metadata.authoring_finished_at');
      expect(HELP).toContain('metadata.office_properties_version');
      expect(HELP).toContain('metadata.office_versions[].office.source_finished_at');

      const zipOut = join(tmpOutDir, 'delivery.zip');
      const dlRes = await runCommand(
        ['workflow', 'delivery-package', 'download', '--workflow', question, '--out', zipOut],
        client,
      );
      expect(dlRes.data.package).toBe('standard_delivery_package');
      expect(await readFile(zipOut, 'utf8')).toBe('PK\x03\x04standard-zip');
    } finally {
      await rm(tmpOutDir, { recursive: true, force: true });
    }
  });

  describe('library bundle compose', () => {
    const design = {
      name: '双卷采购', target_level: 'L4', level_basis: '报价口径影响预算内的选择',
      blueprint: {
        unifying_role: '采购负责人', business_scenario: '评选供应商',
        shared_constraint: '采购预算', cross_pack_coupling: '统一报价口径后择优',
      },
    };
    const roles = [
      {member_label: '甲', member_role: '甲方含税报价', evidence: '报价单第 1 行'},
      {member_label: '乙', member_role: '乙方折扣报价', evidence: '折扣表第 2 行'},
    ];

    test('本地显式选件，独占输出并在后续成员越界时清理半成品', async () => {
      const root = await mkdtemp(join(tmpdir(), 'compose-local-'));
      const source = join(root, 'source'), plan = join(root, 'plan.json'), out = join(root, 'out');
      const {client, calls} = fixture(() => ({}));
      const args = ['library', 'bundle', 'compose', '--file', plan, '--source-dir', source, '--out-dir'];
      const members = roles.map((role, i) => ({...role, files: [i === 0 ? 'a.txt' : 'b.txt']}));
      try {
        await mkdir(source);
        await Promise.all([
          writeFile(join(source, 'a.txt'), '甲\r\n'),
          writeFile(join(source, 'b.txt'), '乙'),
          writeFile(plan, JSON.stringify({bundles: [{...design, members}]})),
        ]);
        const result = await runCommand([...args, out], client);
        expect(result.data.bundles[0].target_level).toBe('L4');
        expect((await stat(out)).mode & 0o777).toBe(0o700);
        expect((await stat(join(out, '001', 'manifest.json'))).mode & 0o777).toBe(0o600);
        await expect(runCommand([...args, out], client)).rejects.toThrow();
        expect(await readFile(join(out, '001', 'materials', '附件1', 'a.txt'), 'utf8')).toBe('甲\r\n');
        expect(await readFile(join(out, '001', 'materials', '附件2', 'b.txt'), 'utf8')).toBe('乙');
        members[1].files = ['../plan.json'];
        await writeFile(plan, JSON.stringify({bundles: [{...design, members}]}));
        const invalid = join(root, 'invalid');
        await expect(runCommand([...args, invalid], client)).rejects.toThrow();
        await expect(stat(invalid)).rejects.toMatchObject({code: 'ENOENT'});
        expect(calls).toHaveLength(0);
      } finally {
        await rm(root, {recursive: true, force: true});
      }
    });

    test('化名期次仍只检视基础原文，按计划顺序导出提取身份并拒绝跨版及旧化名响应', async () => {
      const root = await mkdtemp(join(tmpdir(), 'compose-library-'));
      const plan = join(root, 'plan.json'), out = join(root, 'out');
      const members = roles.map((role, i) => ({
        ...role, package_id: [attempt, second][i], revision_id: crypto.randomUUID(),
        extraction_job_id: crypto.randomUUID(),
      }));
      const candidates = members.map(({package_id, revision_id, extraction_job_id}) => ({
        package_id, used_in_project_group: false,
        resolved_source: {revision_id, extraction_job_id, redaction_id: null, current_stage: 'extracted'},
      })).reverse();
      const response = {
        material_mode: 'original', candidates, cross_package_collisions: [],
        project_load_policy: {allow_bundle: true, material_mode: 'redacted', processing_mode: 'aliases', require_prepared: true},
      };
      const {client, calls} = fixture(() => response);
      const args = ['library', 'bundle', 'compose', '--file', plan, '--project', project, '--out-dir'];
      try {
        await writeFile(plan, JSON.stringify({bundles: [{...design, members}]}));
        await runCommand([...args, out], client);
        expect(JSON.parse(String(calls[0].init?.body))).toEqual({
          package_ids: [attempt, second], project_id: project, material_mode: 'original',
        });
        const payload = JSON.parse(await readFile(join(out, '001', 'create.json'), 'utf8'));
        expect(payload.request_key).toEqual(expect.any(String));
        expect(payload.blueprint).toEqual({...design.blueprint, target_level: 'L4'});
        expect(payload.level_basis).toBeUndefined();
        expect(payload.members.map((m: {package_id: string}) => m.package_id)).toEqual([attempt, second]);
        expect(payload.members[0].evidence).toBeUndefined();
        expect(payload.material_mode).toBe('original');
        expect(payload.members[0].extraction_job_id).toBe(members[0].extraction_job_id);
        expect(payload.members[0].redaction_id).toBeUndefined();
        expect(payload.alias_overrides).toBeUndefined();
        await expect(runCommand([...args, join(root, 'bad'), '--source-mode', 'redacted'], client)).rejects.toThrow();
        response.material_mode = 'redacted';
        await expect(runCommand([...args, join(root, 'old')], client)).rejects.toThrow();
        response.material_mode = 'original';
        candidates[0].resolved_source.revision_id = crypto.randomUUID();
        const stale = join(root, 'stale');
        await expect(runCommand([...args, stale], client)).rejects.toThrow();
        await expect(stat(stale)).rejects.toMatchObject({code: 'ENOENT'});
        expect(calls.map(({url, init}) => [init?.method, url.pathname])).toEqual([
          ['POST', '/api/material-library/bundles/inspect-candidates'],
          ['POST', '/api/material-library/bundles/inspect-candidates'],
          ['POST', '/api/material-library/bundles/inspect-candidates'],
        ]);
      } finally {
        await rm(root, {recursive: true, force: true});
      }
    });

    test('永久删除使用独立路径和版本锁，任务目录残留按部分完成返回', async () => {
      const response = {id: attempt, deleted: true, deleted_redactions: 2, cleanup_pending_job_ids: [second]};
      const {client, calls} = fixture(() => response);
      const result = await runCommand(['library', 'bundle', 'delete', '--bundle', attempt, '--version', '4'], client);
      expect(result.outcome).toBe('partial');
      expect(result.data).toEqual(response);
      expect(calls[0].url.pathname).toBe(`/api/material-library/bundles/${attempt}/permanent`);
      expect(calls[0].init?.method).toBe('DELETE');
      expect(new Headers(calls[0].init?.headers).get('If-Match')).toBe('4');
      response.cleanup_pending_job_ids = [];
      const replay = await runCommand(['library', 'bundle', 'delete', '--bundle', attempt, '--version', '4'], client);
      expect(replay.outcome).toBe('complete');
      expect(new Headers(calls[1].init?.headers).get('If-Match')).toBe('4');
    });
  });

  test('CLI 支持项目级材料加载准入策略查询修改、材料包组合模板/碰撞预检/创建与期次组合建题闭环', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'ai-distill-cli-bundle-'));
    const bundleFile = join(tmpDir, 'bundle.json');
    await writeFile(
      bundleFile,
      JSON.stringify({
        name: '双卷组合',
        template_key: 'budget_pool_competition',
        members: [
          { package_id: attempt, revision_id: attempt, extraction_job_id: attempt, member_label: '甲卷' },
          { package_id: second, revision_id: second, extraction_job_id: second, member_label: '乙卷' },
        ],
      }),
    );
    const bundleId = '00000000-0000-4000-8000-000000000088';
    const bundleLinkId = '00000000-0000-4000-8000-000000000099';
    const calls: { method: string; path: string; body?: any }[] = [];
    const client = new ApiClient(undefined, async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname + url.search, body });
      if (url.pathname === `/api/projects/${project}/material-load-policy`) {
        return Response.json({
          project_id: project,
          project_key: '初牛',
          processing_mode: 'aliases',
          require_prepared: false,
          effective_required_stage: 'redacted',
          allow_bundle: true,
          min_estimated_pages: body?.min_estimated_pages ?? null,
          source: body ? 'override' : 'default',
        });
      }
      if (url.pathname === '/api/material-library/bundle-templates') {
        return Response.json({ templates: [{ key: 'budget_pool_competition', title: '共享预算池与拨款顺位竞争' }] });
      }
      if (url.pathname === '/api/material-library/bundles/inspect-candidates') {
        return Response.json({
          material_mode: 'original', cross_package_collisions: [],
          candidates: [attempt, second].map(id => ({
            package_id: id, resolved_source: {revision_id: id, extraction_job_id: id, redaction_id: null, current_stage: 'extracted'},
          })),
        });
      }
      if (url.pathname === '/api/material-library/bundles' && method === 'POST') {
        return Response.json({ id: bundleId, name: body.name, member_count: 2, material_mode: 'original', source_revision_id: attempt, source_extraction_job_id: second });
      }
      if (url.pathname === `/api/projects/${project}/loaded-bundles` && method === 'POST') {
        return Response.json({ id: bundleLinkId, project_id: project, bundle_id: bundleId, lock_version: 1 });
      }
      if (url.pathname === `/api/projects/${project}/loaded-bundles/${bundleLinkId}/questions` && method === 'POST') {
        return Response.json({ id: question, reused: false });
      }
      return Response.json({ items: [] });
    });

    try {
      const pol = await runCommand(['project', 'materials', 'policy', '--project', project], client);
      expect(pol.data.allow_bundle).toBe(true);

      const polUpd = await runCommand(
        ['project', 'materials', 'policy-update', '--project', project, '--required-stage', 'redacted', '--allow-bundle', 'true', '--min-pages', '25'],
        client,
      );
      expect(polUpd.data.min_estimated_pages).toBe(25);

      const tpl = await runCommand(['library', 'bundle', 'templates'], client);
      expect(tpl.data.templates).toHaveLength(1);

      const insp = await runCommand(['library', 'bundle', 'inspect', '--packages', `${attempt},${second}`, '--project', project], client);
      expect(insp.data.material_mode).toBe('original');
      expect(calls.find(c => c.path.endsWith('/inspect-candidates'))?.body).toEqual({
        package_ids: [attempt, second], project_id: project, material_mode: 'original',
      });

      const createdBundle = await runCommand(
        ['library', 'bundle', 'create', '--file', bundleFile, '--request-key', attempt],
        client,
      );
      expect(createdBundle.data.id).toBe(bundleId);
      expect(calls.find(c => c.path.endsWith('/bundles'))?.body).toMatchObject({material_mode:'original',original_first:true});
      const invalid = JSON.parse(await readFile(bundleFile, 'utf8'));
      invalid.members[0].redaction_id = attempt;
      await writeFile(bundleFile, JSON.stringify(invalid));
      await expect(runCommand(['library','bundle','create','--file',bundleFile], client)).rejects.toThrow();

      const loadedBundle = await runCommand(['project', 'materials', 'load-bundle', '--project', project, '--bundle', bundleId], client);
      expect(loadedBundle.data.id).toBe(bundleLinkId);

      const createdQ = await runCommand(
        [
          'project',
          'materials',
          'bundle-question',
          '--project',
          project,
          '--link',
          bundleLinkId,
          '--version',
          '1',
          '--request-key',
          attempt,
          '--title',
          '双卷统筹核查题',
          '--level',
          'L4',
        ],
        client,
      );
      expect(createdQ.data.id).toBe(question);
      expect(calls.find((c) => c.path.includes(`/loaded-bundles/${bundleLinkId}/questions`))?.body).toMatchObject({
        request_key: attempt,
        expected_link_version: 1,
        title: '双卷统筹核查题',
        target_level: 'L4',
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('dispatch pipeline 支持 ALE/初牛混合状态全自动裁剪、单波满槽锁死与 --reset-failed 精准隔离', async () => {
    const wfArchived = '00000000-0000-4000-8000-000000000101';
    const wfAuthoring = '00000000-0000-4000-8000-000000000102';
    const wfUnauthored = '00000000-0000-4000-8000-000000000103';
    const wfFresh = '00000000-0000-4000-8000-000000000104';
    const wfGatePassed = '00000000-0000-4000-8000-000000000105';
    const wfCalFailed = '00000000-0000-4000-8000-000000000106';
    const wfAllPassed = '00000000-0000-4000-8000-000000000107';
    const wfSamplingOnly = '00000000-0000-4000-8000-000000000108';
    const wfLegacy5Plus1Passed = '00000000-0000-4000-8000-000000000109';
    const batchId = '00000000-0000-4000-8000-000000000199';

    let submittedManifest: any = null;
    const aleClient = new ApiClient(undefined, async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (url.pathname === `/api/projects/${project}/custom-steps`) {
        return Response.json({ error: 'Not Found' }, { status: 404 });
      }
      if (url.pathname === `/api/projects/${project}`) {
        return Response.json({ project: { id: project, name: 'ALE 第一期', parent_name: 'ALE' } });
      }
      if (url.pathname === `/api/projects/${project}/questions`) {
        return Response.json({
          project_id: project,
          page: 1,
          has_more: false,
          workflows: [
            { id: wfArchived, title: '已归档题', authoring_status: 'succeeded', publication_status: 'succeeded' },
            { id: wfAuthoring, title: '出题中', authoring_status: 'running', publication_status: 'not_started' },
            { id: wfUnauthored, title: '未出题', authoring_status: 'not_started', publication_status: 'not_started' },
            { id: wfFresh, title: '刚出完题', authoring_status: 'succeeded', publication_status: 'not_started' },
            { id: wfGatePassed, title: '已过门禁', authoring_status: 'succeeded', publication_status: 'not_started' },
            { id: wfCalFailed, title: '标定失败题', authoring_status: 'succeeded', publication_status: 'not_started' },
            { id: wfAllPassed, title: 'formal_5已过待归档', authoring_status: 'succeeded', publication_status: 'not_started' },
            { id: wfSamplingOnly, title: '仅抽测通过题', authoring_status: 'succeeded', publication_status: 'not_started' },
            { id: wfLegacy5Plus1Passed, title: '历史5+1已过待归档', authoring_status: 'succeeded', publication_status: 'not_started' },
          ],
        });
      }
      if (url.pathname.endsWith('/custom-steps') && url.pathname.startsWith('/api/workflows/')) {
        const wfId = url.pathname.split('/')[3]!;
        if (wfId === wfFresh) {
          return Response.json({
            steps: [
              { step_key: 'ale_verify_gate', status: 'not_started' },
              { step_key: 'ale_calibrate_8plus1', status: 'not_started' },
            ],
          });
        }
        if (wfId === wfGatePassed) {
          return Response.json({
            steps: [
              { step_key: 'ale_verify_gate', status: 'succeeded' },
              { step_key: 'ale_calibrate_8plus1', status: 'not_started' },
            ],
          });
        }
        if (wfId === wfCalFailed) {
          return Response.json({
            steps: [
              { step_key: 'ale_verify_gate', status: 'succeeded' },
              { step_key: 'ale_calibrate_8plus1', status: 'failed' },
            ],
          });
        }
        if (wfId === wfAllPassed) {
          return Response.json({
            steps: [
              { step_key: 'ale_verify_gate', status: 'succeeded' },
              {
                step_key: 'ale_calibrate_8plus1',
                status: 'succeeded',
                summary: { mode: 'formal_5', policy: { preset: 'formal_5' }, qualification_status: 'formal_qualified' },
              },
            ],
          });
        }
        if (wfId === wfSamplingOnly) {
          return Response.json({
            steps: [
              { step_key: 'ale_verify_gate', status: 'succeeded' },
              { step_key: 'ale_calibrate_8plus1', status: 'succeeded', summary: { qualification_status: 'sampling_qualified' } },
            ],
          });
        }
        if (wfId === wfLegacy5Plus1Passed) {
          return Response.json({
            steps: [
              { step_key: 'ale_verify_gate', status: 'succeeded' },
              {
                step_key: 'ale_calibrate_8plus1',
                status: 'succeeded',
                summary: { mode: 'formal_5plus1', policy: { preset: 'formal_5plus1' }, qualification_status: 'formal_qualified' },
              },
            ],
          });
        }
      }
      if (url.pathname === '/api/dispatch-batches' && method === 'POST') {
        submittedManifest = JSON.parse(String(init?.body));
        return Response.json({ id: batchId, state: 'active', total: submittedManifest.tasks.length });
      }
      return Response.json({});
    });

    // 1) 默认不传 --preset / --reset-failed：锁定默认 formal_5 = 5 槽；已达标 formal_5 与历史 formal_5plus1 均免重跑直通 archive
    const defaultRun = await runCommand(['dispatch', 'pipeline', '--project', project, '--all'], aleClient);
    expect(defaultRun.outcome).toBe('complete');
    expect(defaultRun.data.id).toBe(batchId);
    expect(defaultRun.data.skipped).toEqual([
      { workflow_id: wfArchived, title: '已归档题', reason: 'already_archived' },
      { workflow_id: wfAuthoring, title: '出题中', reason: 'author_in_progress' },
      { workflow_id: wfUnauthored, title: '未出题', reason: 'author_not_completed' },
      { workflow_id: wfCalFailed, title: '标定失败题', reason: 'custom_step_failed_pass_reset_failed_or_regrade_only' },
      { workflow_id: wfSamplingOnly, title: '仅抽测通过题', reason: 'sampling_only_needs_reset_failed_or_pilot_skip' },
    ]);
    const validated1 = validateManifest(submittedManifest);
    expect(validated1.tasks).toHaveLength(7); // wfFresh(3) + wfGatePassed(2) + wfAllPassed(1) + wfLegacy5Plus1Passed(1)
    expect(submittedManifest.tasks).toEqual([
      {
        id: 'q04-gate',
        type: 'custom_step',
        weight: 1,
        expected_minutes: 2,
        input: { project_id: project, workflow_id: wfFresh, step_key: 'ale_verify_gate' },
      },
      {
        id: 'q04-cal',
        type: 'custom_step',
        weight: 1,
        expected_minutes: 25,
        input: {
          project_id: project,
          step_from: 'q04-gate',
          step_key: 'ale_calibrate_8plus1',
          preset: 'formal_5',
          max_parallel_subruns: 5,
        },
      },
      {
        id: 'q04-archive',
        type: 'deliver',
        weight: 1,
        expected_minutes: 1,
        input: { project_id: project, step_from: 'q04-cal', mode: 'archive' },
      },
      {
        id: 'q05-cal',
        type: 'custom_step',
        weight: 1,
        expected_minutes: 25,
        input: {
          project_id: project,
          workflow_id: wfGatePassed,
          step_key: 'ale_calibrate_8plus1',
          preset: 'formal_5',
          max_parallel_subruns: 5,
        },
      },
      {
        id: 'q05-archive',
        type: 'deliver',
        weight: 1,
        expected_minutes: 1,
        input: { project_id: project, step_from: 'q05-cal', mode: 'archive' },
      },
      {
        id: 'q07-archive',
        type: 'deliver',
        weight: 1,
        expected_minutes: 1,
        input: { project_id: project, workflow_id: wfAllPassed, mode: 'archive' },
      },
      {
        id: 'q09-archive',
        type: 'deliver',
        weight: 1,
        expected_minutes: 1,
        input: { project_id: project, workflow_id: wfLegacy5Plus1Passed, mode: 'archive' },
      },
    ]);

    // 1b) 显式传 --preset formal_5plus1 --no-deliver：历史预设自动归一为默认 formal_5 = 5 槽；既有 formal_5 与历史 formal_5plus1 已达标题均跳过零重跑
    const explicit5Plus1 = await runCommand(
      ['dispatch', 'pipeline', '--project', project, '--all', '--preset', 'formal_5plus1', '--no-deliver'],
      aleClient,
    );
    validateManifest(submittedManifest);
    expect(submittedManifest.tasks.filter((t: any) => t.id.endsWith('-cal')).map((t: any) => [t.id, t.input.preset, t.input.max_parallel_subruns])).toEqual([
      ['q04-cal', 'formal_5', 5],
      ['q05-cal', 'formal_5', 5],
    ]);
    expect(explicit5Plus1.data.skipped).toContainEqual({
      workflow_id: wfAllPassed,
      title: 'formal_5已过待归档',
      reason: 'custom_steps_already_succeeded',
    });
    expect(explicit5Plus1.data.skipped).toContainEqual({
      workflow_id: wfLegacy5Plus1Passed,
      title: '历史5+1已过待归档',
      reason: 'custom_steps_already_succeeded',
    });

    // 2) 传入 --reset-failed：仅失败项和抽测未正式达标项按默认 formal_5 = 5 槽带 options: { reset_failed: true }，已达标 formal_5 / formal_5plus1 绝不重跑
    await runCommand(['dispatch', 'pipeline', '--project', project, '--all', '--reset-failed'], aleClient);
    validateManifest(submittedManifest);
    const freshCal = submittedManifest.tasks.find((t: any) => t.id === 'q05-cal');
    const failedCal = submittedManifest.tasks.find((t: any) => t.id === 'q06-cal');
    const samplingCal = submittedManifest.tasks.find((t: any) => t.id === 'q08-cal');
    expect(freshCal.input).toMatchObject({ preset: 'formal_5', max_parallel_subruns: 5 });
    expect(freshCal.input.options).toBeUndefined();
    expect(failedCal.input).toMatchObject({ preset: 'formal_5', max_parallel_subruns: 5, options: { reset_failed: true } });
    expect(samplingCal.input).toMatchObject({ preset: 'formal_5', max_parallel_subruns: 5, options: { reset_failed: true } });
    expect(submittedManifest.tasks.find((t: any) => t.id === 'q07-cal')).toBeUndefined();
    expect(submittedManifest.tasks.find((t: any) => t.id === 'q09-cal')).toBeUndefined();

    // 3) 初牛服务端定制步骤元数据发现 + formal_3models = 3 槽锁死 + --from auto 补出题
    let chuniuManifest: any = null;
    const chuniuClient = new ApiClient(undefined, async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === `/api/projects/${project}/custom-steps`) {
        return Response.json({
          project_key: '初牛',
          steps: [
            { step_key: 'chuniu_pre_authoring_lock', mode: 'inline_before_gate', lane: 'internal', anchor: { ordinal: 4, placement: 'before', order: 1 } },
            { step_key: 'chuniu_harbor_verify_gate', mode: 'queued_single', lane: 'internal', allow_explicit_pilot_skip: false, anchor: { ordinal: 4, placement: 'after', order: 1 }, ui_presets: [] },
            {
              step_key: 'chuniu_l4_rollout_3models',
              mode: 'queued_subruns',
              lane: 'agent',
              allow_explicit_pilot_skip: true,
              anchor: { ordinal: 4, placement: 'after', order: 2 },
              ui_presets: [
                { value: 'formal_3models', default_parallel_slots: 3 },
                { value: 'sample_2models', default_parallel_slots: 2 },
              ],
            },
          ],
        });
      }
      if (url.pathname === `/api/projects/${project}/questions`) {
        return Response.json({
          project_id: project,
          page: 1,
          has_more: false,
          workflows: [
            { id: wfUnauthored, title: '初牛待出题', authoring_status: 'not_started', publication_status: 'not_started' },
            { id: wfGatePassed, title: '初牛待实跑', authoring_status: 'succeeded', publication_status: 'not_started' },
          ],
        });
      }
      if (url.pathname === `/api/workflows/${wfGatePassed}/custom-steps`) {
        return Response.json({
          steps: [
            { step_key: 'chuniu_harbor_verify_gate', status: 'succeeded' },
            { step_key: 'chuniu_l4_rollout_3models', status: 'not_started' },
          ],
        });
      }
      if (url.pathname === '/api/dispatch-batches' && init?.method === 'POST') {
        chuniuManifest = JSON.parse(String(init.body));
        return Response.json({ id: batchId, state: 'active' });
      }
      return Response.json({});
    });

    await runCommand(['dispatch', 'pipeline', '--project', project, '--all', '--from', 'auto'], chuniuClient);
    validateManifest(chuniuManifest);
    expect(chuniuManifest.tasks.map((t: any) => [t.id, t.type, t.input.step_key ?? null, t.input.max_parallel_subruns ?? null])).toEqual([
      ['q01-author', 'author', null, null],
      ['q01-gate', 'custom_step', 'chuniu_harbor_verify_gate', null],
      ['q01-cal', 'custom_step', 'chuniu_l4_rollout_3models', 3],
      ['q01-archive', 'deliver', null, null],
      ['q02-cal', 'custom_step', 'chuniu_l4_rollout_3models', 3],
      ['q02-archive', 'deliver', null, null],
    ]);
  });

  test('dispatch pipeline --regrade-only 跳过 verify_gate 保护已修补脚本并仅对已完成轨迹离线秒级重评', async () => {
    const wfReadyRegrade = '00000000-0000-4000-8000-000000000201';
    const wfRunningSubruns = '00000000-0000-4000-8000-000000000202';
    const wfZeroSubruns = '00000000-0000-4000-8000-000000000203';
    const wfReadyRegrade5Plus1 = '00000000-0000-4000-8000-000000000204';
    const batchId = '00000000-0000-4000-8000-000000000299';
    let submitted: any = null;

    const client = new ApiClient(undefined, async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === `/api/projects/${project}/custom-steps`) {
        return Response.json({ error: 'Not Found' }, { status: 404 });
      }
      if (url.pathname === `/api/projects/${project}`) {
        return Response.json({ project: { id: project, name: 'ALE 第二期', parent_name: 'ALE' } });
      }
      if (url.pathname === `/api/projects/${project}/questions`) {
        return Response.json({
          project_id: project,
          page: 1,
          has_more: false,
          workflows: [
            { id: wfReadyRegrade, title: '待重评formal_5题', authoring_status: 'succeeded', publication_status: 'not_started' },
            { id: wfRunningSubruns, title: '标定运行中', authoring_status: 'succeeded', publication_status: 'not_started' },
            { id: wfZeroSubruns, title: '无轨迹题', authoring_status: 'succeeded', publication_status: 'not_started' },
            { id: wfReadyRegrade5Plus1, title: '待重评历史5+1题', authoring_status: 'succeeded', publication_status: 'not_started' },
          ],
        });
      }
      if (url.pathname === `/api/workflows/${wfReadyRegrade}/custom-steps`) {
        return Response.json({
          steps: [
            { step_key: 'ale_verify_gate', status: 'succeeded' },
            { step_key: 'ale_calibrate_8plus1', status: 'failed', active_sub_runs: 0, total_sub_runs: 5 },
          ],
        });
      }
      if (url.pathname === `/api/workflows/${wfRunningSubruns}/custom-steps`) {
        return Response.json({
          steps: [
            { step_key: 'ale_verify_gate', status: 'succeeded' },
            { step_key: 'ale_calibrate_8plus1', status: 'running', active_sub_runs: 2, total_sub_runs: 5 },
          ],
        });
      }
      if (url.pathname === `/api/workflows/${wfZeroSubruns}/custom-steps`) {
        return Response.json({
          steps: [
            { step_key: 'ale_verify_gate', status: 'succeeded' },
            { step_key: 'ale_calibrate_8plus1', status: 'not_started', active_sub_runs: 0, total_sub_runs: 0 },
          ],
        });
      }
      if (url.pathname === `/api/workflows/${wfReadyRegrade5Plus1}/custom-steps`) {
        return Response.json({
          steps: [
            { step_key: 'ale_verify_gate', status: 'succeeded' },
            {
              step_key: 'ale_calibrate_8plus1',
              status: 'failed',
              active_sub_runs: 0,
              total_sub_runs: 6,
              summary: { mode: 'formal_5plus1', policy: { preset: 'formal_5plus1' } },
            },
          ],
        });
      }
      if (url.pathname === '/api/dispatch-batches' && init?.method === 'POST') {
        submitted = JSON.parse(String(init.body));
        return Response.json({ id: batchId, state: 'active' });
      }
      return Response.json({});
    });

    const res = await runCommand(
      [
        'dispatch',
        'pipeline',
        '--project',
        project,
        '--ids',
        `${wfReadyRegrade},${wfRunningSubruns},${wfZeroSubruns},${wfReadyRegrade5Plus1}`,
        '--regrade-only',
      ],
      client,
    );
    expect(res.outcome).toBe('complete');
    expect(res.data.skipped).toEqual([
      { workflow_id: wfRunningSubruns, title: '标定运行中', reason: 'subruns_in_progress' },
      { workflow_id: wfZeroSubruns, title: '无轨迹题', reason: 'no_subruns_to_regrade' },
    ]);
    validateManifest(submitted);
    expect(submitted.tasks).toEqual([
      {
        id: 'q01-cal',
        type: 'custom_step',
        weight: 1,
        expected_minutes: 2,
        input: {
          project_id: project,
          workflow_id: wfReadyRegrade,
          step_key: 'ale_calibrate_8plus1',
          preset: 'formal_5',
          max_parallel_subruns: 5,
          options: { regrade_only: true },
        },
      },
      {
        id: 'q01-archive',
        type: 'deliver',
        weight: 1,
        expected_minutes: 1,
        input: {
          project_id: project,
          step_from: 'q01-cal',
          mode: 'archive',
        },
      },
      {
        id: 'q04-cal',
        type: 'custom_step',
        weight: 1,
        expected_minutes: 2,
        input: {
          project_id: project,
          workflow_id: wfReadyRegrade5Plus1,
          step_key: 'ale_calibrate_8plus1',
          preset: 'formal_5',
          max_parallel_subruns: 5,
          options: { regrade_only: true },
        },
      },
      {
        id: 'q04-archive',
        type: 'deliver',
        weight: 1,
        expected_minutes: 1,
        input: {
          project_id: project,
          step_from: 'q04-cal',
          mode: 'archive',
        },
      },
    ]);
  });

  test('dispatch pipeline --bundles 预览只用中性题名和明确的材料档位', async () => {
    const {client} = fixture(url => {
      if (url.pathname === `/api/projects/${project}`) return {project: {id: project, name: '初牛', parent_name: '初牛'}};
      if (url.pathname === `/api/material-library/bundles/${attempt}`) {
        return {name: '原始企业名-L3', source_revision_id: second, blueprint: {target_level: 'L4-C+'}};
      }
      return {};
    });
    const result = await runCommand(['dispatch', 'pipeline', '--project', project, '--bundles', attempt, '--dry-run'], client);
    expect(result.data.manifest.tasks[0].input).toMatchObject({
      load_bundle_id: attempt,
      title: `业务任务_${attempt.slice(0, 8)}`,
      target_level: 'L4',
    });
  });

  test('dispatch pipeline --source-dirs 生成完整四段式流水线清单并支持 --out 与 --dry-run', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'ai-distill-pipeline-out-'));
    const outFile = join(tmpDir, 'pipeline-manifest.json');
    let previewed: any = null;
    const client = new ApiClient(undefined, async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === `/api/projects/${project}/custom-steps`) {
        return Response.json({ error: 'Not Found' }, { status: 404 });
      }
      if (url.pathname === `/api/projects/${project}`) {
        return Response.json({ project: { id: project, name: 'ALE 第三期', parent_name: 'ALE' } });
      }
      if (url.pathname === '/api/dispatch-batches/preview' && init?.method === 'POST') {
        previewed = JSON.parse(String(init.body));
        return Response.json({ counts: { author: 2, custom_step: 4, deliver: 2 } });
      }
      return Response.json({});
    });

    try {
      const res = await runCommand(
        [
          'dispatch',
          'pipeline',
          '--project',
          project,
          '--source-dirs',
          'projects/ALE/raw-materials/案卷甲,projects/ALE/raw-materials/案卷乙',
          '--skill-path',
          'life_science',
          '--agent-limit',
          '12',
          '--dry-run',
          '--out',
          outFile,
        ],
        client,
      );
      expect(res.outcome).toBe('complete');
      validateManifest(previewed);
      expect(previewed.limits).toEqual({ agent: 12, delivery: 4 });
      expect(previewed.tasks.slice(0, 4)).toEqual([
        {
          id: 'q01-author',
          type: 'author',
          weight: 1,
          expected_minutes: 17,
          input: {
            project_id: project,
            source_dir: 'projects/ALE/raw-materials/案卷甲',
            title: '案卷甲',
            skill_path: 'life_science',
          },
        },
        {
          id: 'q01-gate',
          type: 'custom_step',
          weight: 1,
          expected_minutes: 2,
          input: {
            project_id: project,
            author_from: 'q01-author',
            step_key: 'ale_verify_gate',
          },
        },
        {
          id: 'q01-cal',
          type: 'custom_step',
          weight: 1,
          expected_minutes: 25,
          input: {
            project_id: project,
            step_from: 'q01-gate',
            step_key: 'ale_calibrate_8plus1',
            preset: 'formal_5',
            max_parallel_subruns: 5,
          },
        },
        {
          id: 'q01-archive',
          type: 'deliver',
          weight: 1,
          expected_minutes: 1,
          input: {
            project_id: project,
            step_from: 'q01-cal',
            mode: 'archive',
          },
        },
      ]);
      const saved = JSON.parse(await readFile(outFile, 'utf8'));
      expect(saved.tasks).toHaveLength(8);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('dispatch wait 支持最长 24h 超时配置，并准确区分 complete、partial 与超时不撤单的 waiting', async () => {
    const batchId = '00000000-0000-4000-8000-000000000399';
    let summaryPolls = 0;
    const calls: string[] = [];

    const mkClient = (terminalState: 'succeeded' | 'incomplete' | 'active') =>
      new ApiClient(undefined, async (input) => {
        const url = new URL(String(input));
        calls.push(url.pathname + url.search);
        if (url.searchParams.get('summary') === '1') {
          summaryPolls++;
          if (terminalState === 'active') {
            return Response.json({ id: batchId, state: 'active', counts: { running: 2 } });
          }
          return Response.json({
            id: batchId,
            state: summaryPolls === 1 && terminalState === 'succeeded' ? 'active' : terminalState,
            counts: { [terminalState]: 2 },
          });
        }
        return Response.json({ id: batchId, state: terminalState, items: [{ id: 'q01-archive', state: terminalState }] });
      });

    const okRes = await runCommand(['dispatch', 'wait', '--batch', batchId, '--timeout', '4h'], mkClient('succeeded'));
    expect(okRes.outcome).toBe('complete');
    expect(okRes.data.state).toBe('succeeded');
    expect(okRes.data.items).toHaveLength(1);

    const partialRes = await runCommand(['dispatch', 'wait', '--batch', batchId, '--timeout', '24h'], mkClient('incomplete'));
    expect(partialRes.outcome).toBe('partial');
    expect(partialRes.data.state).toBe('incomplete');

    const waitingRes = await runCommand(['dispatch', 'wait', '--batch', batchId, '--timeout', '20ms'], mkClient('active'));
    expect(waitingRes.outcome).toBe('waiting');
    expect(waitingRes.data.state).toBe('active');
    expect(calls.some((p) => p.endsWith('/stop'))).toBe(false);

    await expect(runCommand(['dispatch', 'wait', '--batch', batchId, '--timeout', '25h'], mkClient('succeeded'))).rejects.toThrow('24小时');
  });

  test('dispatch pipeline 覆盖 --regrade-only 预设保留/门禁拦截/已归档提示、verify_gate 失败防死循环与 ordinal=8 before 锚点发现', async () => {
    const wfArchived = '00000000-0000-4000-8000-000000000401';
    const wfGateUnpassed = '00000000-0000-4000-8000-000000000402';
    const wfSamplePreset = '00000000-0000-4000-8000-000000000403';
    const wfSubRunConfigPreset = '00000000-0000-4000-8000-000000000404';
    const batchId = '00000000-0000-4000-8000-000000000499';
    let submitted: any = null;

    const client = new ApiClient(undefined, async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === `/api/projects/${project}/custom-steps`) {
        return Response.json({
          project_key: '初牛',
          steps: [
            {
              step_key: 'chuniu_harbor_verify_gate',
              mode: 'queued_single',
              lane: 'internal',
              allow_explicit_pilot_skip: false,
              anchor: { ordinal: 4, placement: 'after', order: 1 },
              ui_presets: [],
            },
            {
              step_key: 'chuniu_l4_rollout_3models',
              mode: 'queued_subruns',
              lane: 'agent',
              allow_explicit_pilot_skip: true,
              anchor: { ordinal: 8, placement: 'before', order: 1 },
              blocks_downstream_ordinal: 8,
              ui_presets: [
                { value: 'formal_3models', default_parallel_slots: 3 },
                { value: 'sample_2models', default_parallel_slots: 2 },
                { value: 'pilot_1model', default_parallel_slots: 1 },
              ],
            },
          ],
        });
      }
      if (url.pathname === `/api/projects/${project}/questions`) {
        return Response.json({
          project_id: project,
          page: 1,
          has_more: false,
          workflows: [
            { id: wfArchived, title: '已归档需撤回', authoring_status: 'succeeded', publication_status: 'succeeded' },
            { id: wfGateUnpassed, title: '门禁失败题', authoring_status: 'succeeded', publication_status: 'not_started' },
            { id: wfSamplePreset, title: '摘要预设保留题', authoring_status: 'succeeded', publication_status: 'not_started' },
            { id: wfSubRunConfigPreset, title: '子运行配置预设保留题', authoring_status: 'succeeded', publication_status: 'not_started' },
          ],
        });
      }
      if (url.pathname === `/api/workflows/${wfGateUnpassed}/custom-steps`) {
        return Response.json({
          steps: [
            { step_key: 'chuniu_harbor_verify_gate', status: 'failed' },
            { step_key: 'chuniu_l4_rollout_3models', status: 'failed', active_sub_runs: 0, total_sub_runs: 1 },
          ],
        });
      }
      if (url.pathname === `/api/workflows/${wfSamplePreset}/custom-steps`) {
        return Response.json({
          steps: [
            { step_key: 'chuniu_harbor_verify_gate', status: 'succeeded' },
            {
              step_key: 'chuniu_l4_rollout_3models',
              status: 'failed',
              active_sub_runs: 0,
              total_sub_runs: 2,
              summary: { preset: 'sample_2models' },
            },
          ],
        });
      }
      if (url.pathname === `/api/workflows/${wfSubRunConfigPreset}/custom-steps`) {
        return Response.json({
          steps: [
            { step_key: 'chuniu_harbor_verify_gate', status: 'succeeded' },
            {
              step_key: 'chuniu_l4_rollout_3models',
              status: 'failed',
              active_sub_runs: 0,
              total_sub_runs: 1,
              sub_runs: [{ id: attempt, config: { preset: 'pilot_1model' } }],
            },
          ],
        });
      }
      if (url.pathname === '/api/dispatch-batches' && init?.method === 'POST') {
        submitted = JSON.parse(String(init.body));
        return Response.json({ id: batchId, state: 'active' });
      }
      return Response.json({});
    });

    // 1) --regrade-only --ids：保留各自原预设（sample_2models=2 槽、pilot_1model=1 槽），拦截未过门禁与已归档题
    const regradeRes = await runCommand(
      [
        'dispatch',
        'pipeline',
        '--project',
        project,
        '--ids',
        [wfArchived, wfGateUnpassed, wfSamplePreset, wfSubRunConfigPreset].join(','),
        '--regrade-only',
      ],
      client,
    );
    expect(regradeRes.data.skipped).toEqual([
      { workflow_id: wfArchived, title: '已归档需撤回', reason: 'already_archived_run_workflow_archive_withdraw_first' },
      { workflow_id: wfGateUnpassed, title: '门禁失败题', reason: 'verify_gate_not_passed' },
    ]);
    validateManifest(submitted);
    expect(submitted.tasks.filter((t: any) => t.type === 'custom_step')).toEqual([
      {
        id: 'q03-cal',
        type: 'custom_step',
        weight: 1,
        expected_minutes: 2,
        input: {
          project_id: project,
          workflow_id: wfSamplePreset,
          step_key: 'chuniu_l4_rollout_3models',
          preset: 'sample_2models',
          max_parallel_subruns: 2,
          options: { regrade_only: true },
        },
      },
      {
        id: 'q04-cal',
        type: 'custom_step',
        weight: 1,
        expected_minutes: 2,
        input: {
          project_id: project,
          workflow_id: wfSubRunConfigPreset,
          step_key: 'chuniu_l4_rollout_3models',
          preset: 'pilot_1model',
          max_parallel_subruns: 1,
          options: { regrade_only: true },
        },
      },
    ]);

    // 2) 常规模式不带 --reset-failed：verify_gate=failed 跳过并提示 verify_gate_failed_pass_reset_failed，不死循环重跑坏门禁
    const normalSkipRes = await runCommand(
      ['dispatch', 'pipeline', '--project', project, '--ids', wfGateUnpassed],
      client,
    );
    expect(normalSkipRes.data.noop).toBe(true);
    expect(normalSkipRes.data.skipped).toEqual([
      { workflow_id: wfGateUnpassed, title: '门禁失败题', reason: 'verify_gate_failed_pass_reset_failed' },
    ]);

    // 3) 常规模式带 --reset-failed：对失败的 verify_gate 透传 options: { reset_failed: true } 并串联后续步骤
    await runCommand(
      ['dispatch', 'pipeline', '--project', project, '--ids', wfGateUnpassed, '--reset-failed'],
      client,
    );
    validateManifest(submitted);
    expect(submitted.tasks[0]).toMatchObject({
      id: 'q01-gate',
      type: 'custom_step',
      input: {
        project_id: project,
        workflow_id: wfGateUnpassed,
        step_key: 'chuniu_harbor_verify_gate',
        options: { reset_failed: true },
      },
    });
    expect(submitted.tasks[1]).toMatchObject({
      id: 'q01-cal',
      type: 'custom_step',
      input: {
        project_id: project,
        step_from: 'q01-gate',
        step_key: 'chuniu_l4_rollout_3models',
        preset: 'formal_3models',
        max_parallel_subruns: 3,
        options: { reset_failed: true },
      },
    });

    // 4) --no-timeout 与 --execution-timeout 透传至 dispatch pipeline
    await runCommand(
      ['dispatch', 'pipeline', '--project', project, '--ids', wfGateUnpassed, '--reset-failed', '--no-timeout'],
      client,
    );
    validateManifest(submitted);
    expect(submitted.tasks[1].input).toMatchObject({
      no_timeout: true,
      timeout_ms: 0,
    });
    await runCommand(
      ['dispatch', 'pipeline', '--project', project, '--ids', wfGateUnpassed, '--reset-failed', '--execution-timeout', '2h'],
      client,
    );
    validateManifest(submitted);
    expect(submitted.tasks[1].input).toMatchObject({
      timeout_ms: 7_200_000,
    });
  });

  test('workflow material-pdf / material-docx generate 支持交付前模式参数、API 契约映射及 --out-dir 本地防覆盖写出', async () => {
    const wf = '99999999-1111-4111-8111-222222222222';
    const calls: Array<{ method: string; path: string; body?: any }> = [];
    const client = new ApiClient('http://127.0.0.1:3700', async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const path = `${url.pathname}${url.search}`;
      const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
      calls.push({ method, path, body });

      if (method === 'POST' && url.pathname === `/api/workflows/${wf}/material-pdf`) {
        return new Response(
          JSON.stringify({
            mode: body?.mode ?? 'hybrid',
            combined: body?.combined === true,
            reused: false,
            archive_path: '附件库/ALE/第一期/样题',
            manifest_filename: 'material-hybrid-pdf-manifest.json',
            artifacts: [{ filename: '案卷材料.pdf', sha256: 'a'.repeat(64), size_bytes: 16 }],
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'POST' && url.pathname === `/api/workflows/${wf}/material-docx`) {
        return new Response(
          JSON.stringify({
            reused: false,
            archive_path: '附件库/ALE/第一期/样题',
            artifacts: [{ artifact_id: wf, material_id: wf, filename: '脱敏材料.docx', sha256: 'b'.repeat(64), reused: false, office:{revision:2} }],
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'GET' && url.pathname === `/api/workflows/${wf}/material-export-file`) {
        return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'unexpected route' }), { status: 404 });
    });

    // 非法 --mode 在发请求前拒绝
    await expect(
      runCommand(['workflow', 'material-pdf', 'generate', '--workflow', wf, '--mode', 'unknown'], client),
    ).rejects.toThrow(/--mode 须为 image 或 hybrid/);
    expect(calls).toHaveLength(0);

    const tmpParent = await mkdtemp(join(tmpdir(), 'cli-mat-export-'));
    try {
      const pdfOutDir = join(tmpParent, 'pdf-out');
      const pdfRes = await runCommand(
        ['workflow', 'material-pdf', 'generate', '--workflow', wf, '--mode', 'hybrid', '--combined', '--out-dir', pdfOutDir],
        client,
      );
      expect(pdfRes.outcome).toBe('complete');
      expect(calls[0]).toEqual({
        method: 'POST',
        path: `/api/workflows/${wf}/material-pdf`,
        body: { mode: 'hybrid', combined: true },
      });
      expect(calls[1]?.path).toBe(`/api/workflows/${wf}/material-export-file?filename=${encodeURIComponent('案卷材料.pdf')}`);
      expect((await readFile(join(pdfOutDir, '案卷材料.pdf'))).subarray(0, 5).toString('utf8')).toBe('%PDF-');

      // 省略 --mode 时默认仍走单文件不分册 hybrid 契约
      const defaultPdfRes = await runCommand(['workflow', 'material-pdf', 'generate', '--workflow', wf], client);
      expect(defaultPdfRes.outcome).toBe('complete');
      expect(defaultPdfRes.data.mode).toBe('hybrid');
      expect(defaultPdfRes.data.artifacts[0].filename).toBe('案卷材料.pdf');

      // 已存在目录禁止覆盖
      await expect(
        runCommand(['workflow', 'material-pdf', 'generate', '--workflow', wf, '--out-dir', pdfOutDir], client),
      ).rejects.toThrow(/输出目录必须不存在/);

      const docxOutDir = join(tmpParent, 'docx-out');
      const docxRes = await runCommand(
        ['workflow', 'material-docx', 'generate', '--workflow', wf, '--combined', '--out-dir', docxOutDir],
        client,
      );
      expect(docxRes.outcome).toBe('complete');
      expect(docxRes.data.exported_files).toHaveLength(1);
      expect(docxRes.data.artifacts[0].office.revision).toBe(2);
    } finally {
      await rm(tmpParent, { recursive: true, force: true });
    }
  });

  test('workflow ids、workflow authoring recover-draft 与 library name-revision 完整对齐服务端 HTTP 契约', async () => {
    const proj = '11111111-1111-4111-8111-111111111111';
    const wf = '22222222-2222-4222-8222-222222222222';
    const att = '33333333-3333-4333-8333-333333333333';
    const red = '44444444-4444-4444-8444-444444444444';
    const calls: Array<{ method: string; path: string; body?: any }> = [];
    const client = new ApiClient('http://127.0.0.1:3700', async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: `${url.pathname}${url.search}`, body });
      return Response.json({ ok: true });
    });

    await expect(
      runCommand(['workflow', 'ids', '--project', proj, '--kind', 'invalid'], client),
    ).rejects.toThrow(/--kind 须为/);
    await expect(
      runCommand(['workflow', 'authoring', 'recover-draft', '--workflow', wf, '--attempt', att], client),
    ).rejects.toThrow(/须且只能指定 --inspect 或 --file/);

    await runCommand(['workflow', 'ids', '--project', proj, '--kind', 'question', '--page', '2', '--page-size', '200'], client);
    await runCommand(['workflow', 'authoring', 'recover-draft', '--workflow', wf, '--attempt', att, '--inspect'], client);

    const tmpDir = await mkdtemp(join(tmpdir(), 'cli-sync-test-'));
    try {
      const draftPath = join(tmpDir, 'recover.json');
      const reviewPath = join(tmpDir, 'review.json');
      const applyPath = join(tmpDir, 'apply.json');
      const recovery = {
        expected_input_digest: 'd1', reason: '补入标答分件',
        draft: { question: 'q', reference_answer: '核定结果\n\n复核回单', reference_files: [
          { name: '意见.docx', paragraphs: [1], pdf: false,
            internal_review:{track_changes:true,comments:[{paragraph:1,note_paragraph:2}]} },
        ] },
      };
      await writeFile(draftPath, JSON.stringify(recovery));
      await writeFile(reviewPath, JSON.stringify({ project_id: proj, redaction_id: red, candidates: [] }));
      await writeFile(applyPath, JSON.stringify({ project_id: proj, request_key: wf, review_call_id: 'c1', preview_digest: 'p1', reason: 'ok' }));

      await runCommand(['workflow', 'authoring', 'recover-draft', '--workflow', wf, '--attempt', att, '--file', draftPath], client);
      await runCommand(['library', 'name-revision', 'source', '--redaction', red, '--project', proj], client);
      await runCommand(['library', 'name-revision', 'review', '--file', reviewPath], client);
      await runCommand(['library', 'name-revision', 'preview', '--redaction', red, '--project', proj, '--review-call-id', 'call-01'], client);
      await runCommand(['library', 'name-revision', 'apply', '--redaction', red, '--file', applyPath], client);

      expect(calls).toEqual([
        { method: 'GET', path: `/api/projects/${proj}/workflow-ids?kind=question&page=2&page_size=200`, body: undefined },
        { method: 'GET', path: `/api/workflows/${wf}/authoring-results/${att}/recover-draft`, body: undefined },
        { method: 'POST', path: `/api/workflows/${wf}/authoring-results/${att}/recover-draft`, body: recovery },
        { method: 'GET', path: `/api/material-library/redactions/${red}/name-revision-source?project_id=${proj}`, body: undefined },
        { method: 'POST', path: '/api/material-library/name-revisions/review-mappings', body: { project_id: proj, redaction_id: red, candidates: [] } },
        { method: 'POST', path: `/api/material-library/redactions/${red}/name-revisions/preview`, body: { project_id: proj, review_call_id: 'call-01' } },
        { method: 'POST', path: `/api/material-library/redactions/${red}/name-revisions/apply`, body: { project_id: proj, request_key: wf, review_call_id: 'c1', preview_digest: 'p1', reason: 'ok' } },
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

test('材料批次预览 CLI 使用共用HTTP契约且不自动启动', async () => {
  const dir=await mkdtemp(join(tmpdir(),'material-batch-preview-'));
  try {
    const body={id:attempt,kind:'prepare',package_ids:[question],source:'original'};
    const path=join(dir,'request.json'); await writeFile(path,JSON.stringify(body));
    const {client,calls}=fixture(()=>({id:attempt,manifest:null,items:[],counts:{ready:0,skipped:1}}));
    const result=await runCommand(['library','batch','preview','--file',path],client);
    expect(result.data.id).toBe(attempt); expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe('/api/material-library/batches/preview');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual(body);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('材料预览清单独占导出且已有文件不覆盖', async () => {
  const dir=await mkdtemp(join(tmpdir(),'material-manifest-export-'));
  try {
    const path=join(dir,'request.json'), output=join(dir,'manifest.json');
    await writeFile(path,JSON.stringify({id:attempt,kind:'extract',package_ids:[question]}));
    const manifest={version:1,id:attempt,tasks:[]};
    const {client,calls}=fixture(()=>({id:attempt,manifest}));
    const args=['library','batch','preview','--file',path,'--manifest-out',output];
    await runCommand(args,client);
    expect(JSON.parse(await readFile(output,'utf8'))).toEqual(manifest);
    await expect(runCommand(args,client)).rejects.toThrow();
    expect(JSON.parse(await readFile(output,'utf8'))).toEqual(manifest);
    expect(calls.every(call=>call.url.pathname==='/api/material-library/batches/preview')).toBe(true);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('dispatch pipeline 区分 ALE专家出题默认直出、单模摸底与双模反馈', async () => {
  const wfFresh = '00000000-0000-4000-8000-000000000501';
  const batchId = '00000000-0000-4000-8000-000000000599';
  let authoringStatus = 'succeeded';
  let submitted: any = null;
  const client = new ApiClient(undefined, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === `/api/projects/${project}/custom-steps`) {
      return Response.json({ error: 'Not Found' }, { status: 404 });
    }
    if (url.pathname === `/api/projects/${project}`) {
      return Response.json({
        project: { id: project, name: 'ALE专家出题 - 第一期', parent_name: 'ALE专家出题' },
      });
    }
    if (url.pathname === `/api/projects/${project}/questions`) {
      return Response.json({
        project_id: project,
        page: 1,
        has_more: false,
        workflows: [
          { id: wfFresh, title: '专家众包首题', authoring_status: authoringStatus, publication_status: 'not_started' },
        ],
      });
    }
    if (url.pathname === `/api/workflows/${wfFresh}/custom-steps`) {
      return Response.json({ steps: [] });
    }
    if (url.pathname === '/api/dispatch-batches' && init?.method === 'POST') {
      submitted = JSON.parse(String(init.body));
      return Response.json({ id: batchId, state: 'active' });
    }
    return Response.json({});
  });

  const res = await runCommand(['dispatch', 'pipeline', '--project', project, '--all'], client);
  const observe = async (flags: string[]) => (await runCommand(['dispatch','pipeline','--project',project,'--ids',wfFresh,
    '--feedback-max-question-mean','40','--dry-run',...flags], client)).data.manifest as any;
  const resume = await observe(['--from','post-author']);
  validateManifest(resume);
  expect(resume.tasks.find((t: any) => t.id.endsWith('-cal')).input.options).toEqual({feedback_max_question_mean:40});
  expect(resume.tasks.find((t: any) => t.id.endsWith('-cal')).input.preset).toBe('formal_platform_3slots');
  expect(resume.tasks.find((t: any) => t.id.endsWith('-cal')).input.max_parallel_subruns).toBe(2);
  const pilot = await runCommand([
    'dispatch', 'pipeline', '--project', project, '--ids', wfFresh,
    '--preset', 'pilot_platform_2slots', '--dry-run',
  ], client);
  const pilotManifest = pilot.data.manifest as any;
  validateManifest(pilotManifest);
  expect(pilotManifest.tasks.find((t: any) => t.id.endsWith('-cal')).input).toMatchObject({
    step_key: 'ale_expert_platform_eval', preset: 'pilot_platform_2slots', max_parallel_subruns: 1,
  });
  expect(resume.tasks.find((t: any) => t.id.endsWith('-gate')).input.options).toBeUndefined();
  authoringStatus = 'failed';
  const main = await observe(['--from','auto','--skip-repair-evaluation']);
  validateManifest(main);
  expect(main.tasks.find((t: any) => t.type==='author').input.skip_repair_evaluation).toBe(true);
  expect(main.tasks.find((t: any) => t.id.endsWith('-cal')).input.options).toEqual({feedback_max_question_mean:40});
  expect(res.outcome).toBe('complete');
  validateManifest(submitted);
  expect(submitted.tasks).toEqual([
    {
      id: 'q01-gate',
      type: 'custom_step',
      weight: 1,
      expected_minutes: 2,
      input: { project_id: project, workflow_id: wfFresh, step_key: 'ale_expert_package_gate' },
    },
    {
      id: 'q01-archive',
      type: 'deliver',
      weight: 1,
      expected_minutes: 1,
      input: { project_id: project, step_from: 'q01-gate', mode: 'archive' },
    },
  ]);

  // 验证 --from auto 结合活动尝试识别新建未启动的 waiting 题目并入队四段式流水线，同时跳过真正在途 waiting 题目
  const wfUnstartedWaiting = '00000000-0000-4000-8000-000000000502';
  const wfActiveWaiting = '00000000-0000-4000-8000-000000000503';
  let autoSubmitted: any = null;
  const autoClient = new ApiClient(undefined, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === `/api/projects/${project}/custom-steps`) {
      return Response.json({ error: 'Not Found' }, { status: 404 });
    }
    if (url.pathname === `/api/projects/${project}`) {
      return Response.json({
        project: { id: project, name: 'ALE专家出题 - 第一期', parent_name: 'ALE专家出题' },
      });
    }
    if (url.pathname === `/api/projects/${project}/questions`) {
      return Response.json({
        project_id: project,
        page: 1,
        has_more: false,
        workflows: [
          { id: wfUnstartedWaiting, title: '新建未启动题', authoring_status: 'waiting', publication_status: 'waiting' },
          { id: wfActiveWaiting, title: '排队出题中', authoring_status: 'waiting', publication_status: 'waiting' },
        ],
      });
    }
    if (url.pathname === `/api/workflows/${wfUnstartedWaiting}`) {
      return Response.json({ attempts: [] });
    }
    if (url.pathname === `/api/workflows/${wfActiveWaiting}`) {
      return Response.json({ attempts: [{ ordinal: 4, status: 'queued' }] });
    }
    if (url.pathname === '/api/dispatch-batches' && init?.method === 'POST') {
      autoSubmitted = JSON.parse(String(init.body));
      return Response.json({ id: batchId, state: 'active' });
    }
    return Response.json({});
  });

  const autoRes = await runCommand(['dispatch', 'pipeline', '--project', project, '--all', '--from', 'auto'], autoClient);
  expect(autoRes.outcome).toBe('complete');
  expect(autoRes.data.skipped).toEqual([
    { workflow_id: wfActiveWaiting, title: '排队出题中', reason: 'author_in_progress' },
  ]);
  validateManifest(autoSubmitted);
  expect(autoSubmitted.tasks.map((t: any) => t.id)).toEqual([
    'q01-author',
    'q01-gate',
    'q01-archive',
  ]);
});

test('ALE 草稿诊断显示本地入口并在缺工作区时拒绝执行', async () => {
  const {client,calls} = fixture(() => { throw new Error('不应访问 HTTP'); });
  const help = await runCommand(['workflow','authoring','check-ale-draft','--help'], client);
  expect(help.help).toContain('--workspace');
  await expect(runCommand(['workflow','authoring','check-ale-draft'], client)).rejects.toThrow('缺少 --workspace');
  expect(calls).toHaveLength(0);
});

test('question list 与 result list 支持 --q 与 --field 并校验非法字段', async () => {
  const {client,calls} = fixture((url) => url.pathname.endsWith('/questions') ? {workflows:[],page:1,has_more:false} : {items:[],has_more:false});
  await runCommand(['question','list','--project',project,'--q','韩青慷','--field','task_name'], client);
  expect(calls[0].url.pathname).toBe(`/api/projects/${project}/questions`);
  expect(calls[0].url.searchParams.get('q')).toBe('韩青慷');
  expect(calls[0].url.searchParams.get('field')).toBe('task_name');

  await runCommand(['result','list','--q','五万元','--field','rubric'], client);
  expect(calls[1].url.pathname).toBe('/api/results');
  expect(calls[1].url.searchParams.get('q')).toBe('五万元');
  expect(calls[1].url.searchParams.get('field')).toBe('rubric');

  await expect(runCommand(['result','list','--q','test','--field','bad'], client)).rejects.toThrow('--field 须为');
  await expect(runCommand(['question','list','--project',project,'--q','test','--field','bad'], client)).rejects.toThrow('--field 须为');
});

test('library import 与 library package list 支持批次、分级与画像参数', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lib-meta-'));
  const manifest = join(root, 'manifest.json');
  const src = join(root, 'a.txt');
  const profile = join(root, 'profile.json');
  const {client, calls} = fixture(() => ({id:'job-1',status:'queued',items:[],total_count:0}));
  try {
    await writeFile(src, '案件材料正文');
    await writeFile(manifest, JSON.stringify({files:[{path:'a.txt'}]}));
    await writeFile(profile, JSON.stringify({domain:'民间借贷',source_quality:'unreviewed'}));
    await runCommand(['library','import','--name','测试包','--request-key',project,'--manifest',manifest,'--source-batch','wx-b1','--material-grade','L4','--description','首批材料','--tags','wx,civil','--profile-file',profile], client);
    const body = calls[0].init!.body as FormData;
    expect(body.get('source_batch')).toBe('wx-b1');
    expect(body.get('material_grade')).toBe('L4');
    expect(body.get('description')).toBe('首批材料');
    expect(JSON.parse(String(body.get('tags')))).toEqual(['wx','civil']);
    expect(JSON.parse(String(body.get('package_profile')))).toEqual({domain:'民间借贷',source_quality:'unreviewed'});

    await runCommand(['library','package','list','--source-batch','wx-b1','--material-grade','ungraded','--domain','民间借贷'], client);
    expect(calls[1].url.searchParams.get('source_batch')).toBe('wx-b1');
    expect(calls[1].url.searchParams.get('material_grade')).toBe('ungraded');
    expect(calls[1].url.searchParams.get('domain')).toBe('民间借贷');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('library purify 支持本地文件/目录、--redaction、--project 分页及冲突参数拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lib-purify-'));
  const singleIn = join(root, 'single.md');
  const singleOut = join(root, 'single-clean.md');
  const dirIn = join(root, 'dir-in');
  const dirOut = join(root, 'dir-out');
  const r1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const r2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  try {
    await writeFile(singleIn, '[code]\n[Code Image]\n(No text to output)\n正文金额 100 元\n[/code]\n```json\n{"k":1}\n```');
    // (a) 本地单文件干跑与 --out 独占写入
    const dry = await runCommand(['library','purify','--in',singleIn,'--strip-all-fences']);
    expect(dry.outcome).toBe('complete');
    expect(dry.data.mode).toBe('local_file');
    expect(dry.data.changed_items).toBe(1);
    expect(dry.data.total_edits).toBeGreaterThanOrEqual(6);

    const written = await runCommand(['library','purify','--in',singleIn,'--out',singleOut,'--strip-all-fences']);
    expect(written.data.exported_path).toBe(singleOut);
    const cleanedSingle = await readFile(singleOut, 'utf8');
    expect(cleanedSingle).toContain('正文金额 100 元');
    expect(cleanedSingle).toContain('{"k":1}');
    expect(cleanedSingle).not.toContain('[code]');
    expect(cleanedSingle).not.toContain('Code Image');
    expect(cleanedSingle).not.toContain('No text to output');
    expect(cleanedSingle).not.toContain('```json');
    await expect(runCommand(['library','purify','--in',singleIn,'--out',singleOut])).rejects.toThrow('已存在');

    // (b) 本地目录 --in + --out-dir + purify-report.json
    await mkdir(join(dirIn, 'sub'), {recursive: true});
    await writeFile(join(dirIn, 'a.txt'), '[Illegible Handwriting]\n干净正文');
    await writeFile(join(dirIn, 'sub', 'b.md'), '无需改动的中文正文');
    const dirRes = await runCommand(['library','purify','--in',dirIn,'--out-dir',dirOut]);
    expect(dirRes.data.mode).toBe('local_dir');
    expect(dirRes.data.total_items).toBe(2);
    expect(dirRes.data.changed_items).toBe(1);
    expect(await readFile(join(dirOut, 'a.txt'), 'utf8')).toBe('\n干净正文');
    expect(await readFile(join(dirOut, 'sub', 'b.md'), 'utf8')).toBe('无需改动的中文正文');
    const reportJson = JSON.parse(await readFile(join(dirOut, 'purify-report.json'), 'utf8'));
    expect(reportJson.total_items).toBe(2);

    // (c) --redaction 单包与 (d) --project 分页批量 + --limit
    const {client, calls} = fixture((url) => {
      if (url.pathname.endsWith('/loaded-materials')) {
        const page = Number(url.searchParams.get('page'));
        if (page === 1) return {items:[{selected_redaction_id:r1,package_name:'包一'},{selected_redaction_id:r1,package_name:'重复包一'}],has_more:true};
        return {items:[{selected_redaction_id:r2,package_name:'包二'}],has_more:false};
      }
      if (url.pathname.includes(r1)) return {package_name:'包一',markdown:'[No legible text]\n保留正文一'};
      return {package_name:'包二',markdown:'[Empty String]\n保留正文二'};
    });
    const redRes = await runCommand(['library','purify','--redaction',r1], client);
    expect(redRes.data.mode).toBe('redaction');
    expect(redRes.data.changed_items).toBe(1);
    expect(redRes.data.items[0].name).toBe('包一');

    // (c2) 旧版 /preview 未返回 package_name 时，回退查询 /packages/:id 获取包名
    const pkgId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const {client: fallbackClient} = fixture((url) => {
      if (url.pathname.includes('/packages/' + pkgId)) return {id:pkgId,name:'回退真实包名'};
      return {id:r1,package_id:pkgId,markdown:'[No legible text]\n正文'};
    });
    const redFallbackRes = await runCommand(['library','purify','--redaction',r1], fallbackClient);
    expect(redFallbackRes.data.items[0].name).toBe('回退真实包名');

    const projOut = join(root, 'proj-out');
    const projRes = await runCommand(['library','purify','--project',project,'--limit','2','--out-dir',projOut], client);
    expect(projRes.data.mode).toBe('project');
    expect(projRes.data.total_items).toBe(2);
    expect(projRes.data.changed_items).toBe(2);
    expect(calls.some(c => c.url.searchParams.get('page') === '2')).toBe(true);
    expect(await readFile(join(projOut, '001-包一.md'), 'utf8')).toBe('\n保留正文一');
    expect(await readFile(join(projOut, '002-包二.md'), 'utf8')).toBe('\n保留正文二');

    // (e) 参数冲突/缺失拒绝
    await expect(runCommand(['library','purify'], client)).rejects.toThrow('必须且只能指定');
    await expect(runCommand(['library','purify','--in',singleIn,'--redaction',r1], client)).rejects.toThrow('必须且只能指定');
    await expect(runCommand(['library','purify','--in',dirIn,'--out',singleOut], client)).rejects.toThrow('不能使用 --out');
    await expect(runCommand(['library','purify','--in',singleIn,'--out',singleOut,'--out-dir',join(root,'x')], client)).rejects.toThrow('不能同时使用');
    await expect(runCommand(['library','purify','--project',project,'--limit','0'], client)).rejects.toThrow('正整数');

    // (f) 缺少 markdown 字段须显式报错，原文期次返回 note 提示
    const {client: badClient} = fixture(() => ({package_name:'异常包'}));
    await expect(runCommand(['library','purify','--redaction',r1], badClient)).rejects.toThrow('markdown');
    const {client: origClient} = fixture(() => ({items:[{selected_redaction_id:null,package_name:'原文包'}],has_more:false}));
    const origRes = await runCommand(['library','purify','--project',project], origClient);
    expect(origRes.data.total_items).toBe(0);
    expect(origRes.data.note).toContain('原文');

    // (g) --package 自动定位当前版本最新可用脱敏版，支持干跑与 --out，无脱敏版时显式报错
    const pkgNoRed = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const pkgEmoji = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const revCur = '11111111-1111-4111-8111-111111111111';
    const emojiName = '案卷'.repeat(39) + '😀😀结尾';
    const {client: pkgClient} = fixture((url) => {
      if (url.pathname === `/api/material-library/packages/${pkgId}`) return {id:pkgId,name:'单包真实名',source_batch:'batch-a',current_revision_id:revCur};
      if (url.pathname === `/api/material-library/packages/${pkgId}/revisions`) return {items:[{id:'old-rev',redactions:[{id:r2,usable_for_question:true}]},{id:revCur,redactions:[{id:r1,usable_for_question:true}]}]};
      if (url.pathname === `/api/material-library/packages/${pkgNoRed}`) return {id:pkgNoRed,name:'无脱敏包',current_revision_id:revCur};
      if (url.pathname === `/api/material-library/packages/${pkgNoRed}/revisions`) return {items:[{id:revCur,redactions:[]}]};
      if (url.pathname === `/api/material-library/packages/${pkgEmoji}`) return {id:pkgEmoji,name:emojiName,current_revision_id:revCur};
      if (url.pathname === `/api/material-library/packages/${pkgEmoji}/revisions`) return {items:[{id:revCur,redactions:[{id:r1,usable_for_question:true}]}]};
      if (url.pathname.includes(r1)) return {id:r1,markdown:'[Illegible]\n单包正文'};
      if (url.pathname.includes(r2)) return {id:r2,markdown:'旧版正文'};
      return {items:[]};
    });
    const pkgDry = await runCommand(['library','purify','--package',pkgId], pkgClient);
    expect(pkgDry.data.mode).toBe('package');
    expect(pkgDry.data.items[0].id).toBe(r1);
    expect(pkgDry.data.items[0].package_id).toBe(pkgId);
    expect(pkgDry.data.items[0].source_batch).toBe('batch-a');
    expect(pkgDry.data.items[0].name).toBe('单包真实名');
    const pkgOut = join(root, 'pkg-clean.md');
    await runCommand(['library','purify','--package',pkgId,'--out',pkgOut], pkgClient);
    expect(await readFile(pkgOut, 'utf8')).toBe('\n单包正文');
    await expect(runCommand(['library','purify','--package',pkgNoRed], pkgClient)).rejects.toThrow('暂无可用脱敏版本');
    // safeStem 代理对安全截断
    const emojiDir = join(root, 'emoji-out');
    const emojiRes = await runCommand(['library','purify','--package',pkgEmoji,'--out-dir',emojiDir], pkgClient);
    const outBase = emojiRes.data.items[0].output_file as string;
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(outBase)).toBe(false);

    // (h) --source-batch 与 --all --q --limit 批量分页，无脱敏包计入 skipped_count 并导出编号 .md + purify-report.json
    const batchCalls: URL[] = [];
    const {client: batchClient} = fixture((url) => {
      batchCalls.push(url);
      if (url.pathname === '/api/material-library/packages') {
        expect(url.searchParams.get('ready_only')).toBe('true');
        return {
          items:[
            {id:pkgId,name:'批次包一',source_batch:'batch-x',current_revision_id:revCur},
            {id:pkgNoRed,name:'跳过无脱敏',source_batch:'batch-x',current_revision_id:revCur},
          ],
          page:1,
          page_size:200,
          total_count:2,
        };
      }
      if (url.pathname === `/api/material-library/packages/${pkgId}/revisions`) return {items:[{id:revCur,redactions:[{id:r1,usable_for_question:true}]}]};
      if (url.pathname === `/api/material-library/packages/${pkgNoRed}/revisions`) return {items:[{id:revCur,redactions:[]}]};
      if (url.pathname.includes(r1)) return {id:r1,markdown:'[No legible text]\n批次正文'};
      return {};
    });
    const batchOut = join(root, 'batch-out');
    const batchRes = await runCommand(['library','purify','--source-batch','batch-x','--q','批次','--limit','5','--out-dir',batchOut], batchClient);
    expect(batchRes.data.mode).toBe('library');
    expect(batchRes.data.total_items).toBe(1);
    expect(batchRes.data.skipped_count).toBe(1);
    expect(batchCalls[0]!.searchParams.get('source_batch')).toBe('batch-x');
    expect(batchCalls[0]!.searchParams.get('q')).toBe('批次');
    expect(await readFile(join(batchOut, '001-批次包一.md'), 'utf8')).toBe('\n批次正文');
    const batchReport = JSON.parse(await readFile(join(batchOut, 'purify-report.json'), 'utf8'));
    expect(batchReport.skipped_count).toBe(1);

    const allDry = await runCommand(['library','purify','--all','--limit','2'], batchClient);
    expect(allDry.data.mode).toBe('library');
    expect(allDry.data.total_items).toBe(1);

    // (i) 新增参数互斥与校验
    await expect(runCommand(['library','purify','--in',singleIn,'--all'], batchClient)).rejects.toThrow('必须且只能指定');
    await expect(runCommand(['library','purify','--package',pkgId,'--redaction',r1], batchClient)).rejects.toThrow('必须且只能指定');
    await expect(runCommand(['library','purify','--redaction',r1,'--q','x'], batchClient)).rejects.toThrow('--q 仅可与');
    await expect(runCommand(['library','purify','--source-batch','  '], batchClient)).rejects.toThrow('缺少 --source-batch');
    await expect(runCommand(['library','purify','--all','--out',singleOut], batchClient)).rejects.toThrow('不能使用 --out');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

describe('交付私有作者与无界面 Office',()=>{
  test('作者按题绑定、台账复用、批量冲突原子回退，不触发 HTTP',async()=>{
    const root=await mkdtemp(join(tmpdir(),'authors-'));
    const {client,calls}=fixture(()=>{throw new Error('unexpected HTTP');});
    const invoke=(op:string,...args:string[])=>runCommand(['feishu',op,'--office-dir',join(root,'store'),...args],client);
    try{
      await expect(invoke('author-set','--doubao','--workflow',question,'--author','测试甲')).rejects.toThrow('互斥');
      await expect(invoke('author-show','--doubao','--workflow',question)).rejects.toThrow('互斥');
      const batch=join(root,'batch.json');
      await writeFile(batch,JSON.stringify({records:[{qid:'T1',exec_new_workflow_id:question,
        static:{出题人_真实姓名:'测试甲',飞书账号:'test-one'}}]}));
      const saved=await invoke('author-set','--ledger',batch,'--ids','T1');
      expect(saved.data[0]).toMatchObject({author:'测试甲',account:'test-one',version:1});
      const edited=await invoke('author-set','--qid','T1','--reviewer','测试乙');
      expect(edited.data[0]).toMatchObject({author:'测试甲',reviewer:'测试乙',version:2});
      await writeFile(batch,JSON.stringify({bindings:[{workflow:question,author:'测试丙'},
        {workflow:second,author:'测试丁',expected_version:4}]}));
      await expect(invoke('author-set','--file',batch)).rejects.toThrow('版本');
      expect((await invoke('author-show','--qid','T1')).data[0].version).toBe(2);
      await invoke('author-set','--ids',[question,second].join(','),'--author','测试丙');
      const rows=(await invoke('author-show','--ids',[question,second].join(','))).data;
      expect(rows.map((row:any)=>row.version)).toEqual([3,1]);
      expect(rows[0].account).toBeUndefined();
      expect(calls).toEqual([]);
    }finally{await rm(root,{recursive:true,force:true});}
  });

  test('逐件属性绑定作者，程序批注与改稿分开记录，缺项、冒填及原作者冲突不交付',async()=>{
    expect((await runCommand(['feishu','office-process','--help'])).help).toContain('processing_session');
    expect((await runCommand(['feishu','local-review','--help'])).help).toContain('私有审改稿');
    const root=await mkdtemp(join(tmpdir(),'office-properties-'));
    const {client,calls}=fixture(()=>{throw new Error('unexpected HTTP');});
    const answer=join(root,'answer'),plan=join(root,'plan.json'),store=join(root,'store');
    const invoke=(op:string,...args:string[])=>runCommand(['feishu',op,'--workflow',question,'--office-dir',store,...args],client);
    const run=(dest:string,source=answer)=>invoke('office-process','--office-plan',plan,'--answer-dir',source,'--out-dir',join(root,dest));
    try{
      await mkdir(answer);
      const doc=await buildDocx('待核');
      const sheet=buildXlsx([{name:'账',columns:['金额','两倍'],rows:[{金额:2,两倍:{formula:'A2*2',cached_value:4}}]}]);
      const properties={title:'核对说明',subject:'核对',description:'核对演示金额',author:'binding'};
      const word={sha256:sha256Hex(doc),properties,edits:[{old:'待核',new:'待复核'}],
        comments:[{anchor:'待复核',text:'回查凭证'}]};
      const excel={sha256:sha256Hex(sheet),properties:{...properties,title:'核对工作表'}};
      const valid={'answers/说明.docx':word,'answers/表.xlsx':excel};
      await Promise.all([writeFile(join(answer,'说明.docx'),doc),writeFile(join(answer,'表.xlsx'),sheet),
        writeFile(plan,JSON.stringify(valid))]);
      await expect(run('unbound')).rejects.toThrow('绑定');
      await invoke('author-set','--author','样件甲');
      await writeFile(plan,JSON.stringify({'answers/说明.docx':word}));
      await expect(run('missing')).rejects.toThrow('缺少分件属性');
      await writeFile(plan,JSON.stringify({...valid,'answers/表.xlsx':{...excel,properties:{...properties,revision:3}}}));
      await expect(run('invented')).rejects.toThrow('逐件提供');
      const declared={evidence:'TEST',created:'2020-02-01T10:00+08:00',editing_minutes:0};
      await writeFile(plan,JSON.stringify({...valid,'answers/说明.docx':{...word,
        source_record:{...declared,modified:'2020-02-01T01:00Z'}}}));
      await expect(run('inverted')).rejects.toThrow('晚于');
      await writeFile(plan,JSON.stringify(valid));
      const {data}=await run('result');
      const report=JSON.parse(await readFile(data.receipt,'utf8'));
      const saved=join(root,'result','answers');
      const savedDoc=await readFile(join(saved,'说明.docx'));
      const savedSheet=await readFile(join(saved,'表.xlsx'));
      for(const bytes of [savedDoc,savedSheet]){
        const core=listZipEntries(bytes).get('docProps/core.xml')!().toString();
        expect(core).toContain('<dc:creator>样件甲</dc:creator>');
        expect(core).toContain('<cp:lastModifiedBy>样件甲</cp:lastModifiedBy>');
        expect(core).not.toContain('ai-distill 文档处理程序');
        expect(core).toContain('核对演示金额');
        const rev=Number(core.match(/<cp:revision>(\d+)<\/cp:revision>/)?.[1]);
        expect(rev).toBeGreaterThanOrEqual(2);
        expect(rev).toBeLessThanOrEqual(12);
        const created=Date.parse(core.match(/<dcterms:created[^>]*>([^<]+)<\/dcterms:created>/)?.[1]??'');
        const modified=Date.parse(core.match(/<dcterms:modified[^>]*>([^<]+)<\/dcterms:modified>/)?.[1]??'');
        expect(Number.isFinite(created)&&Number.isFinite(modified)&&created<modified).toBe(true);
        const app=listZipEntries(bytes).get('docProps/app.xml')!().toString();
        const totalTime=Number(app.match(/<TotalTime>(\d+)<\/TotalTime>/)?.[1]);
        expect(totalTime).toBeGreaterThanOrEqual(18);
        expect(totalTime).toBeLessThanOrEqual(165);
        expect(modified-created).toBeGreaterThanOrEqual(totalTime*60*1000);
      }
      const note=listZipEntries(savedDoc).get('word/comments.xml')!().toString();
      expect(note).toContain('回查凭证');
      expect(note).toContain('w:author="样件甲"');
      expect(note).not.toContain('ai-distill 文档处理程序');
      const changed=report.documents.find((d:any)=>d.file==='answers/说明.docx');
      const diff=listZipEntries(await readFile(changed.comparison)).get('word/document.xml')!().toString();
      expect(diff).toContain('w:delText');
      expect(diff).toContain('w:ins');
      expect(diff).toContain('系统版本比较');
      const review=listZipEntries(await readFile(changed.tracked_copy));
      const tracked=review.get('word/document.xml')!().toString();
      expect(tracked).toContain('<w:del ');
      expect(tracked).toContain('<w:delText>待核</w:delText>');
      expect(tracked).toContain('<w:ins ');
      expect(tracked).toContain('<w:t>待复核</w:t>');
      expect(tracked).toContain('w:author="ai-distill 文档处理程序"');
      const session=changed.processing_session;
      expect(session.processor).toBe('ai-distill 文档处理程序');
      expect(session.revisions.map((r:any)=>r.kind)).toEqual(['del','ins']);
      for(const change of session.revisions){
        expect(tracked).toContain(`<w:${change.kind} w:id="${change.id}"`);
        expect(tracked).toContain(`w:date="${change.date}"`);
      }
      const sheetSession=report.documents.find((d:any)=>d.file==='answers/表.xlsx').processing_session;
      expect(sheetSession.id).toBe(session.id);
      expect(sheetSession.revisions).toEqual([]);
      expect(review.get('word/comments.xml')!().toString()).toContain('回查凭证');
      expect(listZipEntries(savedDoc).get('word/document.xml')!().toString()).not.toContain('<w:delText');
      expect(await readdir(saved)).toHaveLength(2);
      expect((await run('repeat')).data.reused).toBe(2);
      await writeFile(plan,JSON.stringify({...valid,'answers/说明.docx':{...word,source_record:declared}}));
      const annotated=(await run('record')).data;
      expect(annotated.reused).toBe(2);
      const evidence=JSON.parse(await readFile(annotated.receipt,'utf8'));
      expect(evidence.declared_sources['answers/说明.docx']).toEqual(declared);
      expect(evidence.files).toEqual(report.files);
      expect(evidence.documents.find((d:any)=>d.file===changed.file).processing_session).toEqual(session);
      expect(evidence.processing_ms).toBeGreaterThanOrEqual(0);
      await invoke('author-set','--author','样件乙');
      await writeFile(plan,JSON.stringify({'answers/说明.docx':{properties,sha256:sha256Hex(savedDoc)},
        'answers/表.xlsx':{properties,sha256:sha256Hex(savedSheet)}}));
      await expect(run('conflict',saved)).rejects.toThrow('原作者');
      await writeFile(changed.tracked_copy,'changed');
      await invoke('author-set','--author','样件甲');
      await writeFile(plan,JSON.stringify(valid));
      await expect(run('damaged')).rejects.toThrow('缓存摘要不符');
      expect(calls).toEqual([]);
    }finally{await rm(root,{recursive:true,force:true});}
  },120000);
  test('仅验证时保留带批注和修订设置的原稿及已正确计算的工作簿',async()=>{
    const root=await mkdtemp(join(tmpdir(),'office-retain-'));
    const {client,calls}=fixture(()=>{throw new Error('unexpected HTTP');});
    const answer=join(root,'answer'),out=join(root,'out');
    try{
      await mkdir(answer);
      const doc=await buildDocx({
        format:'redacted-structure-v1',
        pages:[{page:1,blocks:[{id:'p1',kind:'paragraph',text:'核对交付'}]}],
        review:{trackChanges:true,comments:[{blockIndex:0,text:'复核'}]},
      },{attachment:{name:'标答.docx',role:'标准答案-附件'}});
      const sheet=buildXlsx([{name:'核算',columns:['数值','结果'],rows:[
        {数值:2,结果:{formula:'A2*3',cached_value:6}},
      ]}]);
      await Promise.all([writeFile(join(answer,'标答.docx'),doc),writeFile(join(answer,'核算.xlsx'),sheet)]);
      const {data}=await runCommand(['feishu','office-process','--workflow',question,
        '--office-dir',join(root,'store'),'--answer-dir',answer,'--out-dir',out],client);
      expect(data).toMatchObject({processed:2,retained:2,reused:0});
      const report=JSON.parse(await readFile(data.receipt,'utf8'));
      expect(report.documents).toContainEqual(expect.objectContaining({track_changes:true,retained:true}));
      expect(report.documents).toContainEqual(expect.objectContaining({formulas:1,recalculated_changes:[]}));
      expect(sha256Hex(await readFile(join(out,'answers','标答.docx')))).toBe(sha256Hex(doc));
      expect(sha256Hex(await readFile(join(out,'answers','核算.xlsx')))).toBe(sha256Hex(sheet));
      expect(calls).toEqual([]);
    }finally{await rm(root,{recursive:true,force:true});}
  },120000);
  test('题包定稿后按题署名，汇总缺项，重绑后保留案卷',async()=>{
    const root=await mkdtemp(join(tmpdir(),'office-bound-'));
    const {client,calls}=fixture(()=>{throw new Error('unexpected HTTP');});
    const input=join(root,'input'),file=join(root,'question.json');
    const invoke=(op:string,...args:string[])=>runCommand(['feishu',op,'--workflow',question,'--office-dir',join(root,'store'),...args],client);
    const pack=(name:string,...args:string[])=>invoke('local-pack','--file',file,'--attempt',attempt,'--input-dir',input,
      '--out-dir',join(root,name),'--use-bound-author',...args);
    const doc={name:'回函.docx',pdf:false,paragraphs:[1]};
    const write=(ref:object)=>writeFile(file,JSON.stringify({task_name:'核对',task_type:'法律',question:'事项',
      rubric:['核对'],reference_answer:'说明',answer_approach:'复算',reference_files:[ref]}));
    try{
      await Promise.all([mkdir(input),write(doc)]);
      const original=await buildDocx('材料');
      await writeFile(join(input,'原卷.docx'),original);
      await expect(pack('bad','--plain-text-answer')).rejects.toThrow('--render-answers');
      await expect(pack('missing','--render-answers')).rejects.toThrow('绑定标答作者；回函.docx 缺少');
      expect(await readdir(root)).not.toContain('missing');
      await write({...doc,properties:{title:'回函',subject:'核对',description:'确认金额'}});
      const plan=join(root,'plan.json');
      await writeFile(plan,JSON.stringify({'answers/回函.docx':{properties:{author:'binding'}}}));
      await expect(pack('conflict','--render-answers','--office-plan',plan)).rejects.toThrow('重复 properties');
      for(const author of ['样例甲','样例乙']){
        await invoke('author-set','--author',author);
        const result=await pack(author,'--render-answers');
        const core=listZipEntries(await readFile(join(root,author,'标答附件',doc.name))).get('docProps/core.xml')!().toString();
        expect(core).toContain(author);
        expect(core).toContain('确认金额');
        expect(await readFile(result.data.manifest,'utf8')).not.toContain(author);
        expect(sha256Hex(await readFile(join(root,author,'公开','案卷','原卷.docx')))).toBe(sha256Hex(original));
      }
      expect(calls).toEqual([]);
    }finally{await rm(root,{recursive:true,force:true});}
  },120000);
  test('真实引擎重算错误缓存、定点修改正文、生成 PDF、仅重做引用人员的附件',async()=>{
    const root=await mkdtemp(join(tmpdir(),'office-cli-'));
    const {client,calls}=fixture(()=>{throw new Error('unexpected HTTP');});
    const store=join(root,'store'),input=join(root,'input'),answer=join(root,'answer');
    const plan=join(root,'plan.json'),file=join(root,'question.json');
    const invoke=(op:string,...args:string[])=>runCommand(['feishu',op,'--workflow',question,'--office-dir',store,...args],client);
    const pack=(name:string)=>invoke('local-pack','--file',file,'--attempt',attempt,'--input-dir',input,
      '--answer-dir',answer,'--out-dir',join(root,name),'--office-plan',plan);
    try{
      const doc=await buildDocx('待填姓名');
      const workbook=buildXlsx([{name:'计划',columns:['数值','结果'],rows:[{数值:2,结果:{formula:'A2*3',cached_value:99}}]}]);
      await Promise.all([mkdir(input),mkdir(answer),writeFile(file,JSON.stringify({
        task_name:'核对',task_type:'法律',question:'核准',rubric:['核对'],reference_answer:'说明',answer_approach:'复算',
      })),writeFile(plan,JSON.stringify({'answers/说明.docx':{pdf:true,sha256:sha256Hex(doc),
        edits:[{old:'待填姓名',binding:'author'}]}}))]);
      await Promise.all([writeFile(join(input,'原始.docx'),doc),writeFile(join(answer,'说明.docx'),doc),
        writeFile(join(answer,'核算.xlsx'),workbook)]);
      await invoke('author-set','--author','测试甲');
      const first=(await pack('one')).data;
      const report=JSON.parse(await readFile(first.office.receipt,'utf8'));
      const fast=(manifest:string)=>runCommand(['feishu','local-review','--manifest',manifest,'--review-dir',join(root,'review'),
        '--metadata-only','--office-receipt',first.office.receipt],client);
      const meta=JSON.parse(await readFile((await fast(first.manifest)).data.report,'utf8'));
      expect(meta.files.find((f:any)=>f.excel).excel).toMatchObject({formulas:1,cached:1});
      expect(meta.files.find((f:any)=>f.pdf).pdf.signature_objects).toBe(0);
      expect(meta.delivery.author).toBe('测试甲');
      const edited=meta.delivery.documents.find((d:any)=>d.file==='answers/说明.docx');
      expect(edited.processing_session.revisions.map((r:any)=>r.kind)).toEqual(['del','ins']);
      expect(edited.tracked_sha256).toBe(sha256Hex(await readFile(report.documents.find((d:any)=>d.file===edited.file).tracked_copy)));
      expect(edited.modification_lag_seconds).toBe((Date.parse(edited.after.modified)-Date.parse(edited.after.created))/1000);
      expect(report.documents.find((f:any)=>f.formulas===1).recalculated_changes).toEqual([['计划','B2']]);
      const sheet=listZipEntries(await readFile(join(root,'one','标答附件','核算.xlsx'))).get('xl/worksheets/sheet1.xml')!().toString();
      expect(sheet).toContain('<v>6</v>');
      const word=listZipEntries(await readFile(join(root,'one','标答附件','说明.docx'))).get('word/document.xml')!().toString();
      expect(word).toContain('测试甲');
      expect(await readFile(first.manifest,'utf8')).not.toContain('测试甲');
      expect(sha256Hex(await readFile(join(root,'one','公开','案卷','原始.docx')))).toBe(sha256Hex(doc));
      await runCommand(['feishu','local-check','--manifest',first.manifest],client);
      expect((await pack('two')).data.office).toMatchObject({reused:2,version:first.office.version});
      await invoke('author-set','--author','测试乙');
      const last=(await pack('three')).data;
      await expect(fast(last.manifest)).rejects.toThrow('摘要不符');
      expect(last.office.reused).toBe(1);
      expect(last.office.version).not.toBe(first.office.version);
      const other=JSON.parse(await readFile(last.office.receipt,'utf8'));
      expect(other.files['answers/核算.xlsx']).toBe(report.files['answers/核算.xlsx']);
      expect(other.files['answers/说明.docx']).not.toBe(report.files['answers/说明.docx']);
      expect(other.files['answers/说明.pdf']).not.toBe(report.files['answers/说明.pdf']);
      await writeFile(join(answer,'说明.docx'),await buildDocx('另一版'));
      await expect(pack('bad')).rejects.toThrow('来源版本');
      expect(await readdir(root)).not.toContain('bad');
      expect(calls).toEqual([]);
    }finally{await rm(root,{recursive:true,force:true});}
  },120000);
});
