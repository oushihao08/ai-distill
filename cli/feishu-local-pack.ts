/**
 * 职责：将已审文字题包、原生公开案卷、独立标答与可选证明材料封成单题本地快照，供 local-check、试答核对和授权交付复用。
 * 只核确定性物理事实（文件、容器主部件、魔数头、大小上限、SHA-256、目录隔离与版本绑定）；不连接业务库或飞书。
 * 标答与证明材料严格置于 公开/ 之外，禁止与公开案卷混装。
 */
import {constants} from 'node:fs';
import {lstat,mkdir,open,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,extname,join,resolve} from 'node:path';
import {inflateRawSync} from 'node:zlib';
import {canonicalJson} from '../shared/workflow-config';
import {CliError} from './client';
import {officeDelivery,stageReferenceAnswers} from '../server/document-generation/office-delivery';
import {assertUuid,ensurePlainObject,sha256Hex,writeExclusiveJson} from './shared';

/** 对齐 server/materials/material-pdf-render.ts:69 的 MATERIAL_PDF_MAX_BYTES（原生路径不自动拆分，超限显式拦截）。 */
export const MAX_NATIVE_INPUT_BYTES=15_000_000;
const MAX_XML_ENTRY_BYTES=64*1024*1024;
const PNG_SIG=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
const JPEG_SIG=Buffer.from([0xff,0xd8,0xff]);
const PDF_SIG=Buffer.from('%PDF-');
const ZIP_LOCAL_SIG=Buffer.from([0x50,0x4b,0x03,0x04]);

const types:Record<string,string>={
 '.pdf':'application/pdf',
 '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
 '.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
 '.png':'image/png',
 '.jpg':'image/jpeg',
 '.jpeg':'image/jpeg',
};
const ROLE_EXTENSIONS:Record<FileRole,ReadonlySet<string>>={
 inputs:new Set(['.pdf','.docx','.xlsx','.png','.jpg','.jpeg']),
 answers:new Set(['.pdf','.docx','.xlsx']),
 proofs:new Set(['.png','.jpg','.jpeg','.pdf']),
};
type FileRole='inputs'|'answers'|'proofs';
type AnswerMode='plain_text'|'public_only';
const manifestName='manifest.json';
const inputFolder='公开/案卷';
const answerFolder='标答附件';
const proofFolder='证明材料';
const promptPath='公开/题面.txt';
export type Sheet={name:string;sha256:string;size:number};
export type BundleOptions={
 workflow:string;
 attempt:string;
 file:string;
 inputDir:string;
 answerDir?:string;
 proofDir?:string;
 plainTextAnswer?:boolean;
 publicOnly?:boolean;
 maxInputBytes?:number;
 outDir:string;
 officeDir?:string;
 officePlan?:Record<string,unknown>;
 renderAnswers?:boolean;
 useBoundAuthor?:boolean;
};
export type LoadLocalOptions={maxInputBytes?:number};

function resolveMaxInputBytes(value?:number){
 if(value===undefined)return MAX_NATIVE_INPUT_BYTES;
 if(!Number.isSafeInteger(value)||value<1)throw new CliError('maxInputBytes 须为正整数');
 return value;
}

function questionFields(raw:unknown,publicOnly=false){
 const q=ensurePlainObject(raw,'题包');
 const hasFull=['answer_approach','reference_answer','rubric'].some(k=>q[k]!==undefined);
 if(publicOnly&&!hasFull){
  for(const key of ['task_name','task_type','question'] as const){
   if(typeof q[key]!=='string'||!q[key].trim())throw new CliError('题包缺少 '+key);
  }
  const pub={task_name:q.task_name,task_type:q.task_type,question:q.question};
  return {...pub,public_version:sha256Hex(canonicalJson(pub))};
 }
 const fields=['task_name','task_type','question','answer_approach','reference_answer'] as const;
 for(const key of fields){
  if(typeof q[key]!=='string'||!q[key].trim())throw new CliError('题包缺少 '+key);
 }
 if(!Array.isArray(q.rubric)||!q.rubric.length)throw new CliError('题包缺少 rubric');
 for(const r of q.rubric){
  if(typeof r!=='string'&&typeof r?.criterion!=='string')throw new CliError('考点格式不正确');
 }
 const core={task_name:q.task_name,task_type:q.task_type,question:q.question,answer_approach:q.answer_approach,reference_answer:q.reference_answer};
 return {...core,rubric:q.rubric,question_version:sha256Hex(canonicalJson(core)),rubric_version:sha256Hex(canonicalJson(q.rubric))};
}

