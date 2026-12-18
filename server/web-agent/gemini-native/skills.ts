/** 原生 Skill 同步入口。只打包登记的项目作者目录，云端保存成功才绑定本机文件指纹。 */
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,open,rename,rm,writeFile} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {HTTPException} from 'hono/http-exception';
import {scanProjectPrompt,readProjectPrompt,type RuleFile} from '../../rule-files';
import {resolveRepositoryPath,storageDirectory} from '../../paths';
import {buildZip} from '../../document-generation/xlsx';
import {egoSync} from './ego';

export const profiles = [
  {project:'ALE专家出题',skill:'legal',path:'skills/legal',name:'da-ale-expert-legal-authoring'},
  {project:'豆包高经济价值',skill:'skill',path:'skill',name:'da-company-legal-task'}
];
const sha=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
const fingerprint=(files:RuleFile[])=>sha(JSON.stringify(files.map(f=>[f.path,f.sha256,f.size_bytes]).sort()));
const registry=(root:string)=>join(root,'gemini-native','jac');

export async function boundProject(files:RuleFile[],root=storageDirectory()){
  const digest=fingerprint(files);
  for(const profile of profiles){
    const file=Bun.file(join(registry(root),profile.name+'.json'));
    if(!await file.exists())continue;
    const receipt=await file.json();
    if(receipt.name===profile.name && receipt.digest===digest && receipt.account==='jac'){
      if(await Bun.file(join(registry(root),profile.name+'.lock')).exists())break;
      return profile.project;
    }
  }
  throw new HTTPException(409,{message:'未登记此版本的 Gemini 原生 Skill，请核对 gemini skill sync 和冻结目录'});
}

export async function syncSkill(project:string,skill:string|undefined,replace:boolean,root=storageDirectory(),sync=egoSync){
  const profile=profiles.find(p=>p.project===project&&(!skill||p.skill===skill));
  if(!profile)throw new Error('尚未接入此项目或垂类的 Gemini 原生出题');
  const base=resolveRepositoryPath('projects/'+project);
  const snapshot=await scanProjectPrompt(base,join(base,profile.path));
  const files=await readProjectPrompt(snapshot);
  const zip=buildZip(files.map(file=>{
    const name=file.path.slice('skill/'.length);
    if(!file.path.startsWith('skill/') || !/\.(md|py|txt)$/.test(name) || sha(file.bytes)!==file.sha256)
      throw new Error('Skill 文件类型不支持或内容已改变');
    if(name!=='SKILL.md')return {name,data:file.bytes};
    const source=Buffer.from(file.bytes).toString();
    if(!source.startsWith('---\nname: '+profile.name.slice(3)+'\n'))throw new Error('Skill 名称与登记不符');
    return {name,data:source.replace('name: ','name: da-')};
  }));
  const dir=registry(root);
  await mkdir(dir,{recursive:true,mode:0o700});
  const tmp=join(dir,randomUUID());
  const lock=join(dir,profile.name+'.lock');
  await (await open(lock,'wx',0o600)).close();
  try{
    await writeFile(tmp+'.zip',zip,{mode:0o600,flag:'wx'});
    // 覆盖请求可能已提交但回执丢失。旧登记不可继续为未知版本背书。
    if(replace)await rm(join(dir,profile.name+'.json'),{force:true});
    const saved=await sync(profile.name,tmp+'.zip',replace,files.map(f=>basename(f.path))) as Record<string,unknown>;
    if(saved?.name!==profile.name || saved.account!=='jac'||saved.installed!==true)throw new Error('云端安装回执不匹配');
    const receipt={...profile,account:'jac',digest:fingerprint(files),zip_sha256:sha(zip),synced_at:new Date().toISOString()};
    await writeFile(tmp,JSON.stringify(receipt),{mode:0o600,flag:'wx'});
    await rename(tmp,join(dir,profile.name+'.json'));
    return receipt;
  }finally{
    await Promise.all([rm(tmp+'.zip',{force:true}),rm(tmp,{force:true}),rm(lock,{force:true})]);
  }
}
