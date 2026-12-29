/**
 * 私有作者登记与 Office 交付副本处理。供 CLI、豆包归档和返修导出共用，不调用模型或飞书。
 */
import {execFile} from 'node:child_process';
import {mkdtemp,rm,writeFile,readFile,lstat,rename} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {prepareReviewRoot} from './attachment-review';
import {createLibreOfficeEnvironment} from '../materials/libreoffice';
import {resolveLibreOfficeSofficePath} from '../materials/material-pdf-render';
import {parseReferenceFiles} from '../../shared/reference-files';
import {tmpdir} from 'node:os';
import {savedOfficeVersion} from './office-evidence';
import type {RenderedFile} from './reference-files';

const run=promisify(execFile);
const script=fileURLToPath(new URL('./office_delivery.py',import.meta.url));
export class OfficeDeliveryError extends Error {}

export const doubaoOfficeDir=fileURLToPath(new URL('../../.storage/doubao-office',import.meta.url));
export type BoundDelivery={workflow:string; store:string; fingerprint:string};

/** 仅显式登记过的 workflow 启用署名。旧项目、未绑定题和独立试验库互不影响。 */
export async function boundDelivery(workflow:string,store=doubaoOfficeDir):Promise<BoundDelivery|undefined>{
  const path=join(store,'authors.json');
  const info=await lstat(path).catch(error=>{
    if(error.code!=='ENOENT')throw error;
    return undefined;
  });
  if(!info)return;
  if(!info.isFile())throw new Error('作者库必须为普通文件');
  await prepareReviewRoot(store,[]);
  const records=JSON.parse(await readFile(path,'utf8'));
  if(!Object.hasOwn(records,workflow))return;
  const binding=records[workflow];
  if(binding?.workflow!==workflow || !binding.author || !Number.isSafeInteger(binding.version)){
    throw new Error('标答作者绑定无效');
  }
  const fingerprint=createHash('sha256').update(JSON.stringify(binding)).digest('hex');
  return {workflow,store,fingerprint};
}

const EXAM_PIPELINE_SUBJECTS = new Set(['标准答案附件', '标准答案-附件', '参考答案', '标准答案']);