export async function readRegular(path:string,maxBytes?:number){
 const info=await lstat(path);
 if(!info.isFile()||info.nlink!==1||!info.size)throw new CliError('只允许非空普通文件且不能含链接：'+basename(path));
 if(maxBytes!==undefined&&info.size>maxBytes){
  throw new CliError(`原生文件超过大小上限(${info.size} > ${maxBytes} 字节)，须先拆分或压缩后再核准：${basename(path)}`);
 }
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const current=await file.stat();
  if(current.dev!==info.dev||current.ino!==info.ino)throw new CliError('文件已变化，请重新封包');
  if(maxBytes!==undefined&&current.size>maxBytes){
   throw new CliError(`原生文件超过大小上限(${current.size} > ${maxBytes} 字节)，须先拆分或压缩后再核准：${basename(path)}`);
  }
  const bytes=await file.readFile();
  if(maxBytes!==undefined&&bytes.length>maxBytes){
   throw new CliError(`原生文件超过大小上限(${bytes.length} > ${maxBytes} 字节)，须先拆分或压缩后再核准：${basename(path)}`);
  }
  return bytes;
 }finally{await file.close();}
}

async function directory(path:string){
 if(!(await lstat(path)).isDirectory())throw new CliError('附件目录不能为链接或普通文件');
 return realpath(path);
}

async function pathExists(path:string){
 try{await lstat(path);return true;}
 catch(error:any){if(error?.code==='ENOENT')return false;throw error;}
}

function verifyZipEntry(
 bytes:Buffer,
 entry:{name:string;flags:number;method:number;compressed:number;uncompressed:number;local:number},
 suffix:'.docx'|'.xlsx',
 fileName:string,
){
 const {name,flags,method,compressed,uncompressed,local}=entry;
 if((flags&0x1)!==0)throw new CliError(`${suffix} 含加密条目，拒绝封包：`+fileName);
 if(local+30>bytes.length||bytes.readUInt32LE(local)!==0x04034b50){
  throw new CliError(`${suffix} 条目本地文件头损坏(${name})：`+fileName);
 }
 const localFlags=bytes.readUInt16LE(local+6);
 const localMethod=bytes.readUInt16LE(local+8);
 if((localFlags&0x1)!==0||localMethod!==method){
  throw new CliError(`${suffix} 条目头与中央目录不一致(${name})：`+fileName);
 }
 const localNameLen=bytes.readUInt16LE(local+26);
 const localExtraLen=bytes.readUInt16LE(local+28);
 const localNameEnd=local+30+localNameLen;
 if(localNameEnd+localExtraLen>bytes.length){
  throw new CliError(`${suffix} 条目本地头越界(${name})：`+fileName);
 }
 const localName=bytes.subarray(local+30,localNameEnd).toString('utf8');
 if(localName!==name){
  throw new CliError(`${suffix} 条目文件名与中央目录不一致(${name})：`+fileName);
 }
 const dataOffset=localNameEnd+localExtraLen;
 if(dataOffset+compressed>bytes.length){
  throw new CliError(`${suffix} 条目数据越界(${name})：`+fileName);
 }
 const payload=bytes.subarray(dataOffset,dataOffset+compressed);
 let inflated:Buffer;
 if(method===0){
  inflated=payload;
 }else if(method===8){
  try{inflated=inflateRawSync(payload,{maxOutputLength:MAX_XML_ENTRY_BYTES});}
  catch{throw new CliError(`${suffix} 条目解压失败或超限(${name})：`+fileName);}
 }else{
  throw new CliError(`${suffix} 条目压缩方法不支持(${name})：`+fileName);
 }
 if(!inflated.length||inflated.length!==uncompressed){
  throw new CliError(`${suffix} 条目为空或长度不一致(${name})：`+fileName);
 }
}

