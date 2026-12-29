/**
 * 职责：通过 runProjectDelivery 验证豆包标答 ZIP、输入绑定、重复归档和历史缺口说明。
 * 边界：只写临时目录，核对归档结构与字节，不访问数据库或上传。
 */
import {test,expect} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,readdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {listZipEntries} from '../../../server/materials/raw-package-inspector';
import {verifyOfficeCore,savedOfficeVersion} from '../../../server/document-generation/office-evidence';
import {boundDelivery,officeDelivery,renderBoundReferences} from '../../../server/document-generation/office-delivery';
import {buildZip} from '../../../server/document-generation/xlsx';
import {parseReferenceFiles} from '../../../shared/reference-files';
import {resolveProjectDelivery,runProjectDelivery,type DeliveryInput} from '../../../server/publishing/project-delivery.ts';

const input:DeliveryInput={
 version:1,
 project_id:'315407cd-43db-49d1-8eb3-c2dff77af859',
 workflow_id:'c0524100-9256-400a-8f23-366d021296ef',
 title:'题目7',
 source_digest:'a'.repeat(64),
 delivery_digest:'c'.repeat(64),
 question_version:'saved',
 rubric_version:'saved',
 question:{task_name:'题目7已保存任务',task_type:'单轮',header:{},question:'题目7',attachment_ids:['05f43708-38e2-48d7-b38a-2173af059b38'],rubric:[{id:'1'}],answer_approach:'',reference_answer:'略'},
 acceptance:{decision:'accepted'},
 attachments:[{id:'05f43708-38e2-48d7-b38a-2173af059b38',sha256:'b'.repeat(64),name:'公开材料.docx',text:'材料原文'}],
};

