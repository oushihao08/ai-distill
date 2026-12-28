/**
 * 可选本地附件复核。只接收本次已核准的分件字节，不读取业务库、猜测同目录文件或上传。
 * 在独立私有目录按工作流保存版本回执和真实 DOCX 对照稿，调用方仍交付原字节。
 */
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {basename, dirname, extname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

export type ReviewFile = {name:string; bytes:Uint8Array};
export type ReviewRequest = {
  root:string;
  workflow:string;
  version:string;
  inputs:readonly ReviewFile[];
  answers:readonly ReviewFile[];
  excludeDirs:string[];
};
export type ReviewReceipt = {
  report:string;
  reused:boolean;
  redlines:string[];
  warnings:number;
};

const script = fileURLToPath(new URL('./attachment_review.py',import.meta.url));
const run=promisify(execFile);
const sha256 = (value:Uint8Array) => createHash('sha256').update(value).digest('hex');

export async function prepareReviewRoot(path:string, excluded:string[]) {
  const target=resolve(path);
  if(target===dirname(target))throw new Error('附件复核须使用独立目录');
  const parent=await realpath(dirname(target));
  const root=join(parent,basename(target));
  const blocked=await Promise.all(excluded.map(dir=>realpath(dir)));
  for(const dir of blocked) {
    if(root===dir || root.startsWith(dir+sep) || dir.startsWith(root+sep)) {
      throw new Error('附件复核目录须与交付、快照和源目录分开');
    }
  }
  try {
    await mkdir(root,{mode:0o700});
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
  }
  const stat=await lstat(root);
  if(!stat.isDirectory() || (stat.mode & 0o077)!==0 || stat.uid!==process.getuid?.()) {
    throw new Error('附件复核目录须为当前用户的独立私有目录（权限 0700）');
  }
  return root;
}

export async function reviewAttachments(request:ReviewRequest):Promise<ReviewReceipt> {
  if(!/^[a-zA-Z0-9_-]+$/.test(request.workflow) || !request.version) {
    throw new Error('附件复核缺少工作流或版本');
  }
  const root=await prepareReviewRoot(request.root,request.excludeDirs);
  const job=await mkdtemp(join(root,'.review-'));
  const stage=join(job,'files');
  try {
    await mkdir(stage,{mode:0o700});
    const files=[];
    for(const role of ['inputs','answers'] as const) {
      const seen=new Set<string>();
      for(const {name,bytes} of request[role]) {
        if(!name || basename(name)!==name || name.includes('\\') || !bytes.length || seen.has(name)) {
          throw new Error('附件复核分件重名、为空或名称无效');
        }
        seen.add(name);
        const suffix=extname(name).toLowerCase();
        if(!['.docx','.xlsx','.pdf','.png','.jpg','.jpeg'].includes(suffix))throw new Error('不支持的复核格式');
        const file:string=String(files.length)+suffix;
        await writeFile(join(stage,file),bytes,{mode:0o600,flag:'wx'});
        files.push({role,name,file,sha256:sha256(bytes),size:bytes.length});
      }
    }
    if(!files.length)throw new Error('没有可复核的附件');
    const input=JSON.stringify({workflow:request.workflow,version:request.version,files});
    await writeFile(join(stage,'request.json'),input,{mode:0o600,flag:'wx'});
    await run(process.env.PYTHON3_PATH || 'python3',['-I','-B',script,job]);
    const receipt=JSON.parse(await readFile(join(job,'result.json'),'utf8'));
    if(receipt.error)throw new Error('附件复核失败：'+receipt.error);
    return receipt as ReviewReceipt;
  } finally {
    await rm(job,{recursive:true,force:true});
  }
}
