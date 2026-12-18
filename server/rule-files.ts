/**
 * 职责：本地项目资料与参数化 Skill 边界：同时支持单目录 `skill/`、纯多垂类 `skills/<垂类>/`（无根 `skill/`）及混合布局，扫描主项目共享资料与当前生效 Skill、校验任务输入指纹及受限读写。
 * 关键方法与用途：`resolveEffectiveProjectSkill()` / `listProjectSkills()` / `resolveAuthoringProjectSkill()` 支持按相对路径、绝对路径、Skill `name` 或子目录短名选择垂类 Skill；`scanRuleWorkspace()` 建立当前目录清单；`readProjectPrompt()` 校验任务输入；`freezeRuleWorkspace()` 仅为 Skill 生成任务建立私有输入副本。
 * 使用场景：项目资料 API、出题与 Skill 生成；评分仅为旧任务做绑定兼容，不向评分者提供项目 Skill。注意：`materials/`、`skill/`、`skills/<名>/` 全文件参与指纹，严禁在内部放置说明 README。
 */
import {readdir,lstat,readFile,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {basename,join,dirname,resolve,posix,isAbsolute,relative,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {HTTPException} from 'hono/http-exception';
import {classifyLogError,logEvent} from './logging';
import {comparableProjectPath,resolveProjectPath} from './paths';
import {validateFolder} from './project-folders';
import type {ProjectSkillOption} from '../shared/types';
export interface RuleFile {path:string;sha256:string;size_bytes:number}
export interface RuleWorkspace {workspace_path:string;materials_path:string;skill_path:string;files:RuleFile[];source_digest:string;assessment:Record<string,unknown>;unresolved:{id:string;detail?:string}[];issues:string[]}
export interface ProjectPromptSnapshot {workspace_path:string;skill_path:string;source_digest:string;files:RuleFile[]}
const hash=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');
const fileSignature=(files:RuleFile[])=>JSON.stringify(files.map(file=>[file.path,file.sha256,file.size_bytes]));
async function info(path:string){try{return await lstat(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}}
function localPath(path:string){if(!path||path.startsWith('/')||/[\\\x00-\x1f]/.test(path)||path.split('/').some(part=>!part||part==='.'||part==='..'||part.startsWith('.')))throw new HTTPException(400,{message:'规则文件路径无效'});return path;}
async function inventory(root:string,prefix='',ignoreHidden=true):Promise<RuleFile[]>{
 try{
  const files:RuleFile[]=[];
  async function visit(path:string,key:string){
   try{
    const value=await info(path);if(!value)return;
    if(value.isSymbolicLink())throw new HTTPException(400,{message:'规则目录不支持符号链接'});
    if(value.isDirectory()){for(const entry of await readdir(path))if(!ignoreHidden||!entry.startsWith('.'))await visit(join(path,entry),key?`${key}/${entry}`:entry);}
    else if(value.isFile()){
     if(value.size>30*1024*1024||files.length>=500)throw new HTTPException(400,{message:'规则包超过单文件30MB或500文件限制'});
     const bytes=await readFile(path);files.push({path:key,sha256:hash(bytes),size_bytes:bytes.length});
    }
   }catch(error){throw error;}
  }
  await visit(root,prefix);return files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 }catch(error){throw error;}
}
function sourcePath(view:RuleWorkspace,path:string){return path.startsWith('skill/')?join(view.skill_path,path.slice(6)):path.startsWith('materials/')?join(view.materials_path,path.slice(10)):join(view.workspace_path,path);}
/**
 * 统一从任意 Skill 路径反推项目笼子根目录：
 * - 单目录模式：`projects/<Project>/skill` -> `projects/<Project>`
 * - 多垂类容器：`projects/<Project>/skills` -> `projects/<Project>`
 * - 具体垂类子目录：`projects/<Project>/skills/<Vertical>` -> `projects/<Project>`
 */
export function projectRootFromSkillDir(skillDir:string):string{
 const resolved=resolve(skillDir);
 if(basename(dirname(resolved))==='skills')return dirname(dirname(resolved));
 if(basename(resolved)==='skill'||basename(resolved)==='skills')return dirname(resolved);
 return dirname(resolved);
}
async function inferVerticalSkillByPhase(
  skillsContainer: string,
  phaseHints: ReadonlyArray<string | null | undefined>,
): Promise<string | null> {
  const hint = phaseHints.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).join(' ');
  if (!hint) return null;
  const rules: Array<{ pattern: RegExp; folder: string }> = [
    { pattern: /(?:生命科学|生物科学|生物|life[_ -]?science|biology)/i, folder: 'life_science' },
    { pattern: /(?:生命健康|医疗健康|医疗|医学|临床|life[_ -]?health|health)/i, folder: 'life_health' },
    { pattern: /(?:智能制造|制造业|工业工程|制造|manufacturing)/i, folder: 'manufacturing' },
    { pattern: /(?:法律|法务|合规|legal)/i, folder: 'legal' },
  ];
  for (const { pattern, folder } of rules) {
    if (!pattern.test(hint)) continue;
    const candidate = join(skillsContainer, folder);
    const st = await info(candidate);
    const md = await info(join(candidate, 'SKILL.md'));
    if (st && !st.isSymbolicLink() && st.isDirectory() && md && !md.isSymbolicLink() && md.isFile()) {
      return candidate;
    }
  }
  return null;
}

async function firstVerticalSkillDir(skillsContainer:string):Promise<string|null>{
 const dirInfo=await info(skillsContainer);
 if(!dirInfo||dirInfo.isSymbolicLink()||!dirInfo.isDirectory())return null;
 const entries=((await readdir(skillsContainer)) as string[]).filter((name:string)=>!name.startsWith('.')).sort((a:string,b:string)=>a.localeCompare(b));
 for(const entry of entries){
  const candidate=join(skillsContainer,entry);
  const st=await info(candidate);
  if(!st||st.isSymbolicLink()||!st.isDirectory())continue;
  const md=await info(join(candidate,'SKILL.md'));
  if(md&&!md.isSymbolicLink()&&md.isFile())return candidate;
 }
 return null;
}
export async function resolveRuleWorkspacePaths(project:{material_root?:string|null;workspace_path?:string|null;local_skill_path?:string|null}){
 const workspace=project.workspace_path?resolveProjectPath(project.workspace_path):dirname(resolveProjectPath(project.material_root??project.local_skill_path??''));
 const shared=project.local_skill_path?projectRootFromSkillDir(resolveProjectPath(project.local_skill_path)):workspace;
 const relativeWorkspace=relative(shared,workspace),sharedIsAncestor=relativeWorkspace===''||(!isAbsolute(relativeWorkspace)&&relativeWorkspace!=='..'&&!relativeWorkspace.startsWith(`..${sep}`));
 return{workspace_path:workspace,materials_path:join(sharedIsAncestor?shared:workspace,'materials')};
}
/**
 * 解析当前生效的默认 Skill 目录（同时兼容单目录 `skill/` 与多垂类目录 `skills/*`）：
 * 1. 本期覆盖优先（本期 `skill/SKILL.md` 存在时优先使用）；
 * 2. 主项目配置了单 `skill/SKILL.md`（或直接指向某个具体垂类目录）且入口存在时直接采用；
 * 3. 若主项目无根 `skill/SKILL.md`（如纯多垂类项目仅维护 `skills/<垂类>/SKILL.md`，或 `local_skill_path` 指向 `skills` 容器），优先按期次名/项目名精确匹配对应垂类目录，未命中时再回退至字典序首个有效垂类 Skill，零阻断运行。
 */
export async function resolveEffectiveProjectSkill(project:{workspace_path?:string|null;material_root?:string|null;local_skill_path?:string|null;parent_name?:string|null;phase_name?:string|null;name?:string|null}){
 let rawSkillPath=typeof project.local_skill_path==='string'&&project.local_skill_path.trim()?resolveProjectPath(project.local_skill_path):'';
 if(!rawSkillPath&&project.workspace_path){
  const ws=resolveProjectPath(project.workspace_path);
  const wsSingle=await info(join(ws,'skill','SKILL.md'));
  if(wsSingle&&!wsSingle.isSymbolicLink()&&wsSingle.isFile())rawSkillPath=join(ws,'skill');
  else{
   const wsSkillsDir=join(ws,'skills');
   const wsVertical=(await inferVerticalSkillByPhase(wsSkillsDir,[project.phase_name,project.name]))??(await firstVerticalSkillDir(wsSkillsDir));
   if(wsVertical)rawSkillPath=wsVertical;
  }
 }
 if(!rawSkillPath)throw new HTTPException(409,{message:'请先设置主项目 skill 目录'});
 const projRoot=projectRootFromSkillDir(rawSkillPath);
 let projectSkill=rawSkillPath;
 const directEntry=await info(join(rawSkillPath,'SKILL.md'));
 if(!directEntry||directEntry.isSymbolicLink()||!directEntry.isFile()){
  const container=basename(rawSkillPath)==='skills'?rawSkillPath:join(projRoot,'skills');
  const fallbackVertical=(await inferVerticalSkillByPhase(container,[project.phase_name,project.name]))??(await firstVerticalSkillDir(container));
  if(fallbackVertical)projectSkill=fallbackVertical;
 }
 const workspace=project.workspace_path?resolveProjectPath(project.workspace_path):dirname(project.material_root?resolveProjectPath(project.material_root):projRoot),phaseSkill=join(workspace,'skill');
 if(project.parent_name&&phaseSkill!==projectSkill&&phaseSkill!==rawSkillPath){
  const directory=await info(phaseSkill),entry=await info(join(phaseSkill,'SKILL.md'));
  if(directory?.isSymbolicLink()||entry?.isSymbolicLink())throw new HTTPException(409,{message:'本期 skill 不支持符号链接'});
  if(directory&&!directory.isDirectory())throw new HTTPException(409,{message:'本期 skill 路径不是目录'});
  if(entry&&!entry.isFile())throw new HTTPException(409,{message:'本期 skill 入口不是普通文件'});
  if(entry)return{path:phaseSkill,source:'phase' as const,project_path:projectSkill,phase_path:phaseSkill};
 }
 return{path:projectSkill,source:'project' as const,project_path:projectSkill,phase_path:project.parent_name&&phaseSkill!==projectSkill&&phaseSkill!==rawSkillPath?phaseSkill:null};
}
async function readSkillMeta(skillDir:string){
 const entryPath=join(skillDir,'SKILL.md');
 const entry=await info(entryPath);
 if(!entry||entry.isSymbolicLink()||!entry.isFile())return null;
 try{
  const text=await readFile(entryPath,'utf8');
  const fm=/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]??'';
  const readField=(key:string)=>{
   const m=new RegExp(`^${key}:\\s*(.+)$`,'m').exec(fm);
   return m?m[1]!.trim().replace(/^['"]|['"]$/g,''):'';
  };
  const heading=/^#\s+(.+)$/m.exec(text)?.[1]?.trim()??'';
  const folder=basename(skillDir);
  const name=readField('name')||folder;
  const description=readField('description');
  return{name,description,heading,folder};
 }catch{return null;}
}
/** 扫描项目默认 Skill 以及主项目/本期 `skills/*` 下的全部有效可选 Skill（跳过符号链接与无效目录）。 */
export async function listProjectSkills(project:{workspace_path?:string|null;material_root?:string|null;local_skill_path?:string|null;parent_name?:string|null;phase_name?:string|null;name?:string|null}):Promise<{default_skill_path:string;items:ProjectSkillOption[]}>{
 const effective=await resolveEffectiveProjectSkill(project);
 const defaultRel=comparableProjectPath(effective.path);
 const items:ProjectSkillOption[]=[];
 const seen=new Set<string>();
 const addSkill=async(dir:string,source:ProjectSkillOption['source'],isDefault:boolean)=>{
  const abs=resolve(dir);
  if(seen.has(abs))return;
  const meta=await readSkillMeta(abs);
  if(!meta&&!isDefault)return;
  seen.add(abs);
  const rel=comparableProjectPath(abs);
  const shortTitle=meta?.heading||meta?.name||basename(abs);
  const label=isDefault?`默认 Skill（${shortTitle}）`:`${meta?.folder||basename(abs)} · ${shortTitle}`;
  items.push({
   id:rel,
   name:meta?.name||basename(abs),
   label,
   description:meta?.description||'',
   path:abs,
   relative_path:rel,
   source,
   is_default:isDefault,
  });
 };
 await addSkill(effective.path,effective.source,true);
 const scanContainer=async(container:string,source:'project_skills'|'phase_skills')=>{
  const dirInfo=await info(container);
  if(!dirInfo||dirInfo.isSymbolicLink()||!dirInfo.isDirectory())return;
  const entries=((await readdir(container)) as string[]).filter((name:string)=>!name.startsWith('.')).sort((a:string,b:string)=>a.localeCompare(b));
  for(const entry of entries){
   const candidate=join(container,entry);
   const st=await info(candidate);
   if(!st||st.isSymbolicLink()||!st.isDirectory())continue;
   await addSkill(candidate,source,false);
  }
 };
 const projectRoot=projectRootFromSkillDir(effective.project_path);
 if(effective.phase_path){
  const phaseRoot=projectRootFromSkillDir(effective.phase_path);
  if(resolve(phaseRoot)!==resolve(projectRoot))await scanContainer(join(phaseRoot,'skills'),'phase_skills');
 }
 await scanContainer(join(projectRoot,'skills'),'project_skills');
 return{default_skill_path:defaultRel,items};
}
/** 解析本次出题使用的 Skill：未传时用默认生效 Skill；传入时支持相对路径、绝对路径或垂类目录简称（如 `ale-legal`），钩子根目录始终锚定项目笼子根。 */
export async function resolveAuthoringProjectSkill(project:{workspace_path?:string|null;material_root?:string|null;local_skill_path?:string|null;parent_name?:string|null;phase_name?:string|null;name?:string|null},requestedSkillPath?:string){
 const effective=await resolveEffectiveProjectSkill(project);
 const hooksRoot=projectRootFromSkillDir(effective.project_path);
 const raw=typeof requestedSkillPath==='string'?requestedSkillPath.trim():'';
 if(!raw)return{path:effective.path,hooks_root:hooksRoot,source:effective.source};
 const {items}=await listProjectSkills(project);
 let normalized:string|undefined;
 try{normalized=comparableProjectPath(raw);}catch{normalized=undefined;}
 const matched=items.find(item=>
  item.id===raw||
  item.name===raw||
  basename(item.path)===raw||
  item.relative_path===raw||
  (normalized!==undefined&&(item.relative_path===normalized||comparableProjectPath(item.path)===normalized))
 );
 if(!matched)throw new HTTPException(400,{message:'指定的 Skill 不属于当前项目或缺少有效 SKILL.md'});
 return{path:matched.path,hooks_root:hooksRoot,source:matched.source};
}
export async function scanRuleWorkspace(root:string,skill:string,scope:'workspace'|'skill'='workspace',materialsRoot=join(root,'materials')):Promise<RuleWorkspace>{
 try{
  root=await validateFolder(root,'项目工作区');skill=await validateFolder(skill,'本地skill目录');
  materialsRoot=resolveProjectPath(materialsRoot);const materialsInfo=await info(materialsRoot);
  if(materialsInfo?.isSymbolicLink()||materialsInfo&&!materialsInfo.isDirectory())throw new HTTPException(400,{message:'规则资料目录无效'});
  if(materialsInfo)materialsRoot=await validateFolder(materialsRoot,'项目规则资料目录');
  const manifestInfo=scope==='workspace'?await info(join(root,'project.json')):undefined;
  if(manifestInfo?.isSymbolicLink())throw new HTTPException(400,{message:'规则目录不支持符号链接'});
  let metadata:Record<string,unknown>={};const manifestBytes=manifestInfo?await readFile(join(root,'project.json')):undefined;
  if(manifestBytes){try{metadata=JSON.parse(manifestBytes.toString('utf8'));if(!metadata||typeof metadata!=='object'||Array.isArray(metadata))throw new Error('invalid');}catch{throw new HTTPException(400,{message:'项目project.json格式无效'});}}
  const files=[...(scope==='workspace'?await inventory(materialsRoot,'materials'):[]),...await inventory(skill,'skill')];
  if(manifestBytes)files.push({path:'project.json',sha256:hash(manifestBytes),size_bytes:manifestBytes.length});
  files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  if(files.reduce((total,file)=>total+file.size_bytes,0)>100*1024*1024)throw new HTTPException(400,{message:'规则包超过100MB限制'});
  const known=new Set(files.map(file=>file.path));const issues:string[]=[];
  if(scope==='workspace'&&!files.some(file=>file.path.startsWith('materials/')))issues.push('缺少主项目共享规则资料');
  if(!known.has('skill/SKILL.md'))issues.push('缺少skill/SKILL.md入口');
  const view:RuleWorkspace={workspace_path:root,materials_path:materialsRoot,skill_path:skill,files,issues,source_digest:hash(JSON.stringify([root,materialsRoot,skill,fileSignature(files)])),assessment:metadata.assessment&&typeof metadata.assessment==='object'&&!Array.isArray(metadata.assessment)?metadata.assessment as Record<string,unknown>:{},unresolved:Array.isArray(metadata.unresolved)?metadata.unresolved.filter(item=>item&&typeof item==='object'&&typeof item.id==='string'):[]};
  for(const file of files.filter(file=>file.path.startsWith('skill/')&&file.path.endsWith('.md'))){
   const body=await readFile(sourcePath(view,file.path),'utf8');
   if(file.path==='skill/SKILL.md'&&!/^---\r?\n[\s\S]*?\bname:\s*\S+[\s\S]*?\bdescription:\s*\S+[\s\S]*?\r?\n---/.test(body))issues.push('SKILL.md缺少name或description元数据');
   for(const match of body.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)){
    const target=match[1]!.trim().replace(/^<|>$/g,'');if(/^(https?:|mailto:|#)/i.test(target))continue;
    let decoded:string;try{decoded=decodeURIComponent(target.split('#')[0]!);}catch{issues.push(`规则引用无效：${file.path}`);continue;}
    const key=posix.normalize(posix.join(posix.dirname(file.path),decoded));
    if(decoded.startsWith('/')||!key.startsWith('skill/')||!known.has(key))issues.push(`规则引用缺失或越界：${file.path} → ${target}`);
   }
  }
  return view;
 }catch(error){if(error instanceof HTTPException)throw error;throw new HTTPException(400,{message:'规则工作区无法读取'});}
}
/** 新任务读取当前项目目录；这份清单只绑定本次输入，不创建或递增规则版本。 */
export async function scanProjectPrompt(root:string,skill:string):Promise<ProjectPromptSnapshot>{
 const workspace=await scanRuleWorkspace(root,skill,'skill');
 const blocking=workspace.issues.filter(issue=>issue!=='缺少主项目共享规则资料');
 if(blocking.length)throw new HTTPException(409,{message:`项目提示文件不完整：${blocking.join('；')}`});
 // 作者任务只扫描有效 skill；资料管理和 Skill 生成扫描完整工作区。旧评分绑定可复用本函数，但不向评分者传入 Skill 正文。
 const files=workspace.files;
 return{workspace_path:workspace.workspace_path,skill_path:workspace.skill_path,source_digest:hash(JSON.stringify([workspace.workspace_path,workspace.skill_path,fileSignature(files)])),files};
}
/** 任务执行前重新读取当前项目文件，并核对入队时的清单，防止运行中途内容被替换。 */
export async function readProjectPrompt(snapshot:ProjectPromptSnapshot):Promise<{path:string;sha256:string;size_bytes:number;bytes:Uint8Array}[]>{
 try{
  const current=await scanProjectPrompt(snapshot.workspace_path,snapshot.skill_path);
  const result=[];
  for(const file of snapshot.files){
   const root=file.path.startsWith('skill/')?snapshot.skill_path:snapshot.workspace_path;
   const path=file.path.startsWith('skill/')?file.path.slice(6):file.path;
   const bytes=await readRuleFile(root,path);
   result.push({...file,bytes});
  }
  return result;
 }catch(error){if(error instanceof HTTPException)throw error;throw new HTTPException(409,{message:'本次任务的项目提示文件无法读取'});}
}
/** 归档／导出验证题目绑定的历史 skill 快照自洽；不拿后续编辑的当前 skill 覆盖历史输入。 */
export async function verifyFrozenProjectPrompt(snapshot:ProjectPromptSnapshot|undefined):Promise<void>{
 if(!snapshot||typeof snapshot.workspace_path!=='string'||typeof snapshot.skill_path!=='string'||typeof snapshot.source_digest!=='string'||!Array.isArray(snapshot.files))throw new HTTPException(409,{message:'缺少出题时绑定的项目 skill 指纹，不能归档或导出'});
 const invalidPath=!isAbsolute(snapshot.workspace_path)||!isAbsolute(snapshot.skill_path)||resolve(snapshot.workspace_path)!==snapshot.workspace_path||resolve(snapshot.skill_path)!==snapshot.skill_path;
 const invalidFiles=!snapshot.files.some(file=>file?.path==='skill/SKILL.md')||snapshot.files.some((file,index)=>!file||typeof file.path!=='string'||!file.path.startsWith('skill/')||!/^[a-f0-9]{64}$/.test(file.sha256)||!Number.isSafeInteger(file.size_bytes)||file.size_bytes<0||(index>0&&(!snapshot.files[index-1]||snapshot.files[index-1]!.path>=file.path)));
 const expectedDigest=invalidFiles?'':hash(JSON.stringify([snapshot.workspace_path,snapshot.skill_path,fileSignature(snapshot.files)]));
 if(invalidPath||invalidFiles||!/^[a-f0-9]{64}$/.test(snapshot.source_digest)||snapshot.source_digest!==expectedDigest)throw new HTTPException(409,{message:'出题时绑定的项目 skill 快照无效，不能归档或导出'});
}
export async function verifyRuleSnapshot(root:string,files:RuleFile[]):Promise<void>{
 try{const actual=await inventory(root,'',false);if(fileSignature(actual)!==fileSignature(files))throw new Error('changed');}
 catch{throw new HTTPException(409,{message:'规则快照缺失、被修改或混入其他文件，停止使用'});}
}
export async function freezeRuleWorkspace(view:RuleWorkspace,id:string):Promise<string>{
 let destination:string|undefined;let created=false;
 try{
  logEvent('file.snapshot.started',{level:'info',component:'rules',file_kind:'rule_snapshot',material_count:view.files.length,input_bytes:view.files.reduce((sum,file)=>sum+file.size_bytes,0)});
  if(view.issues.length)throw new HTTPException(409,{message:`规则入口或引用不完整：${view.issues.join('；')}`});
  if(!/^[a-zA-Z0-9_-]+$/.test(id))throw new HTTPException(400,{message:'快照标识无效'});
  const parent=join(view.workspace_path,'snapshots');await mkdir(parent,{recursive:true,mode:0o700});
  if((await lstat(parent)).isSymbolicLink())throw new HTTPException(400,{message:'快照目录不支持符号链接'});
  destination=join(parent,id);await mkdir(destination,{mode:0o700});created=true;
  for(const file of view.files){const bytes=await readFile(sourcePath(view,file.path));if(hash(bytes)!==file.sha256)throw new HTTPException(409,{message:'规则资料已变化，请刷新后发布'});const target=join(destination,file.path);await mkdir(dirname(target),{recursive:true,mode:0o700});await writeFile(target,bytes,{mode:0o600,flag:'wx'});}
  if((await scanRuleWorkspace(view.workspace_path,view.skill_path,'workspace',view.materials_path)).source_digest!==view.source_digest)throw new HTTPException(409,{message:'规则资料已变化，请刷新后发布'});
  await verifyRuleSnapshot(destination!,view.files);logEvent('file.snapshot.completed',{level:'info',component:'rules',file_kind:'rule_snapshot',material_count:view.files.length});return destination!;
 }catch(error){logEvent('file.snapshot.failed',{level:'error',component:'rules',file_kind:'rule_snapshot',...classifyLogError(error)});if(created&&destination)await rm(destination,{recursive:true,force:true});throw error;}
}
export async function readRuleFile(root:string,path:string):Promise<Uint8Array>{
 try{
  logEvent('file.read.started',{level:'info',component:'rules',file_kind:'project_rule_file'});
  localPath(path);let current=resolveProjectPath(root);
  for(const part of path.split('/')){current=join(current,part);const value=await info(current);if(!value)throw new HTTPException(404,{message:'规则文件不存在'});if(value.isSymbolicLink())throw new HTTPException(400,{message:'规则目录不支持符号链接'});}
  const bytes=await readFile(current);logEvent('file.read.completed',{level:'info',component:'rules',file_kind:'project_rule_file',output_bytes:bytes.length});return bytes;
 }catch(error){logEvent('file.read.failed',{level:'error',component:'rules',file_kind:'project_rule_file',...classifyLogError(error)});throw error;}
}
export async function changeRuleFile(root:string,path:string,bytes:Uint8Array|null,expected:string|null,materialsRoot=join(root,'materials')):Promise<void>{
 let temporary:string|undefined;
 try{
  logEvent('file.change.started',{level:'info',component:'rules',file_kind:'project_rule_file',...(bytes?{input_bytes:bytes.length}:{})});
  localPath(path);
  if(!path.startsWith('materials/')||! /\.(md|txt|json|csv|docx|xlsx|pdf|png|jpe?g|html)$/i.test(path))throw new HTTPException(400,{message:'只能修改materials目录中的支持文件，路径无效'});
  if(bytes&&(!bytes.length||bytes.length>30*1024*1024))throw new HTTPException(400,{message:'规则资料须大于0且不超过30MB'});
  let parent=resolve(materialsRoot);const rootInfo=await info(parent);
  if(rootInfo?.isSymbolicLink()||rootInfo&&!rootInfo.isDirectory())throw new HTTPException(400,{message:'规则目录不支持符号链接或文件'});
  if(bytes&&!rootInfo)await mkdir(parent,{recursive:true,mode:0o700});
  const relativePath=path.slice('materials/'.length),parts=relativePath.split('/');
  for(const part of parts.slice(0,-1)){
   parent=join(parent,part);const directory=await info(parent);
   if(!directory&&bytes)await mkdir(parent,{recursive:true,mode:0o700});
   const currentDirectory=await info(parent);if(currentDirectory?.isSymbolicLink()||currentDirectory&&!currentDirectory.isDirectory())throw new HTTPException(400,{message:'规则目录不支持符号链接或文件'});
   if(!currentDirectory&&!bytes)throw new HTTPException(404,{message:'规则文件不存在'});
  }
  const target=join(resolve(materialsRoot),relativePath),current=await info(target);
  if(current?.isSymbolicLink()||current?.isDirectory())throw new HTTPException(400,{message:'规则文件路径不支持符号链接或目录'});
  if(current ? !expected||hash(await readFile(target))!==expected : expected!==null)throw new HTTPException(409,{message:'规则文件已变化，请刷新后修改'});
  if(!bytes){if(!current)throw new HTTPException(404,{message:'规则文件不存在'});await rm(target);logEvent('file.change.completed',{level:'info',component:'rules',file_kind:'project_rule_file',state:'deleted'});return;}
  if(!current){await writeFile(target,bytes,{mode:0o600,flag:'wx'});logEvent('file.change.completed',{level:'info',component:'rules',file_kind:'project_rule_file',output_bytes:bytes.length});return;}
  temporary=join(parent,`.pending-${crypto.randomUUID()}`);await writeFile(temporary,bytes,{mode:0o600,flag:'wx'});await rename(temporary,target);temporary=undefined;logEvent('file.change.completed',{level:'info',component:'rules',file_kind:'project_rule_file',output_bytes:bytes.length});
 }catch(error){logEvent('file.change.failed',{level:'error',component:'rules',file_kind:'project_rule_file',...classifyLogError(error)});throw error;}
 finally{if(temporary)await rm(temporary,{force:true});}
}