/** 校验 OOXML 容器结构与主部件（[Content_Types].xml 及 word/document.xml 或 xl/workbook.xml），拒绝任意 ZIP 伪装。 */
export function validateOoxmlContainer(bytes:Buffer,suffix:'.docx'|'.xlsx',name:string){
 const requiredMain=suffix==='.docx'?'word/document.xml':'xl/workbook.xml';
 if(bytes.length<22||!bytes.subarray(0,4).equals(ZIP_LOCAL_SIG)){
  throw new CliError(`容器文件头与 ${suffix} 不符：`+name);
 }
 let eocd=-1;
 for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--){
  if(bytes.readUInt32LE(i)===0x06054b50){eocd=i;break;}
 }
 if(eocd<0)throw new CliError(`ZIP 中央目录缺失，无法校验 ${suffix}：`+name);
 const count=bytes.readUInt16LE(eocd+10);
 const dirSize=bytes.readUInt32LE(eocd+12);
 const dirOffset=bytes.readUInt32LE(eocd+16);
 if(count===0xffff||dirOffset===0xffffffff||dirSize===0xffffffff||count===0||dirOffset+dirSize>eocd){
  throw new CliError(`ZIP 中央目录异常或不支持的 ZIP64 格式：`+name);
 }
 let offset=dirOffset;
 type ZipEntry={name:string;flags:number;method:number;compressed:number;uncompressed:number;local:number};
 let contentTypesEntry:ZipEntry|null=null;
 let mainEntry:ZipEntry|null=null;
 for(let i=0;i<count;i++){
  if(offset+46>dirOffset+dirSize||bytes.readUInt32LE(offset)!==0x02014b50){
   throw new CliError(`ZIP 中央目录条目损坏：`+name);
  }
  const flags=bytes.readUInt16LE(offset+8);
  const method=bytes.readUInt16LE(offset+10);
  const compressed=bytes.readUInt32LE(offset+20);
  const uncompressed=bytes.readUInt32LE(offset+24);
  const nameLen=bytes.readUInt16LE(offset+28);
  const extraLen=bytes.readUInt16LE(offset+30);
  const commentLen=bytes.readUInt16LE(offset+32);
  const local=bytes.readUInt32LE(offset+42);
  const nextOffset=offset+46+nameLen+extraLen+commentLen;
  if(nextOffset>dirOffset+dirSize)throw new CliError(`ZIP 条目越界：`+name);
  const entryName=bytes.subarray(offset+46,offset+46+nameLen).toString('utf8');
  const entry:ZipEntry={name:entryName,flags,method,compressed,uncompressed,local};
  if(entryName==='[Content_Types].xml'){
   if(contentTypesEntry)throw new CliError(`${suffix} 含重复 [Content_Types].xml 条目：`+name);
   contentTypesEntry=entry;
  }
  if(entryName===requiredMain){
   if(mainEntry)throw new CliError(`${suffix} 含重复主部件 ${requiredMain}：`+name);
   mainEntry=entry;
  }
  offset=nextOffset;
 }
 if(offset!==dirOffset+dirSize){
  throw new CliError(`ZIP 中央目录长度不一致：`+name);
 }
 if(!contentTypesEntry||!mainEntry){
  throw new CliError(`${suffix} 缺少必要容器主部件（${!contentTypesEntry?'[Content_Types].xml':requiredMain}）：`+name);
 }
 verifyZipEntry(bytes,contentTypesEntry,suffix,name);
 verifyZipEntry(bytes,mainEntry,suffix,name);
}