/** 旧题缺少分件属性时仅沿用交付件标题，不补造出题流水线标签。PDF 从已核验的 Office 版本生成。 */
export async function renderBoundReferences(binding:BoundDelivery,answer:string,raw:unknown,sourceFinishedAt?:string){
  const {workflow,store,fingerprint}=binding;
  const specs=parseReferenceFiles(raw,answer).map(file=>{
    const title=file.properties?.title?.trim() || file.name.slice(0,-5);
    const rawSubject=file.properties?.subject?.trim() || '';
    const subject=rawSubject && !EXAM_PIPELINE_SUBJECTS.has(rawSubject) ? rawSubject : '';
    const rawDesc=file.properties?.description?.trim() || '';
    const description=rawDesc && rawDesc!==file.name && rawDesc!==title ? rawDesc : '';
    return {
      ...file,
      properties:{
        title,
        ...(subject?{subject}:{}),
        ...(description?{description}:{}),
      },
    };
  });
  const dir=await mkdtemp(join(tmpdir(),'doubao-answers-'));
  try{
    const plan=await stageReferenceAnswers(store,workflow,[dir],dir,answer,specs,{},true);
    const receipt=await officeDelivery(store,{action:'process',workflow,dirs:{answers:dir},plan},[dir]);
    const saved=JSON.parse(await readFile(receipt.receipt,'utf8'));
    if((await boundDelivery(workflow,store))?.fingerprint!==fingerprint ||
       createHash('sha256').update(JSON.stringify(saved.binding)).digest('hex')!==fingerprint){
      throw new Error('处理期间作者绑定变更，请重新导出');
    }
    const read=async(name:string)=>{
      const bytes=await readFile(join(dir,name));
      if(createHash('sha256').update(bytes).digest('hex')!==saved.files['answers/'+name]){
        throw new Error('标答附件与处理回执不一致');
      }
      return bytes;
    };
    const files:RenderedFile[]=[];
    for(const spec of specs){
      const name=spec.name;
      const bytes=await read(name);
      const times=savedOfficeVersion(bytes);
      if(!times)throw new Error(name+' 缺少版本属性');
      const office={...times,packaged_at:new Date(saved.generated_at).toISOString(),content_sha256:saved.sources['answers/'+name],
        ...(sourceFinishedAt?{source_finished_at:sourceFinishedAt}:{})};
      files.push({name,bytes,office});
      if(spec.pdf){
        const pdf=name.slice(0,-5)+'.pdf';
        files.push({name:pdf,bytes:await read(pdf)});
      }
    }
    return files;
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
}

/** 仅限已审结构化标答。原生母版按题、内容和生成器版本复用，PDF 留给回读后的 Office 版本。 */
export async function stageReferenceAnswers(store:string,workflow:string,exclude:string[],dest:string,
  answer:string,raw:unknown,plan:Record<string,unknown>={},useBoundAuthor=false){
  const files=parseReferenceFiles(raw,answer);
  if(!files.length)throw new Error('结构化题包缺少 reference_files');
  if(useBoundAuthor){
    const [binding]=await officeDelivery(store,{action:'show',bindings:[{workflow}]},exclude);
    const missing:string[]=[];
    if(!binding || typeof binding!=='object' || !('author' in binding))missing.push('请先按题确认并绑定标答作者');
    for(const file of files){
      if(!file.properties?.title)missing.push(file.name+' 缺少 title');
      const options=plan['answers/'+file.name];
      if(options && typeof options==='object' && 'properties' in options){
        missing.push(file.name+' 已选择题包署名，请移除计划中的重复 properties');
      }
    }
    if(missing.length)throw new Error(missing.join('；'));
  }
  const {renderReferenceFiles}=await import('./reference-files');
  const root=await prepareReviewRoot(store,exclude);
  const sources=['reference-files.ts','docx.ts','xlsx.ts','office-properties.ts','../../shared/reference-files.ts'];
  const hash=(value:Uint8Array|string)=>createHash('sha256').update(value).digest('hex');
  const renderer=await Promise.all(sources.map(async name=>hash(await readFile(join(dirname(script),name)))));
  const finalPlan={...plan};
  for(const file of files){
    const label='answers/'+file.name;
    const options=plan[label]??{};
    if(typeof options!=='object'||Array.isArray(options)||('pdf' in options&&options.pdf!==file.pdf)){
      throw new Error('处理计划与标答 PDF 声明冲突');
    }
    const key=hash(JSON.stringify([workflow,renderer,answer,file]));
    const cache=join(root,'source-'+key);
    const present=await lstat(cache).catch(error=>{
      if(error.code!=='ENOENT')throw error;
      return undefined;
    });
    if(!present){
      const stage=await mkdtemp(join(root,'.source-'));
      try{
        const [source]=await renderReferenceFiles(answer,[{...file,pdf:false}],undefined,undefined,true);
        await writeFile(join(stage,'file'),source.bytes,{mode:0o600,flag:'wx'});
        await writeFile(join(stage,'hash'),hash(source.bytes),{mode:0o600,flag:'wx'});
        await rename(stage,cache).catch(error=>{
          if(!['ENOTEMPTY','EEXIST'].includes(error.code))throw error;
        });
      }finally{
        await rm(stage,{recursive:true,force:true});
      }
    }
    if(!(await lstat(cache)).isDirectory()||!(await lstat(join(cache,'file'))).isFile()||
        !(await lstat(join(cache,'hash'))).isFile())throw new Error('标答母版缓存路径无效');
    const bytes=await readFile(join(cache,'file'));
    if(hash(bytes)!==await readFile(join(cache,'hash'),'utf8'))throw new Error('标答母版已变化');
    const byline=useBoundAuthor?{properties:{...file.properties,author:'binding'}}:{};
    finalPlan[label]={sha256:hash(bytes),...options,...byline,pdf:file.pdf};
    await writeFile(join(dest,file.name),bytes,{mode:0o600,flag:'wx'});
  }
  return finalPlan;
}
export type OfficeReceipt={
  receipt:string;
  version:string;
  binding_version:number;
  processed:number;
  retained:number;
  reused:number;
};
type ProcessRequest={
  action:'process';
  native_history?:boolean;
  workflow:string;
  attempt?:string;
  dirs:{inputs?:string;answers?:string};
  plan?:Record<string,unknown>;
};
type AuthorRequest={action:'set'|'show';bindings:unknown[]};

export async function officeDelivery(store:string,request:ProcessRequest,exclude:string[]):Promise<OfficeReceipt>;
export async function officeDelivery(store:string,request:AuthorRequest,exclude?:string[]):Promise<unknown[]>;
export async function officeDelivery(store:string,request:ProcessRequest|AuthorRequest,exclude:string[]=[]){
  const root=await prepareReviewRoot(store,exclude);
  const job=await mkdtemp(join(root,'.office-'));
  try{
    const processFiles=request.action==='process';
    const engine=processFiles?await resolveLibreOfficeSofficePath():undefined;
    if(processFiles&&!engine)throw new Error('找不到 LibreOffice，请配置 LIBREOFFICE_PATH');
    const env=processFiles?await createLibreOfficeEnvironment(job):process.env;
    const file=join(job,'request.json');
    await writeFile(file,JSON.stringify({...request,root,engine}),{mode:0o600,flag:'wx'});
    const {stdout}=await run(process.env.PYTHON3_PATH||'python3',['-I','-B',script,file],
      {env,maxBuffer:8*1024*1024});
    return JSON.parse(stdout);
  }catch(error){
    const message=error instanceof Error && 'stderr' in error ? String(error.stderr).trim().split('\n').at(-1)
      :error instanceof Error?error.message:undefined;
    throw new OfficeDeliveryError(message||'Office 本地处理失败');
  }finally{
    await rm(job,{recursive:true,force:true});
  }
}
