/**
 * 私有作者登记与 Office 交付副本处理。仅接收 CLI 已隔离的工作目录，不调用模型、工作流或飞书。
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

const run=promisify(execFile);
const script=fileURLToPath(new URL('./office_delivery.py',import.meta.url));
export class OfficeDeliveryError extends Error {}

/** 仅限已审结构化标答。原生母版按题、内容和生成器版本复用，PDF 留给回读后的 Office 版本。 */
export async function stageReferenceAnswers(store:string,workflow:string,exclude:string[],dest:string,
  answer:string,raw:unknown,plan:Record<string,unknown>={}){
  const files=parseReferenceFiles(raw,answer);
  if(!files.length)throw new Error('结构化题包缺少 reference_files');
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
        const [source]=await renderReferenceFiles(answer,[{...file,pdf:false}]);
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
    finalPlan[label]={sha256:hash(bytes),...options,pdf:file.pdf};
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