function validateFileSignature(bytes:Buffer,suffix:string,name:string){
 if(suffix==='.pdf'){
  if(!bytes.subarray(0,PDF_SIG.length).equals(PDF_SIG))throw new CliError('文件头与 PDF 格式不符：'+name);
  return;
 }
 if(suffix==='.png'){
  if(!bytes.subarray(0,PNG_SIG.length).equals(PNG_SIG))throw new CliError('文件头与 PNG 格式不符：'+name);
  return;
 }
 if(suffix==='.jpg'||suffix==='.jpeg'){
  if(!bytes.subarray(0,JPEG_SIG.length).equals(JPEG_SIG))throw new CliError('文件头与 JPEG 格式不符：'+name);
  return;
 }
 if(suffix==='.docx'||suffix==='.xlsx'){
  validateOoxmlContainer(bytes,suffix,name);
  return;
 }
 throw new CliError('不支持的附件格式：'+name);
}

async function collect(dir:string,role:FileRole,maxInputBytes:number,destination?:string){
 const names=(await readdir(dir)).filter(name=>name!=='.DS_Store').sort();
 if(!names.length){
  const label=role==='inputs'?'公开案卷':role==='answers'?'标答附件':'证明材料';
  throw new CliError(`${label}目录不能为空`);
 }
 const allowed=ROLE_EXTENSIONS[role];
 const files:Sheet[]=[];
 const payloads:{name:string;bytes:Buffer;mimeType:string}[]=[];
 for(const name of names){
  const suffix=extname(name).toLowerCase();
  if(!allowed.has(suffix)||name.startsWith('.')||name.startsWith('~$')||name.includes('\\')||name.includes('/')||name.includes('\0')){
   if(role==='answers'&&(suffix==='.png'||suffix==='.jpg'||suffix==='.jpeg')){
    throw new CliError('禁止将图片作为标答附件：'+name);
   }
   throw new CliError(`${role==='inputs'?'公开案卷':role==='answers'?'标答附件':'证明材料'}不支持该文件：${name}`);
  }
  const bytes=await readRegular(join(dir,name),role==='inputs'?maxInputBytes:undefined);
  validateFileSignature(bytes,suffix,name);
  files.push({name,sha256:sha256Hex(bytes),size:bytes.length});
  if(destination)await writeFile(join(destination,name),bytes,{mode:0o600,flag:'wx'});
  else payloads.push({name,bytes,mimeType:types[suffix]!});
 }
 return {files,payloads};
}

function assertDisjointDirs(dirs:Array<{label:string;path:string}>,out:string){
 for(let i=0;i<dirs.length;i++){
  const a=dirs[i]!;
  if(out===a.path||out.startsWith(a.path+'/'))throw new CliError(`输出目录不能位于${a.label}目录内`);
  for(let j=i+1;j<dirs.length;j++){
   const b=dirs[j]!;
   if(a.path===b.path||a.path.startsWith(b.path+'/')||b.path.startsWith(a.path+'/')){
    throw new CliError(`${a.label}与${b.label}目录必须严格分开`);
   }
  }
 }
}

function describe(
 item:{workflow_id:string;attempt_id:string;inputs:Sheet[];answers:Sheet[];proofs?:Sheet[];answer_mode?:AnswerMode},
 path:string,
 digest:string,
){
 return {
  manifest:path,
  manifest_sha256:digest,
  workflow_id:item.workflow_id,
  attempt_id:item.attempt_id,
  inputs:item.inputs,
  answers:item.answers,
  ...(item.proofs!==undefined?{proofs:item.proofs}:{}),
  ...(item.answer_mode!==undefined?{answer_mode:item.answer_mode}:{}),
  note:'仅核对本地快照与附件物理完整性，专业判断、版式和实际联动另验。',
 };
}

function validateSheetList(raw:unknown,label:string){
 if(!Array.isArray(raw))throw new CliError(`${label}清单格式无效`);
 for(const entry of raw){
  if(!entry||typeof entry!=='object'||typeof entry.name!=='string'||!/^[0-9a-f]{64}$/.test(entry.sha256)||!Number.isSafeInteger(entry.size)||entry.size<=0){
   throw new CliError(`${label}清单项格式无效`);
  }
 }
 return raw as Sheet[];
}

