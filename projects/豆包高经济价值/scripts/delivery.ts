/**
 * 职责：豆包高经济价值各期共用的归档入口。
 * 关键入口：`deliver()` 在“归档达标题目”时由服务端独立进程调用。
 * 副作用：按声明生成私有 ZIP 和下载回执，已绑定题另记私有 Office 处理回执。
 */
import {createHash,randomUUID} from 'node:crypto';
import {link,lstat,mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {canonicalJson} from '../../../shared/workflow-config';
import {buildZip} from '../../../server/document-generation/xlsx';
import type {PreviousReference} from '../../../server/document-generation/reference-files';
import {boundDelivery,renderBoundReferences} from '../../../server/document-generation/office-delivery';
import {OFFICE_PROPERTIES_VERSION,type OfficeVersion} from '../../../server/document-generation/office-properties';
import {listZipEntries} from '../../../server/materials/raw-package-inspector';
import {DELIVERY_PACKAGE_MANIFEST_FILENAME,type StandardDeliveryPackageManifest} from '../../../server/project-cage/contract';
import type {DeliveryInput} from '../../../server/publishing/project-delivery';

const digest=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
const packageKind='doubao_reference_files_v1';
const archiveName=(sha256:string)=>`标准答案附件-${sha256}.zip`;

async function readExisting(path:string,limit=1024*1024){
 try{
  const info=await lstat(path);
  if(!info.isFile()||info.size>limit)throw new Error('已有归档文件类型或大小异常');
  return await readFile(path);
 }catch(error){
  if((error as NodeJS.ErrnoException).code==='ENOENT')return null;
  throw error;
 }
}

/** 已有回执必须属于本题、本脚本。相同输入复用已核验字节，避免重新转换 PDF。 */
function ownReceipt(bytes:Buffer,input:DeliveryInput){
 const record:StandardDeliveryPackageManifest=JSON.parse(bytes.toString('utf8'));
 if(record?.schema_version!=='ai_distill.delivery_package.v1'||record.workflow_id!==input.workflow_id||
    record.metadata?.kind!==packageKind||record.metadata.project_id!==input.project_id||
    !/^[a-f0-9]{64}$/.test(record.sha256)||record.artifact_relative_path!==archiveName(record.sha256)){
  throw new Error('成果目录已有不属于本题的交付回执');
 }
 return record;
}

/** 先验整包，再按原回执验单件。只从同题的上版 ZIP 取件，不能扫描目录补件。 */
function previousReference(record:StandardDeliveryPackageManifest, bytes:Buffer|null, renderer:string):PreviousReference {
 const metadata=record.metadata!;
 const versions=new Map<string,OfficeVersion>();
 if(Array.isArray(metadata.office_versions)){
  for(const item of metadata.office_versions)versions.set(item.name,item.office);
 }
 const entries=bytes && listZipEntries(bytes,512*1024*1024);
 return {
  versions, sameRenderer:metadata.delivery_digest===renderer && metadata.office_properties_version===OFFICE_PROPERTIES_VERSION,
  propertiesVersion:typeof metadata.office_properties_version==='number'?metadata.office_properties_version:1,
  read(name){
   const read=entries?.get('标准答案附件/'+name);
   if(!read)return;
   const file=read();
   const receipt=Array.isArray(metadata.files) && metadata.files.find(item=>item.name===name);
   if(!receipt || receipt.sha256!==digest(file) || receipt.size_bytes!==file.length){
    throw new Error('上版标答分件校验失败');
   }
   return file;
  },
 };
}

async function writeReferencePackage(parent:string,input:DeliveryInput){
 const {workflow_id,project_id,source_digest,delivery_digest,question_version,rubric_version}=input;
 const {reference_answer,reference_files}=input.question;
 if(input.version!==1||![workflow_id,project_id,question_version,rubric_version].every(v=>typeof v==='string'&&v.trim())||
    ![source_digest,delivery_digest].every(v=>/^[a-f0-9]{64}$/.test(v))||typeof reference_answer!=='string'){
  throw new Error('标答归档缺少版本绑定或标答文本');
 }
 const binding={workflow_id,source_digest,question_version,rubric_version};
 const author=await boundDelivery(workflow_id);
 const input_sha256=digest(canonicalJson({reference_answer,reference_files}));
 const target=join(parent,DELIVERY_PACKAGE_MANIFEST_FILENAME);
 const previous=await readExisting(target);
 let prior:PreviousReference|undefined;
 if(previous){
  const record=ownReceipt(previous,input);
  if(record.source_digest===source_digest){
   if(record.question_version!==question_version||record.rubric_version!==rubric_version||record.metadata?.input_sha256!==input_sha256){
    throw new Error('同一归档来源的标答输入或版本发生变化');
   }
  }
  const bytes=await readExisting(join(parent,record.artifact_relative_path),512*1024*1024);
  if(bytes){
   if(bytes.length!==record.size_bytes||digest(bytes)!==record.sha256)throw new Error('已有标答 ZIP 校验失败');
   if(record.source_digest===source_digest && record.metadata?.delivery_digest===delivery_digest &&
      record.metadata.office_properties_version===OFFICE_PROPERTIES_VERSION &&
      record.metadata.author_binding===author?.fingerprint)return;
  }
  if(!record.metadata?.author_binding && !author)prior=previousReference(record,bytes,delivery_digest);
 }

 const [{renderReferenceFiles},{writeStandardDeliveryManifest}]=await Promise.all([
  import('../../../server/document-generation/reference-files'),
  import('../../../server/project-cage/delivery-receipt'),
 ]);
 const files=author
  ?await renderBoundReferences(author,reference_answer,reference_files,input.authoring_finished_at)
  :await renderReferenceFiles(reference_answer,reference_files,prior,input.authoring_finished_at);
 if(!files.length)throw new Error('标答文件为空');
 // renderReferenceFiles 校验声明与派生文件名，buildZip 校验容器内条目。
 if(files.some(file=>!file.bytes.length))throw new Error('标答附件缺少文件内容');
 const zip=buildZip(files.map(({name,bytes})=>({name:`标准答案附件/${name}`,data:bytes})));
 const artifact_relative_path=archiveName(digest(zip));
 const staging=await mkdtemp(join(parent,'.标答归档-'));
 try{
  const stagedZip=join(staging,artifact_relative_path);
  await writeFile(stagedZip,zip,{mode:0o600,flag:'wx'});
  const receipt=await writeStandardDeliveryManifest(staging,{
   ...binding,artifact_relative_path,filename:`标准答案附件-${source_digest.slice(0,12)}.zip`,
   download_label:'下载标准答案附件 ZIP',
   metadata:{kind:packageKind,project_id,delivery_digest,input_sha256,office_properties_version:OFFICE_PROPERTIES_VERSION,
    ...(author?{author_binding:author.fingerprint}:{}),
    authoring_finished_at:input.authoring_finished_at??null, packaged_at:new Date().toISOString(),
    office_versions:files.flatMap(file=>file.office?[{name:file.name,office:file.office}]:[]),
    files:files.map(({name,bytes})=>({name,sha256:digest(bytes),size_bytes:bytes.length}))},
  });
  // 仅串行化最后的回执切换，避免两个进程同时通过旧回执检查后相互覆盖。
  const stagedReceipt=join(staging,DELIVERY_PACKAGE_MANIFEST_FILENAME);
  const guard=join(parent,'.标答回执发布中');
  try{await link(stagedReceipt,guard);}
  catch(error){
   if((error as NodeJS.ErrnoException).code==='EEXIST')throw new Error('另一份标答回执正在发布，请核对后重试');
   throw error;
  }
  try{
   const latest=await readExisting(target);
   if(previous ? !latest?.equals(previous) : latest!==null)throw new Error('归档回执已变化，请重新核对');
   const destination=join(parent,artifact_relative_path);
   try{await link(stagedZip,destination);}
   catch(error){
    if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
    const existing=await readExisting(destination,receipt.size_bytes);
    if(!existing||digest(existing)!==receipt.sha256)throw new Error('标答 ZIP 路径已被其他文件占用');
   }
   if(previous)await rename(stagedReceipt,target);
   else await link(stagedReceipt,target);
  }finally{
   await rm(guard,{force:true});
  }
 }finally{await rm(staging,{recursive:true,force:true});}
}

// 仅用来识别旧脚本留下的固定说明，保留操作者自行编辑的内容。
const legacyGapText=[
 '# 豆包高经济价值｜交付缺口',
 '',
 '本次归档只说明内部脚本已运行。这里没有确认稿，不是 Harbor 六件套，也不是平台验收。',
 '成果目录里的脱敏 DOCX 只是附件副本，不是 `environment/input_files/`，也不是专家 golden。',
 '题面、考点、作答思路和标准答案不写入本目录。',
 '',
 '## 仍缺的正式交付',
 '',
 '- 确认稿五项：`instruction.json`、`metadata.json`、`rubric.json`、`input_files/`、`golden_output/`。',
 '- Harbor 六件套：`instruction.md`、`task.toml`、`rubrics.json`、`environment/`、`solution/`、`tests/`。',
 '- 两份内容一致且非空的 golden，以及六处逐字节一致的交付物名称。',
 '- 来自项目方原件的 `tests/test.sh` 与 `tests/finalize.py`。页面转录不能代替字节核验。',
 '- 镜像自检、Oracle 主分大于 0.90 且 `verifier_error=0`、三个规定模型均分严格低于 0.55、人工质检。',
 '',
 '脚本退出码 0、第八步归档成功和批次组包成功，都不能代替上列验收。',
 '',
].join('\n');

const gap=[
 '# 豆包高经济价值｜标答附件状态',
 '',
 '本版未声明标答附件，步骤 8 未生成标答 ZIP。材料副本仅供核对输入。',
 '需交标答附件时，先核对归档状态和授权，按同一冻结来源补入分件数据，重新核验并归档。',
 '',
].join('\n');

function isGeneratedNotice(bytes:Buffer){
 const text=bytes.toString('utf8');
 return text===gap||text===legacyGapText;
}

/** 只移除上次误写成交付成果的身份摘要，避免留下一个假交付文件。 */
async function removeIdentityStub(parent:string){
 const path=join(parent,'交付成果.json');
 const text=await readExisting(path);
 if(!text)return;
 const value=JSON.parse(text.toString('utf8')) as Record<string,unknown>;
 const keys=Object.keys(value).sort();
 const stub=['attachment_ids','project_id','task_name','title','workflow_id'];
 if(keys.length!==stub.length||keys.some((key,index)=>key!==stub[index]))throw new Error('成果目录已有非身份摘要的交付成果.json');
 await rm(path);
}

/** 交付子进程只处理已达标的工作台快照。 */
function assertAccepted(value:unknown):asserts value is DeliveryInput{
 if(!value||typeof value!=='object')throw new Error('交付输入缺失');
 const acceptance=(value as {acceptance?:{decision?:unknown}}).acceptance;
 if(!acceptance||acceptance.decision!=='accepted')throw new Error('达标结果无效');
}

/** 新题只从冻结标答渲染，禁止扫描同目录的材料 DOCX 参与打包。 */
export async function deliver(value:unknown):Promise<void>{
 assertAccepted(value);
 const parent=process.env.AI_DISTILL_DELIVERY_PARENT_DIR;
 if(!parent||!isAbsolute(parent))throw new Error('交付持久目录未配置');
 await mkdir(parent,{recursive:true,mode:0o700});
 if(!(await lstat(parent)).isDirectory())throw new Error('成果目录无效');
 const target=join(parent,'交付缺口.md');
 const raw=value.question?.reference_files;
 if(Array.isArray(raw)?raw.length>0:raw!==undefined){
  const legacyGap=await readExisting(target);
  await writeReferencePackage(parent,value);
  if(legacyGap&&isGeneratedNotice(legacyGap)&&(await readExisting(target))?.equals(legacyGap))await rm(target,{force:true});
  return;
 }
 await removeIdentityStub(parent);
 const existing=await readExisting(target);
 if(existing){
  if(isGeneratedNotice(existing))return;
  throw new Error('已有交付缺口与本次说明不一致');
 }
 const temporary=join(parent,`.交付缺口.${randomUUID()}.tmp`);
 try{await writeFile(temporary,gap,{mode:0o600,flag:'wx'});await link(temporary,target);}
 finally{await rm(temporary,{force:true});}
}

if(import.meta.main){
 try{
  const input=await Bun.stdin.text();
  await deliver(JSON.parse(input));
 }catch(error){
  console.error(error instanceof Error?error.message:'交付失败');
  process.exitCode=1;
 }
}
