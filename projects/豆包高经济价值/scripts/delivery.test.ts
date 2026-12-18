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
   {name:'核算.xlsx',pdf:false,sheets:[{name:'金额',columns:['本金','合计'],rows:[[3,{formula:'A2*2',cached_value:6}]]}]},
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
  expect(receipt.metadata.files).toEqual([...entries].map(([path,read])=>{
   const bytes=read();
   return {name:path.split('/')[1],size_bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  }));
  await runProjectDelivery(delivery,prepared,root);
  await expect(runProjectDelivery(delivery,{...prepared,question:{...question,reference_answer:'其他版本'}},root)).rejects.toThrow();
  expect(JSON.parse(await readFile(path,'utf8'))).toEqual(receipt);
  expect(await readFile(zipPath)).toEqual(zip);
  expect(await readdir(root)).not.toContain('交付缺口.md');
 }finally{await rm(root,{recursive:true,force:true});}
});