/** 仅处理独占新建目录中的交付副本，出错整题回收，不改传入目录。 */
export async function processOfficeCopies(opts:Pick<BundleOptions,'workflow'|'inputDir'|'answerDir'|'outDir'|'officePlan'|'maxInputBytes'>&{officeDir:string}){
 const workflow=assertUuid(opts.workflow,'workflow');
 const limit=resolveMaxInputBytes(opts.maxInputBytes);
 const [input,answer,parent]=await Promise.all([
  opts.inputDir?directory(opts.inputDir):undefined,opts.answerDir?directory(opts.answerDir):undefined,
  realpath(dirname(resolve(opts.outDir))),
 ]);
 const out=join(parent,basename(resolve(opts.outDir)));
 const sources=[input,answer].filter((p):p is string=>!!p);
 if(!sources.length)throw new CliError('至少提供一个输入或标答目录');
 assertDisjointDirs(sources.map(path=>({label:'附件',path})),out);
 await mkdir(out,{mode:0o700});
 try{
  const dirs:{inputs?:string;answers?:string}={};
  for(const role of ['inputs','answers'] as const){
   const source=role==='inputs'?input:answer;
   if(!source)continue;
   const folder=join(out,role);
   await mkdir(folder,{mode:0o700});
   await collect(source,role,limit,folder);
   dirs[role]=folder;
  }
  const receipt=await officeDelivery(opts.officeDir,{action:'process',workflow,dirs,plan:opts.officePlan},[out,...sources]);
  for(const role of ['inputs','answers'] as const){
   const folder=dirs[role];
   if(folder)await collect(folder,role,limit);
  }
  return {workflow,out,...receipt};
 }catch(error){
  await rm(out,{recursive:true,force:true});
  throw error;
 }
}

