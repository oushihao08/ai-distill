/**
 * 职责：将已审文字题包、公开 PDF 与独立标答封成单题本地快照，供 local-check 和 local-sync 复用。
 * 只核文件、结构和版本绑定。封包不连接业务库或飞书，标答绝不进入公开目录。
 */
import {constants} from 'node:fs';
import {lstat,mkdir,open,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,extname,join,resolve} from 'node:path';
import {canonicalJson} from '../shared/workflow-config';
import {CliError} from './client';
import {assertUuid,ensurePlainObject,sha256Hex,writeExclusiveJson} from './shared';

const types:Record<string,string>={
 '.pdf':'application/pdf',
 '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
 '.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const manifestName='manifest.json';
const inputFolder='公开/案卷';
const answerFolder='标答附件';
const promptPath='公开/题面.txt';
type Sheet={name:string;sha256:string;size:number};
type BundleOptions={workflow:string;attempt:string;file:string;inputDir:string;answerDir:string;outDir:string};

function questionFields(raw:unknown){
 const q=ensurePlainObject(raw,'题包');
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

async function readRegular(path:string){
 const info=await lstat(path);
 if(!info.isFile()||info.nlink!==1||!info.size)throw new CliError('只允许非空普通文件且不能含链接：'+basename(path));
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const current=await file.stat();
  if(current.dev!==info.dev||current.ino!==info.ino)throw new CliError('文件已变化，请重新封包');
  return await file.readFile();
 }finally{await file.close();}
}

async function directory(path:string){
 if(!(await lstat(path)).isDirectory())throw new CliError('附件目录不能为链接或普通文件');
 return realpath(path);
}

async function collect(dir:string,role:'inputs'|'answers',destination?:string){
 const names=(await readdir(dir)).filter(name=>name!=='.DS_Store').sort();
 if(!names.length)throw new CliError('公开案卷和标答目录均须有文件');
 const files:Sheet[]=[];
 const payloads=[];
 for(const name of names){
  const suffix=extname(name).toLowerCase();
  if(!types[suffix]||(role==='inputs'&&suffix!=='.pdf')||name.startsWith('.')||name.startsWith('~$')||name.includes('\\')){
   throw new CliError('附件只接受公开 PDF 和标答 DOCX、XLSX、PDF，移走其他文件：'+name);
  }
  const bytes=await readRegular(join(dir,name));
  const signature=suffix==='.pdf'?'%PDF-':'PK\x03\x04';
  if(!bytes.subarray(0,signature.length).equals(Buffer.from(signature)))throw new CliError('文件头与附件格式不符：'+name);
  files.push({name,sha256:sha256Hex(bytes),size:bytes.length});
  if(destination)await writeFile(join(destination,name),bytes,{mode:0o600,flag:'wx'});
  else payloads.push({name,bytes,mimeType:types[suffix]!});
 }
 return {files,payloads};
}

function describe(item:{workflow_id:string;attempt_id:string;inputs:Sheet[];answers:Sheet[]},path:string,digest:string){
 return {manifest:path,manifest_sha256:digest,workflow_id:item.workflow_id,attempt_id:item.attempt_id,
  inputs:item.inputs,answers:item.answers,note:'仅核对本地快照与附件字节，专业判断、版式和实际联动另验。'};
}

export async function packLocalQuestion(opts:BundleOptions){
 const workflow_id=assertUuid(opts.workflow,'workflow').toLowerCase();
 const attempt_id=assertUuid(opts.attempt,'attempt').toLowerCase();
 const source=await readRegular(resolve(opts.file));
 let parsed:unknown;
 try{parsed=JSON.parse(source.toString('utf8'));}
 catch{throw new CliError('审定题包须为 JSON 文件');}
 const question=questionFields(parsed);
 const [input,answers,parent]=await Promise.all([directory(opts.inputDir),directory(opts.answerDir),realpath(dirname(resolve(opts.outDir)))]);
 const out=join(parent,basename(resolve(opts.outDir)));
 if(input===answers||[input,answers].some(dir=>out.startsWith(dir+'/')))throw new CliError('公开、标答、输出目录必须分开');
 await mkdir(out,{mode:0o700});
 try{
  await mkdir(join(out,inputFolder),{recursive:true,mode:0o700});
  await mkdir(join(out,answerFolder),{mode:0o700});
  await writeFile(join(out,promptPath),question.question,{mode:0o600,flag:'wx'});
  const parts=await Promise.allSettled([collect(input,'inputs',join(out,inputFolder)),collect(answers,'answers',join(out,answerFolder))]);
  const [materials,solutions]=parts;
  if(materials.status==='rejected')throw materials.reason;
  if(solutions.status==='rejected')throw solutions.reason;
  const item={workflow_id,attempt_id,question,inputs:materials.value.files,answers:solutions.value.files};
  const path=join(out,manifestName);
  await writeExclusiveJson(path,{version:2,item,sha256:sha256Hex(canonicalJson(item))},'写入题包清单失败');
  return describe(item,path,sha256Hex(await readRegular(path)));
 }catch(error){
  await rm(out,{recursive:true,force:true});
  throw error;
 }
}

export async function loadLocalQuestion(path:string,expectedDigest?:string){
 const root=await directory(dirname(resolve(path)));
 const manifest=await readRegular(resolve(path));
 if(basename(path)!==manifestName||(expectedDigest&&sha256Hex(manifest)!==expectedDigest)){
  throw new CliError('须使用封包原目录中的 manifest.json');
 }
 let data;
 try{data=JSON.parse(manifest.toString('utf8'));}
 catch{throw new CliError('快照清单须为 JSON 文件');}
 const item=ensurePlainObject(data?.item,'本地快照');
 if(data.version!==2||data.sha256!==sha256Hex(canonicalJson(item)))throw new CliError('题包版本或内容摘要不符');
 const workflow_id=assertUuid(item.workflow_id,'workflow');
 const attempt_id=assertUuid(item.attempt_id,'attempt');
 const question=questionFields(item.question);
 if(canonicalJson(question)!==canonicalJson(item.question))throw new CliError('文本或考点版本不符');
 for(const dir of ['公开',inputFolder,answerFolder]){
  if(await directory(join(root,dir))!==join(root,dir))throw new CliError('附件目录越界');
 }
 const names=await readdir(join(root,'公开'));
 if(names.some(name=>!['题面.txt','案卷','.DS_Store'].includes(name)))throw new CliError('公开目录含未列入快照的文件');
 const [prompt,inputs,answers]=await Promise.all([
  readRegular(join(root,promptPath)),collect(join(root,inputFolder),'inputs'),collect(join(root,answerFolder),'answers'),
 ]);
 if(!prompt.equals(Buffer.from(question.question))||canonicalJson(inputs.files)!==canonicalJson(item.inputs)||canonicalJson(answers.files)!==canonicalJson(item.answers)){
  throw new CliError('公开题面、输入案卷或标答附件已变化，请重新封包');
 }
 const summary=describe({workflow_id,attempt_id,inputs:inputs.files,answers:answers.files},resolve(path),sha256Hex(manifest));
 return {summary,workflow_id,attempt_id,question,inputs:inputs.payloads,answers:answers.payloads};
}

export async function checkLocalQuestion(path:string){
 return (await loadLocalQuestion(path)).summary;
}