test('同题跨版按件复用，内容回退也递增，竞争写入与破损包均不覆盖有效回执',async()=>{
 const root=await mkdtemp(join(tmpdir(),'doubao-lifecycle-'));
 try{
  const delivery=await resolveProjectDelivery('豆包高经济价值');
  const sourceTime=(n:number)=>new Date(Date.UTC(2025,0,n)).toISOString();
  const version=(n:number,amount:number,note:string)=>({
   authoring_finished_at:sourceTime(n),
   ...input,delivery_digest:delivery.digest,source_digest:hashText(String(n)),question_version:'q'+n,
   question:{...input.question,reference_answer:'签发条款\n\n'+note,reference_files:[
    {name:'清稿.docx',pdf:false,paragraphs:[1]},
    {name:'审查稿.docx',pdf:false,paragraphs:[1,2]},
    {name:'核算.xlsx',pdf:false,sheets:[{name:'金额',columns:['本金','合计'],rows:[[amount,{formula:'A2*2',cached_value:amount*2}]]}]},
   ]},
  });
  function hashText(value:string){return createHash('sha256').update(value).digest('hex');}
  const target=join(root,'delivery-package.json');
  async function archive(n:number,amount:number,note:string){
   await runProjectDelivery(delivery,version(n,amount,note),root);
   const receipt=JSON.parse(await readFile(target,'utf8'));
   const path=join(root,receipt.artifact_relative_path);
   const zip=listZipEntries(await readFile(path));
   const get=(name:string)=>zip.get('标准答案附件/'+name)!();
   return {path,receipt,get,versions:receipt.metadata.office_versions.map((item:any)=>item.office)};
  }
  const initial=await archive(1,100,'初稿');
  expect(initial.versions.map((v:any)=>v.source_finished_at)).toEqual([sourceTime(1),sourceTime(1),sourceTime(1)]);
  for (const name of ['清稿.docx','核算.xlsx']) {
   const parts=listZipEntries(initial.get(name));
   for(const [path,get] of parts){
    if(path.endsWith('.xml')){
     const xml=get().toString();
     expect(xml).not.toContain('来源版本完成时间');
     expect(xml).not.toContain(sourceTime(1));
    }
   }
   if(name.endsWith('.xlsx')){
    expect(parts.has('docProps/custom.xml')).toBe(false);
    expect(parts.get('[Content_Types].xml')!().toString()).not.toContain('/docProps/custom.xml');
    expect(parts.get('_rels/.rels')!().toString()).not.toContain('Target="docProps/custom.xml"');
   }
  }
  const oldParts=listZipEntries(initial.get('清稿.docx'));
  const oldCore=oldParts.get('docProps/core.xml')!();
  const oldApp=oldParts.get('docProps/app.xml')!();
  const legacy=buildZip([
   {name:'docProps/core.xml',data:oldCore},
   {name:'docProps/app.xml',data:oldApp},
   {name:'docProps/custom.xml',data:`<Properties><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="来源版本完成时间"><vt:filetime>${sourceTime(1)}</vt:filetime></property></Properties>`},
  ]);
  expect(verifyOfficeCore(legacy,initial.versions[0],2)).toBe(true);
  expect(verifyOfficeCore(legacy,{...initial.versions[0],source_finished_at:sourceTime(2)},2)).toBe(false);
  expect(verifyOfficeCore(initial.get('清稿.docx'),initial.versions[0],2)).toBe(false);
  const second=await archive(2,200,'初稿');
  expect(second.receipt.metadata.authoring_finished_at).toBe(sourceTime(2));
  expect(second.receipt.metadata.packaged_at>=second.versions[2].modified_at).toBe(true);
  expect(second.versions.map((v:any)=>v.source_finished_at)).toEqual([sourceTime(1),sourceTime(1),sourceTime(2)]);
  expect(second.get('清稿.docx')).toEqual(initial.get('清稿.docx'));
  expect(second.get('审查稿.docx')).toEqual(initial.get('审查稿.docx'));
  expect(second.versions[2]).toMatchObject({revision:initial.versions[2].revision+1,created_at:initial.versions[2].created_at});
  expect(verifyOfficeCore(second.get('核算.xlsx'),second.versions[2])).toBe(true);
  const third=await archive(3,100,'复核稿');
  expect(third.versions.map((v:any)=>v.source_finished_at)).toEqual([sourceTime(1),sourceTime(3),sourceTime(3)]);
  expect(listZipEntries(third.get('核算.xlsx')).has('docProps/custom.xml')).toBe(false);
  expect(third.get('清稿.docx')).toEqual(initial.get('清稿.docx'));
  expect(third.versions[1].revision).toBe(initial.versions[1].revision+1);
  expect(third.versions[2]).toMatchObject({revision:initial.versions[2].revision+2,content_sha256:initial.versions[2].content_sha256});
  const core=listZipEntries(third.get('核算.xlsx')).get('docProps/core.xml')!().toString();
  expect(core).toContain(`<cp:revision>${third.versions[2].revision}</cp:revision>`);
  expect(core).toContain(initial.versions[2].created_at);
  await expect(runProjectDelivery(delivery,{...version(4,999,'变更'),authoring_finished_at:'2099-01-01T00:00:00.000Z'},root)).rejects.toThrow();
  expect(JSON.parse(await readFile(target,'utf8'))).toEqual(third.receipt);
  const attempts=await Promise.allSettled([4,5].map(n=>archive(n,100,'复核稿')));
  expect(attempts.some(item=>item.status==='fulfilled')).toBe(true);
  const last=JSON.parse(await readFile(target,'utf8'));
  expect([hashText('4'),hashText('5')]).toContain(last.source_digest);
  expect(last.sha256).toBe(third.receipt.sha256);
  expect(await readdir(root)).not.toContain('.标答回执发布中');
  await writeFile(third.path,'damaged');
  await expect(archive(6,120,'更新')).rejects.toThrow();
  expect(JSON.parse(await readFile(target,'utf8'))).toEqual(last);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('审改意见按原段号进入 Word 和 Excel，改意见只更新关联件，清稿隔离',async()=>{
 const root=await mkdtemp(join(tmpdir(),'review-office-'));
 try{
  const delivery=await resolveProjectDelivery('豆包高经济价值-返修');
  expect(delivery).toEqual(await resolveProjectDelivery('豆包高经济价值'));
  const review={name:'审改.docx',pdf:false,paragraphs:[3,1],
   internal_review:{track_changes:true,comments:[{paragraph:1,note_paragraph:2}]}};
  const book={name:'明细.xlsx',pdf:false,sheets:[{name:'明细',columns:['数量','合计'],rows:[[12,{formula:'A2*2',cached_value:24}]]}],
   internal_review:{comments:[{sheet:'明细',row:2,column:2,note_paragraph:2}]}};
  const clean={name:'清稿.docx',pdf:false,paragraphs:[3,1]};
  async function publish(note:string,version:string){
   const question={...input.question,reference_answer:'签收条款\n\n'+note+'\n\n标题',reference_files:[review,book,clean]};
   await runProjectDelivery(delivery,{...input,delivery_digest:delivery.digest,source_digest:version.repeat(64),question},root);
   const receipt=JSON.parse(await readFile(join(root,'delivery-package.json'),'utf8'));
   const entries=listZipEntries(await readFile(join(root,receipt.artifact_relative_path)));
   const file=(name:string)=>entries.get('标准答案附件/'+name)!();
   return {file,versions:receipt.metadata.office_versions.map((entry:any)=>entry.office.revision)};
  }
  const first=await publish('初核','1');
  const next=await publish('核对 <原件> & 回执','2');
  expect(next.versions).toEqual([first.versions[0]+1,first.versions[1]+1,first.versions[2]]);
  expect(first.file(clean.name)).toEqual(next.file(clean.name));
  const word=listZipEntries(next.file(review.name));
  expect(word.get('word/comments.xml')!().toString()).toContain('核对 &lt;原件&gt; &amp; 回执');
  expect(word.get('word/comments.xml')!().toString()).toContain('审校');
  expect(word.get('word/comments.xml')!().toString()).not.toContain('ai-distill');
  expect(word.get('word/document.xml')!().toString()).toContain('w:commentRangeStart');
  expect(word.get('word/settings.xml')!().toString()).toContain('w:trackRevisions');
  const plain=listZipEntries(next.file(clean.name));
  expect(plain.get('word/settings.xml')!().toString()).not.toContain('w:trackRevisions');
  expect(plain.get('word/comments.xml')?.().toString()??'').not.toContain('核对');
  const excel=listZipEntries(next.file(book.name));
  expect(excel.get('xl/comments1.xml')!().toString()).toContain('ref="B2"');
  expect(excel.get('xl/comments1.xml')!().toString()).toContain('<author>审校</author>');
  expect(excel.get('xl/comments1.xml')!().toString()).not.toContain('ai-distill');
  expect(excel.get('xl/worksheets/sheet1.xml')!().toString()).toContain('<f>A2*2</f><v>24</v>');
  expect(excel.has('xl/drawings/vmlDrawing1.vml')).toBe(true);
  for(const invalid of [{...review,pdf:true},{...review,paragraphs:[3]},{...review,paragraphs:[1,1]},
      {...book,internal_review:{comments:[{sheet:'明细',row:3,column:1,note_paragraph:2}]}}]){
   expect(()=>parseReferenceFiles([invalid],'甲\n\n乙\n\n丙')).toThrow();
  }
 }finally{await rm(root,{recursive:true,force:true});}
});

test('无文件声明的题只写附件说明且保留已有 DOCX',async()=>{
 const root=await mkdtemp(join(tmpdir(),'doubao-delivery-'));
 try{
  await writeFile(join(root,'保留.docx'),'docx');
  await writeFile(join(root,'交付成果.json'),JSON.stringify({title:'题目7',task_name:'旧',project_id:input.project_id,workflow_id:input.workflow_id,attachment_ids:[]}));
  const delivery=await resolveProjectDelivery('豆包高经济价值');
  expect(delivery.mode).toBe('script');
  await runProjectDelivery(delivery,input,root);
  await runProjectDelivery(delivery,input,root);
  const names=await readdir(root);
  expect(names).toContain('保留.docx');
  expect(names).toContain('交付缺口.md');
  expect(names).not.toContain('交付成果.json');
  const text=await readFile(join(root,'交付缺口.md'),'utf8');
  expect(text).toContain('未生成标答 ZIP');
  expect(names).not.toContain('delivery-package.json');
  expect(text).not.toContain('略');
  expect(await readFile(join(root,'保留.docx'),'utf8')).toBe('docx');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('标答 ZIP 只含声明的文件，绑定当前题版，重复归档保留原字节和回执',async()=>{
 const root=await mkdtemp(join(tmpdir(),'doubao-reference-'));
 try{
  const delivery=await resolveProjectDelivery('豆包高经济价值');
  const question={...input.question,reference_answer:'业务说明',reference_files:[
   {name:'说明书.docx',pdf:false,paragraphs:[]},
   {name:'核算.xlsx',pdf:false,sheets:[
    {name:'金额',columns:['本金','合计'],rows:[[3,{formula:'A2*2',cached_value:6}]]},
    {name:'本金&费用',columns:['本金'],rows:[[3]]},
   ]},
  ]};
  const prepared={...input,delivery_digest:delivery.digest,question};
  await writeFile(join(root,'公开材料.docx'),'docx');
  await runProjectDelivery(delivery,prepared,root);
  const path=join(root,'delivery-package.json');
  const receipt=JSON.parse(await readFile(path,'utf8'));
  expect(receipt).toMatchObject({workflow_id:input.workflow_id,source_digest:input.source_digest,
   question_version:input.question_version,rubric_version:input.rubric_version});
  const zipPath=join(root,receipt.artifact_relative_path);
  const zip=await readFile(zipPath);
  expect(createHash('sha256').update(zip).digest('hex')).toBe(receipt.sha256);
  const entries=listZipEntries(zip);
  expect([...entries.keys()]).toEqual(['标准答案附件/说明书.docx','标准答案附件/核算.xlsx']);
  for(const [name,read] of entries){
   const parts=listZipEntries(read());
   const core=parts.get('docProps/core.xml')!().toString();
   expect(core).toContain('<dc:title>'+name.split('/')[1]!.slice(0,-5)+'</dc:title>');
   expect(core).toContain('<dc:creator/>');
   expect(parts.get('docProps/custom.xml')?.().toString() ?? '').not.toContain('来源版本完成时间');
   expect(core).toContain('<cp:lastModifiedBy/>');
   expect(core).toContain('<dcterms:created');
   expect(core).toContain('<dcterms:modified');
   expect(core).not.toContain('ai-distill');
   expect(core).not.toContain('系统生成');
   expect(core).not.toContain('标准答案-附件');
   expect(core).not.toContain(input.workflow_id);
   const app=parts.get('docProps/app.xml')!().toString();
   expect(app).toContain('<Application>文档导出服务</Application>');
   const totalTime=Number(app.match(/<TotalTime>(\d+)<\/TotalTime>/)?.[1]);
   expect(totalTime).toBeGreaterThanOrEqual(18);
   expect(totalTime).toBeLessThanOrEqual(165);
   if(name.endsWith('.xlsx')){
    expect(app).toContain('<vt:i4>2</vt:i4>');
    expect(app).toContain('<vt:lpstr>金额</vt:lpstr><vt:lpstr>本金&amp;费用</vt:lpstr>');
   }else{
    expect(app).toContain('<Paragraphs>1</Paragraphs>');
   }
   expect(app).not.toContain('ai-distill');
   expect(app).not.toContain('Microsoft Office');
   for(const path of ['docProps/core.xml','docProps/app.xml']){
    expect(parts.get('[Content_Types].xml')!().toString()).toContain('/'+path);
    expect(parts.get('_rels/.rels')!().toString()).toContain(path);
   }
  }
  expect(receipt.metadata.files).toEqual([...entries].map(([path,read])=>{
   const bytes=read();
   return {name:path.split('/')[1],size_bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  }));
  await runProjectDelivery(delivery,prepared,root);
  await expect(runProjectDelivery(delivery,{...prepared,question:{...question,reference_answer:'其他版本'}},root)).rejects.toThrow();
  expect(JSON.parse(await readFile(path,'utf8'))).toEqual(receipt);
  expect(await readFile(zipPath)).toEqual(zip);
  // 旧属性版本必须重封装，保留真实的首次生成时间与内容修订号。
  expect(receipt.metadata.office_properties_version).toBe(3);
  delete receipt.metadata.office_properties_version;
  await writeFile(path,JSON.stringify(receipt));
  await runProjectDelivery(delivery,prepared,root);
  const upgraded=JSON.parse(await readFile(path,'utf8'));
  expect(upgraded.metadata.office_properties_version).toBe(3);
  for(const [i,item] of receipt.metadata.office_versions.entries()){
   const {created_at,modified_at,revision}=item.office;
   expect(upgraded.metadata.office_versions[i].office).toMatchObject({created_at,modified_at,revision});
  }
  expect(await readdir(root)).not.toContain('交付缺口.md');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('公式单元格支持数值、文本、布尔与 null 离线缓存直显，并拦截公式错误码缓存',async()=>{
 const root=await mkdtemp(join(tmpdir(),'doubao-formula-cache-'));
 try{
  const delivery=await resolveProjectDelivery('豆包高经济价值');
  const files=[
   {name:'跟进簿.xlsx',pdf:false,sheets:[{
    name:'查控跟进',
    columns:['余额','处置状态','是否超期','备注留空'],
    rows:[
     [0,{formula:'IF(A2>0,"立即续冻","待核 <原件>")',cached_value:'待核 <原件>'},{formula:'A2>0',cached_value:false},{formula:'IF(A2>0,A2,"")',cached_value:''}],
     [500,{formula:'IF(A3>0," 补查 ","留查")',cached_value:' 补查 '},{formula:'A3>0',cached_value:true},{formula:'A3*2',cached_value:null}],
    ],
   }]},
  ];
  expect(parseReferenceFiles(files,'说明')).toHaveLength(1);
  for(const badCache of ['#VALUE!',' #REF! ','#NAME?','#DIV/0!','#N/A',Number.NaN,'甲'.repeat(30_001),'\u0000']){
   expect(()=>parseReferenceFiles([{
    name:'跟进簿.xlsx',pdf:false,sheets:[{name:'表1',columns:['列1'],rows:[[{formula:'IF(1,1,0)',cached_value:badCache as any}]]}],
   }],'说明')).toThrow();
  }
  await runProjectDelivery(delivery,{
   ...input,delivery_digest:delivery.digest,
   question:{...input.question,reference_answer:'说明',reference_files:files},
  },root);
  const receipt=JSON.parse(await readFile(join(root,'delivery-package.json'),'utf8'));
  const zip=listZipEntries(await readFile(join(root,receipt.artifact_relative_path)));
  const sheetXml=listZipEntries(zip.get('标准答案附件/跟进簿.xlsx')!()).get('xl/worksheets/sheet1.xml')!().toString();
  // 生成器对含空白的字符串缓存保留 xml:space，连同中间空格一起验证。
  expect(sheetXml).toContain('t="str"><f>IF(A2&gt;0,&quot;立即续冻&quot;,&quot;待核 &lt;原件&gt;&quot;)</f><v xml:space="preserve">待核 &lt;原件&gt;</v>');
  expect(sheetXml).toContain('t="b"><f>A2&gt;0</f><v>0</v>');
  expect(sheetXml).toContain('t="str"><f>IF(A2&gt;0,A2,&quot;&quot;)</f><v></v>');
  expect(sheetXml).toContain('t="str"><f>IF(A3&gt;0,&quot; 补查 &quot;,&quot;留查&quot;)</f><v xml:space="preserve"> 补查 </v>');
  expect(sheetXml).toContain('t="b"><f>A3&gt;0</f><v>1</v>');
  expect(sheetXml).toContain('<f>A3*2</f></c>');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('renderBoundReferences 统一作者/最后修改人/批注人并写入随机元数据与派生 PDF',async()=>{
 const root=await mkdtemp(join(tmpdir(),'doubao-bound-unified-'));
 const store=join(root,'private');
 const workflow='f7b4c9a1-2e83-4d61-9a10-3b5c7d9e0f12';
 try{
  await officeDelivery(store,{action:'set',bindings:[{workflow,author:'张三丰'}]});
  const binding=await boundDelivery(workflow,store);
  expect(binding).toBeDefined();
  const answer='签发条款\n\n核对原始凭证后再外发\n\n标题';
  const specs=[
   {name:'清稿.docx',pdf:true,paragraphs:[3,1]},
   {name:'审改.docx',pdf:false,paragraphs:[3,1],internal_review:{track_changes:true,comments:[{paragraph:1,note_paragraph:2}]}},
   {name:'明细.xlsx',pdf:false,sheets:[{name:'明细',columns:['数量','合计'],rows:[[12,{formula:'A2*2',cached_value:24}]]}],internal_review:{comments:[{sheet:'明细',row:2,column:2,note_paragraph:2}]}},
  ];
  const files=await renderBoundReferences(binding!,answer,specs,'2025-01-01T00:00:00.000Z');
  expect(files.map(f=>f.name)).toEqual(['清稿.docx','清稿.pdf','审改.docx','明细.xlsx']);
  const pdfFile=files.find(f=>f.name==='清稿.pdf')!;
  expect(Buffer.from(pdfFile.bytes.subarray(0,5)).toString()).toBe('%PDF-');
  expect(pdfFile.bytes.byteLength).toBeGreaterThan(500);
  for(const officeName of ['清稿.docx','审改.docx','明细.xlsx']){
   const item=files.find(f=>f.name===officeName)!;
   const buf=Buffer.from(item.bytes);
   const parts=listZipEntries(buf);
   const core=parts.get('docProps/core.xml')!().toString();
   expect(core).toContain('<dc:creator>张三丰</dc:creator>');
   expect(core).toContain('<cp:lastModifiedBy>张三丰</cp:lastModifiedBy>');
   expect(core).not.toContain('ai-distill 文档处理程序');
   expect(core).not.toContain('标准答案附件');
   expect(core).not.toContain(`<dc:description>${officeName}</dc:description>`);
   const rev=Number(core.match(/<cp:revision>(\d+)<\/cp:revision>/)?.[1]);
   expect(rev).toBeGreaterThanOrEqual(2);
   expect(rev).toBeLessThanOrEqual(12);
   const created=Date.parse(core.match(/<dcterms:created[^>]*>([^<]+)<\/dcterms:created>/)?.[1]??'');
   const modified=Date.parse(core.match(/<dcterms:modified[^>]*>([^<]+)<\/dcterms:modified>/)?.[1]??'');
   expect(Number.isFinite(created)&&Number.isFinite(modified)&&created<modified).toBe(true);
   const app=parts.get('docProps/app.xml')!().toString();
   expect(app).not.toContain('LibreOfficeDev');
   expect(app).not.toContain('alpha0');
   const totalTime=Number(app.match(/<TotalTime>(\d+)<\/TotalTime>/)?.[1]);
   expect(totalTime).toBeGreaterThanOrEqual(18);
   expect(totalTime).toBeLessThanOrEqual(165);
   expect(modified-created).toBeGreaterThanOrEqual(totalTime*60*1000);
   const savedVer=savedOfficeVersion(buf);
   expect(savedVer).toMatchObject({revision:rev,editing_minutes:totalTime});
   expect(item.office).toMatchObject({revision:rev,editing_minutes:totalTime});
   expect(verifyOfficeCore(buf,item.office!)).toBe(true);
   if(officeName==='审改.docx'){
    const comments=parts.get('word/comments.xml')!().toString();
    expect(comments).toContain('w:author="张三丰"');
    expect(comments).not.toContain('审校');
    expect(comments).not.toContain('ai-distill');
   }
   if(officeName==='明细.xlsx'){
    expect(parts.has('xl/calcChain.xml')).toBe(true);
    expect(parts.get('[Content_Types].xml')!().toString()).toContain('/xl/calcChain.xml');
    expect(parts.get('xl/_rels/workbook.xml.rels')!().toString()).toContain('calcChain.xml');
    const comments=parts.get('xl/comments1.xml')!().toString();
    expect(comments).toContain('<author>张三丰</author>');
    expect(comments).not.toContain('审校');
    expect(comments).not.toContain('ai-distill');
   }
  }
  const pdfTmp=join(root,'check.pdf');
  await writeFile(pdfTmp,pdfFile.bytes);
  const infoOut=Bun.spawnSync(['pdfinfo',pdfTmp]).stdout.toString();
  expect(infoOut).not.toContain('标准答案附件');
  expect(infoOut).not.toContain('LibreOfficeDev');
  expect(infoOut).not.toContain('alpha0');
 }finally{await rm(root,{recursive:true,force:true});}
},120000);