export async function packLocalQuestion(opts:BundleOptions){
 const workflow_id=assertUuid(opts.workflow,'workflow').toLowerCase();
 const attempt_id=assertUuid(opts.attempt,'attempt').toLowerCase();
 if(opts.plainTextAnswer&&opts.publicOnly)throw new CliError('--plain-text-answer 与 --public-only 不能同时指定');
 if(opts.useBoundAuthor&&!opts.renderAnswers)throw new CliError('--use-bound-author 仅用于 --render-answers');
 if(opts.renderAnswers&&(opts.answerDir||!opts.officeDir))throw new CliError('--render-answers 需指定 --office-dir 且不能同时传 --answer-dir');
 const hasAnswers=!!opts.answerDir||opts.renderAnswers;
 if(hasAnswers&&(opts.plainTextAnswer||opts.publicOnly)){
  throw new CliError('提供 --answer-dir 时不能同时声明 --plain-text-answer 或 --public-only');
 }
 if(!hasAnswers&&!opts.plainTextAnswer&&!opts.publicOnly){
  throw new CliError('未提供 --answer-dir 时须显式声明 --plain-text-answer 或 --public-only');
 }
 const answerMode:AnswerMode|undefined=hasAnswers?undefined:(opts.publicOnly?'public_only':'plain_text');
 const maxInputBytes=resolveMaxInputBytes(opts.maxInputBytes);

 const source=await readRegular(resolve(opts.file));
 let parsed:unknown;
 try{parsed=JSON.parse(source.toString('utf8'));}
 catch{throw new CliError('审定题包须为 JSON 文件');}
 const question=questionFields(parsed,answerMode==='public_only');
 const [input,answers,proofs,parent]=await Promise.all([
  directory(opts.inputDir),
  opts.answerDir?directory(opts.answerDir):Promise.resolve(undefined),
  opts.proofDir?directory(opts.proofDir):Promise.resolve(undefined),
  realpath(dirname(resolve(opts.outDir))),
 ]);
 const out=join(parent,basename(resolve(opts.outDir)));
 assertDisjointDirs([
  {label:'公开案卷',path:input},
  ...(answers?[{label:'标答',path:answers}]:[]),
  ...(proofs?[{label:'证明材料',path:proofs}]:[]),
 ],out);

 await mkdir(out,{mode:0o700});
 try{
  await mkdir(join(out,inputFolder),{recursive:true,mode:0o700});
  if(hasAnswers)await mkdir(join(out,answerFolder),{mode:0o700});
  if(proofs)await mkdir(join(out,proofFolder),{mode:0o700});
  await writeFile(join(out,promptPath),question.question,{mode:0o600,flag:'wx'});
  const [materials,solutions,proofFiles]=await Promise.all([
   collect(input,'inputs',maxInputBytes,join(out,inputFolder)),
   answers?collect(answers,'answers',maxInputBytes,join(out,answerFolder)):Promise.resolve({files:[] as Sheet[],payloads:[]}),
   proofs?collect(proofs,'proofs',maxInputBytes,join(out,proofFolder)):Promise.resolve(undefined),
  ]);
  if(opts.officePlan&&!opts.officeDir)throw new CliError('--office-plan 须与 --office-dir 同用');
  const dirs={inputs:join(out,inputFolder),answers:hasAnswers?join(out,answerFolder):undefined};
  const excluded=[out,input,...(answers?[answers]:[]),...(proofs?[proofs]:[])];
  const raw=ensurePlainObject(parsed,'题包');
  const plan=opts.renderAnswers?await stageReferenceAnswers(opts.officeDir!,workflow_id,excluded,
    dirs.answers!,raw.reference_answer,raw.reference_files,opts.officePlan,opts.useBoundAuthor):opts.officePlan;
  const office=opts.officeDir?await officeDelivery(opts.officeDir,{
   action:'process',workflow:workflow_id,attempt:attempt_id,dirs,plan,
  },excluded):undefined;
  if(office){
   materials.files=(await collect(dirs.inputs,'inputs',maxInputBytes)).files;
   if(dirs.answers)solutions.files=(await collect(dirs.answers,'answers',maxInputBytes)).files;
  }
  const item:Record<string,unknown>={
   ...(office?{office_version:office.version}:{}),
   workflow_id,
   attempt_id,
   question,
   inputs:materials.files,
   answers:solutions.files,
   ...(proofFiles?{proofs:proofFiles.files}:{}),
   ...(answerMode?{answer_mode:answerMode}:{}),
   ...(maxInputBytes!==MAX_NATIVE_INPUT_BYTES?{max_input_bytes:maxInputBytes}:{}),
  };
  const path=join(out,manifestName);
  await writeExclusiveJson(path,{version:2,item,sha256:sha256Hex(canonicalJson(item))},'写入题包清单失败');
  return {...describe(item as any,path,sha256Hex(await readRegular(path))),...(office?{office}:{})};
 }catch(error){
  await rm(out,{recursive:true,force:true});
  throw error;
 }
}

export async function loadLocalQuestion(path:string,expectedDigest?:string,options:LoadLocalOptions={}){
 const root=await directory(dirname(resolve(path)));
 const manifest=await readRegular(resolve(path));
 if(basename(path)!==manifestName||(expectedDigest&&sha256Hex(manifest)!==expectedDigest)){
  throw new CliError('须使用封包原目录中的 manifest.json 且摘要须完全一致');
 }
 let data:any;
 try{data=JSON.parse(manifest.toString('utf8'));}
 catch{throw new CliError('快照清单须为 JSON 文件');}
 const item=ensurePlainObject(data?.item,'本地快照');
 if(data.version!==2||data.sha256!==sha256Hex(canonicalJson(item)))throw new CliError('题包版本或内容摘要不符');
 const workflow_id=assertUuid(item.workflow_id,'workflow');
 const attempt_id=assertUuid(item.attempt_id,'attempt');
 const answerMode:AnswerMode|undefined=item.answer_mode;
 if(answerMode!==undefined&&answerMode!=='plain_text'&&answerMode!=='public_only'){
  throw new CliError('无效 answer_mode');
 }
 const question=questionFields(item.question,answerMode==='public_only');
 if(canonicalJson(question)!==canonicalJson(item.question))throw new CliError('文本或考点版本不符');
 const expectedInputs=validateSheetList(item.inputs,'公开案卷');
 const expectedAnswers=validateSheetList(item.answers,'标答附件');
 const hasProofs=Object.prototype.hasOwnProperty.call(item,'proofs');
 const expectedProofs=hasProofs?validateSheetList(item.proofs,'证明材料'):undefined;
 if(!expectedInputs.length)throw new CliError('公开案卷不能为空');
 if(!answerMode&&!expectedAnswers.length)throw new CliError('未声明纯文本或仅公开模式时标答附件不能为空');
 if(answerMode&&expectedAnswers.length)throw new CliError('声明纯文本或仅公开模式时不应含标答附件');

 const configuredLimit=item.max_input_bytes===undefined?undefined:resolveMaxInputBytes(item.max_input_bytes);
 const maxInputBytes=resolveMaxInputBytes(options.maxInputBytes??configuredLimit);

 const rootEntries=(await readdir(root)).filter(name=>name!=='.DS_Store');
 const allowedRoot=new Set([manifestName,'公开']);
 if(expectedAnswers.length)allowedRoot.add(answerFolder);
 if(expectedProofs&&expectedProofs.length)allowedRoot.add(proofFolder);
 if(rootEntries.some(name=>!allowedRoot.has(name))){
  throw new CliError('快照根目录含未列入清单的文件或目录');
 }
 for(const dir of ['公开',inputFolder,...(expectedAnswers.length?[answerFolder]:[]),...(expectedProofs?.length?[proofFolder]:[])]){
  if(await directory(join(root,dir))!==join(root,dir))throw new CliError('附件目录越界');
 }
 if(!expectedAnswers.length&&await pathExists(join(root,answerFolder)))throw new CliError('快照含未列入清单的标答目录');
 if(!expectedProofs?.length&&await pathExists(join(root,proofFolder)))throw new CliError('快照含未列入清单的证明材料目录');

 const names=await readdir(join(root,'公开'));
 if(names.some(name=>!['题面.txt','案卷','.DS_Store'].includes(name)))throw new CliError('公开目录含未列入快照的文件');

 const [prompt,inputs,answers,proofs]=await Promise.all([
  readRegular(join(root,promptPath)),
  collect(join(root,inputFolder),'inputs',maxInputBytes),
  expectedAnswers.length?collect(join(root,answerFolder),'answers',maxInputBytes):Promise.resolve({files:[] as Sheet[],payloads:[]}),
  expectedProofs?.length?collect(join(root,proofFolder),'proofs',maxInputBytes):Promise.resolve(undefined),
 ]);
 if(
  !prompt.equals(Buffer.from(question.question))
  ||canonicalJson(inputs.files)!==canonicalJson(expectedInputs)
  ||canonicalJson(answers.files)!==canonicalJson(expectedAnswers)
  ||(expectedProofs!==undefined&&canonicalJson(proofs?.files??[])!==canonicalJson(expectedProofs))
 ){
  throw new CliError('公开题面、输入案卷、标答附件或证明材料已变化，请重新封包');
 }
 const summary=describe(
  {workflow_id,attempt_id,inputs:inputs.files,answers:answers.files,...(expectedProofs!==undefined?{proofs:proofs?.files??[]}:{}),...(answerMode!==undefined?{answer_mode:answerMode}:{})},
  join(root,manifestName),
  sha256Hex(manifest),
 );
 const hasNonPdfInputs=inputs.files.some(f=>extname(f.name).toLowerCase()!=='.pdf');
 return {
  summary,
  workflow_id,
  attempt_id,
  question,
  inputs:inputs.payloads,
  answers:answers.payloads,
  proofs:proofs?.payloads??[],
  hasProofsField:hasProofs,
  hasNonPdfInputs,
  answer_mode:answerMode,
 };
}

export async function checkLocalQuestion(path:string,options:LoadLocalOptions={}){
 return (await loadLocalQuestion(path,undefined,options)).summary;
}
