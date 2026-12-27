/**
 * 职责：Antigravity CLI (agy) 客户端：负责 agy 专属参数构造、NDJSON 会话步进状态机（含中途断流自愈判别与瞬时断网同会话续跑）、按白名单排除无关宿主全局 Skill、参数化工作区/文件挂载与三级结果提取；底层子进程流控与沙箱管理委托给 `server/agent/cli-runtime.ts`。
 * 核心入口：
 * - `agyLoginStatus()`：检查本机 agy CLI 可用性。
 * - `createAgyStreamSessionState()` / `ingestAgyStreamLine()`：演进 `stream-json` 会话状态机。
 * - `assembleAgyChunkedOutput()`：无损合并 `_part_*.json` 与纯文本分片 `_part_*.txt` 为 `result.json`。
 * - `runAgy()`：按任务配置执行非交互会话（遇瞬时断网按原 `conversation_id` 自动续跑）并校验输出与归一化遥测。
 * 不变量与修改禁区：
 * - `ingestAgyStreamLine()` 仅当最后一步为 `DONE` 的 `agent_response` 且步序晚于所有 `error_message` 时，才将带脏 `status='ERROR'` 的恢复会话判定为成功完成。
 * - `fresh_authoring` 下采用结构化 `_part_rubric.json` + 纯文本 `_part_*.txt` 分片落盘，避免长文本 JSON 转义失败与单步流式超时，严禁缩减正文质量或关闭可用工具。
 */
import {existsSync} from 'node:fs';
import {mkdir,readdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {classifyLogError,logEvent,withLogContext} from '../logging';
import {defaultAgyBinary,resolveAgyModelAndEffort} from './models';
import {assertAgyGoalCompleted,runAgyFork} from './authoring-session';
import {
 buildSafeCliEnvironment,
 copyRegularFilesRecursive,
 createCliResultError,
 executeCliProcess,
 prepareCliWorkspace,
 readSafeCliResultText,
 runWithCliTimeoutBoundary,
 type AgentCapabilities,
 type AgentTelemetry,
 type ArtifactsOutputPayload,
 type CliClientOptions,
 type CliRuntimeSpec,
 type CollectedArtifactFile,
} from '../agent/cli-runtime';

export type AgyOptions<T>=CliClientOptions<T>;

export const AGY_SCORE_ISOLATION_SETTINGS={};

const AGY_SPEC:CliRuntimeSpec={
 provider:'agy',
 label:'Antigravity',
 cliOperation:'agy_cli',
 execOperation:'agy_exec',
 tempPrefix:'ai-distill-agy-',
};

export interface AgyStepSnapshot {
 index:number;
 type:string;
 state:string;
}

export interface AgyStreamSessionState {
 session_id?:string;
 returned_model:string|null;
 last_step?:AgyStepSnapshot;
 last_done_response_index?:number;
 last_error_step_index?:number;
 error_step_count:number;
 agent_turn_count:number;
 tool_call_count:number;
 last_error_text?:string;
 completed_result?:Record<string,any>;
 recovered_completion:boolean;
 malformed_event:boolean;
 failed_event:boolean;
}

export function createAgyStreamSessionState():AgyStreamSessionState{
 return{
  returned_model:null,
  error_step_count:0,
  agent_turn_count:0,
  tool_call_count:0,
  recovered_completion:false,
  malformed_event:false,
  failed_event:false,
 };
}

/**
 * 演进 agy stream-json 会话状态机。
 * agy 在单轮会话中途若发生流中断（step_type='error_message'）并自动续跑成功，
 * 末尾 event='result' 仍会携带历史脏标记 status='ERROR'；
 * 此处依据步进状态机判别：仅当最后一步为 DONE 的 agent_response 且晚于所有 error_message 步时，视为自愈完成。
 */
export function parseAgyJsonResponseText(raw:string):unknown{
 const trimmed=raw.trim();
 if(!trimmed)throw new SyntaxError('empty json response');
 try{
  return JSON.parse(trimmed);
 }catch(err){
  const lines=trimmed.split(/\r?\n/);
  for(let i=lines.length-1;i>=0;i--){
   const line=lines[i]!.trim();
   if(!line||(!line.startsWith('{')&&!line.startsWith('[')))continue;
   try{return JSON.parse(line);}catch{}
  }
  throw err;
 }
}

export function ingestAgyStreamLine(state:AgyStreamSessionState,line:string):void{
 const trimmed=line.trim();
 if(!trimmed)return;
 if(!trimmed.startsWith('{')){
  if(/^error:/i.test(trimmed)){
   state.failed_event=true;
   state.last_error_text=trimmed;
  }
  return;
 }
 try{
  const parsed=JSON.parse(trimmed);
  const eventKind=parsed.event;
  if(eventKind==='init'){
   if(typeof parsed.conversation_id==='string'&&parsed.conversation_id)state.session_id=parsed.conversation_id;
   if(typeof parsed.init?.model==='string'&&parsed.init.model)state.returned_model=parsed.init.model;
   logEvent('agy.session_started',{level:'info'});
  }else if(eventKind==='step_update'){
   const step=parsed.step_update;
   if(!state.session_id&&typeof step?.conversation_id==='string'&&step.conversation_id){
    state.session_id=step.conversation_id;
   }
   if(typeof step?.step_index==='number'&&typeof step?.step_type==='string'&&typeof step?.state==='string'){
    state.last_step={index:step.step_index,type:step.step_type,state:step.state};
    if(step.step_type==='error_message'){
     state.last_error_step_index=step.step_index;
     state.error_step_count+=1;
    }else if(step.step_type==='agent_response'&&step.state==='DONE'){
     state.last_done_response_index=step.step_index;
     state.agent_turn_count+=1;
    }else if(step.step_type==='tool'&&step.state==='DONE'){
     state.tool_call_count+=1;
    }
   }
  }else if(eventKind==='result'){
   const res=parsed.result;
   if(res&&typeof res==='object'){
    if(typeof res.conversation_id==='string'&&res.conversation_id)state.session_id=res.conversation_id;
    if(typeof res.error==='string'&&res.error.trim())state.last_error_text=res.error.trim();
    const hasPayload=res.structured_output!==undefined||(typeof res.response==='string'&&res.response.trim().length>0);
    const recovered=
     res.status!=='SUCCESS'&&
     state.last_step?.type==='agent_response'&&
     state.last_step.state==='DONE'&&
     state.last_done_response_index!==undefined&&
     (state.last_error_step_index===undefined||state.last_done_response_index>state.last_error_step_index)&&
     hasPayload;
    if(res.status==='SUCCESS'||recovered){
     state.completed_result=res;
     state.recovered_completion=recovered;
     logEvent('agy.turn_completed',{
      level:'info',
      token_usage:res.usage,
      ...(recovered?{recovered:true,recovered_error_steps:state.error_step_count}:{}),
     });
    }else{
     state.failed_event=true;
     logEvent('agy.event_failed',{level:'warn',event_type:String(res.status??'ERROR')});
    }
   }else{
    state.failed_event=true;
   }
  }
 }catch{
  state.malformed_event=true;
  logEvent('agy.event_parse_failed',{level:'warn',event_type:'malformed'});
 }
}

function agyEnvironment(credentialsHome?:string,options:{scratchDir?:string;extraPathDirs?:string[]}={}){
 const overrides:Record<string,string|undefined>={};
 if(options.scratchDir){
  overrides.TMPDIR=options.scratchDir;
  overrides.PYTHONDONTWRITEBYTECODE='1';
  overrides.PYTHONPYCACHEPREFIX=options.scratchDir;
  overrides.PYTHONUTF8='1';
 }
 if(options.extraPathDirs?.length){
  const curPath=process.env.PATH??'/usr/bin:/bin';
  overrides.PATH=[...options.extraPathDirs,curPath].join(process.platform==='win32'?';':':');
 }
 return buildSafeCliEnvironment({
  extraKeys:['USER','LOGNAME','AGY_HOME'],
  credentialEnvKey:'AGY_HOME',
  credentialsHome,
  overrides:Object.keys(overrides).length?overrides:undefined,
 });
}

function joinTextFragments(parts:string[]):string{
 let merged='';
 for(const part of parts){
  if(!part)continue;
  if(!merged){merged=part;continue;}
  merged=merged.endsWith('\n')||part.startsWith('\n')?merged+part:`${merged}\n${part}`;
 }
 return merged;
}

/**
 * 若最终 `result.json` 尚未生成（或因中途断流残缺损坏），但输出目录内已存在分片文件（`_part_*.json` / `_part_*.txt`），
 * 则按确定性规则将结构化分片与纯文本分片无损合并为 `result.json`。
 */
export async function assembleAgyChunkedOutput(sourceOutput:string,resultPath:string,fresh:boolean):Promise<boolean>{
 try{
  const existing=await stat(resultPath);
  if(existing.isFile()&&existing.size>0){
   try{
    const existingText=await readSafeCliResultText(sourceOutput,resultPath,fresh);
    JSON.parse(existingText);
    return false;
   }catch(parseError){
    if(!(parseError instanceof SyntaxError))throw parseError;
    logEvent('agy.result_json_corrupted_try_parts',{level:'warn'});
   }
  }
 }catch(error){
  if((error as NodeJS.ErrnoException)?.code!=='ENOENT')throw error;
 }
 const allEntries=await readdir(sourceOutput);
 const jsonEntries=allEntries
  .filter((name:string)=>/^_part_.*\.json$/i.test(name))
  .sort((a:string,b:string)=>{
   const aIsRubric=a.toLowerCase().includes('rubric')?0:1;
   const bIsRubric=b.toLowerCase().includes('rubric')?0:1;
   return aIsRubric!==bIsRubric?aIsRubric-bIsRubric:a.localeCompare(b,undefined,{numeric:true});
  });
 const txtEntries=allEntries
  .filter((name:string)=>/^_part_.*\.txt$/i.test(name))
  .sort((a:string,b:string)=>a.localeCompare(b,undefined,{numeric:true}));
 if(!jsonEntries.length&&!txtEntries.length)return false;

 const merged:Record<string,unknown>={};
 const jsonRefFragments:string[]=[];
 for(const name of jsonEntries){
  const text=await readSafeCliResultText(sourceOutput,join(sourceOutput,name),fresh);
  const part=JSON.parse(text);
  if(!part||typeof part!=='object'||Array.isArray(part))continue;
  for(const [key,val] of Object.entries(part as Record<string,unknown>)){
   if(/^(?:ref_part|reference_answer_part)\d*$/i.test(key)){
    if(typeof val==='string'&&val)jsonRefFragments.push(val);
   }else if(key==='reference_answer'&&typeof val==='string'&&val){
    if(typeof merged.reference_answer==='string'&&merged.reference_answer){
     merged.reference_answer=joinTextFragments([merged.reference_answer,val]);
    }else{
     merged.reference_answer=val;
    }
   }else{
    merged[key]=val;
   }
  }
 }

 const txtRefFragments:string[]=[];
 for(const name of txtEntries){
  const text=await readSafeCliResultText(sourceOutput,join(sourceOutput,name),fresh);
  if(!text)continue;
  if(/^_part_question\.txt$/i.test(name)){
   if(typeof merged.question!=='string'||!merged.question.trim())merged.question=text;
  }else if(/^_part_(?:answer_)?approach\.txt$/i.test(name)){
   if(typeof merged.answer_approach!=='string'||!merged.answer_approach.trim())merged.answer_approach=text;
  }else if(/^_part_(?:ref(?:erence)?(?:_answer)?|answer)(?:[_-]?\d+)?\.txt$/i.test(name)){
   txtRefFragments.push(text);
  }
 }

 if((typeof merged.reference_answer!=='string'||!merged.reference_answer.trim())&&txtRefFragments.length){
  merged.reference_answer=joinTextFragments(txtRefFragments);
 }else if((typeof merged.reference_answer!=='string'||!merged.reference_answer.trim())&&jsonRefFragments.length){
  merged.reference_answer=jsonRefFragments.join('');
 }
 if(!Object.keys(merged).length)return false;
 await writeFile(resultPath,JSON.stringify(merged),{mode:0o600});
 logEvent('agy.chunked_result_assembled',{level:'info',part_count:jsonEntries.length+txtEntries.length});
 return true;
}

const MAX_AGY_TRANSIENT_RESUMES=4;
const MAX_AGY_COLD_RETRIES=2;
/** stdout连续20分钟无任何事件视为卡死（正常单步最长约1.5分钟），结束后续传或回收已落盘结果，不再干等总超时。 */
const AGY_STALL_TIMEOUT_MS=20*60*1000;
const PERMANENT_AGY_ERROR_RE=/invalid model|not recognized as a known model|authentication required|unauthenticated|unauthorized|invalid_argument|permission denied|quota|billing|insufficient credits/i;

function isTransientAgyInterruption(
 state:AgyStreamSessionState,
 exitCode:number|null,
 stderr:string,
 signal?:AbortSignal
):boolean{
 if(signal?.aborted)return false;
 if(typeof state.session_id!=='string'||!state.session_id.trim())return false;
 if(state.completed_result&&!state.failed_event&&exitCode===0&&!state.malformed_event)return false;
 const diag=`${state.last_error_text??''}\n${stderr}`;
 if(PERMANENT_AGY_ERROR_RE.test(diag))return false;
 if(state.malformed_event&&exitCode===0&&!state.failed_event&&state.error_step_count===0)return false;
 return exitCode!==0||state.failed_event||!state.completed_result;
}

function isColdStartRetryableAgyError(
 state:AgyStreamSessionState,
 exitCode:number|null,
 stderr:string,
 signal?:AbortSignal
):boolean{
 if(signal?.aborted)return false;
 if(typeof state.session_id==='string'&&state.session_id.trim())return false;
 if(exitCode===0)return false;
 const diag=`${state.last_error_text??''}\n${stderr}`;
 return !PERMANENT_AGY_ERROR_RE.test(diag);
}

async function abortableDelay(ms:number,signal?:AbortSignal):Promise<void>{
 if(ms<=0)return;
 if(signal?.aborted)throw new Error('Antigravity执行已取消');
 await new Promise<void>((resolveDelay,rejectDelay)=>{
  const onAbort=()=>{
   clearTimeout(timer);
   rejectDelay(new Error(signal?.reason instanceof Error&&signal.reason.message.includes('超时')?'Antigravity执行超时':'Antigravity执行已取消'));
  };
  const timer=setTimeout(()=>{
   signal?.removeEventListener('abort',onAbort);
   resolveDelay();
  },ms);
  signal?.addEventListener('abort',onAbort,{once:true});
 });
}

async function collectCustomizationEntryNames(dirs:string[]):Promise<string[]>{
 const names=new Set<string>();
 for(const dir of dirs){
  try{
   for(const entry of await readdir(dir,{withFileTypes:true})){
    if(!entry.name.startsWith('.')&&(entry.isDirectory()||entry.isSymbolicLink())){
     names.add(entry.name);
    }
   }
  }catch(error){
   const code=(error as NodeJS.ErrnoException)?.code;
   if(code!=='ENOENT'&&code!=='ENOTDIR'){
    logEvent('agy.skill_exclusion_scan_skipped',{level:'warn',...classifyLogError(error)});
   }
  }
 }
 return [...names].sort();
}

/**
 * 在受限临时工作区写入 `.agents/skills.json` 与 `.agents/plugins.json` 排除清单，
 * 屏蔽 `~/.gemini/config/` 与 `~/.agents/skills` 中的无关全局宿主 Skill/插件（若存在显式挂载的 `allowedSkillNames`，自动从排除清单豁免）。
 */
const EPHEMERAL_AGY_AGENT_RE=/^ai-distill-run-(\d+)-[A-Za-z0-9_-]+\.md$/;
const STALE_EPHEMERAL_AGENT_AGE_MS=6*3600*1000;

function isProcessAlive(pid:number):boolean{
 if(!Number.isSafeInteger(pid)||pid<=0)return false;
 try{
  process.kill(pid,0);
  return true;
 }catch(error){
  return (error as NodeJS.ErrnoException)?.code==='EPERM';
 }
}

/** 清理死进程或超过 6 小时的 ai-distill 临时受管 Agent 文件，严禁触碰用户自有文件（如 `jack-core.md`）。 */
export async function cleanupStaleEphemeralAgyAgents(agentsDir=join(homedir(),'.gemini','config','agents')):Promise<string[]>{
 const removed:string[]=[];
 try{
  const entries=await readdir(agentsDir);
  const now=Date.now();
  for(const entry of entries){
   const match=entry.match(EPHEMERAL_AGY_AGENT_RE);
   if(!match)continue;
   const fullPath=join(agentsDir,entry);
   const pid=Number(match[1]);
   const info=await stat(fullPath).catch(()=>null);
   if(!info||!info.isFile())continue;
   if(!isProcessAlive(pid)||(now-info.mtimeMs)>STALE_EPHEMERAL_AGENT_AGE_MS){
    await rm(fullPath,{force:true}).catch(()=>{});
    removed.push(entry);
   }
  }
 }catch{/* 目录尚未存在时无需清理 */}
 return removed;
}

function buildAgyAgentTools(capabilities?:AgentCapabilities):string[]{
 const tools=['read_file','write_file','edit_file','schedule'];
 if(capabilities?.shell!==false){
  tools.push('run_command','manage_task');
 }
 if(capabilities?.web_search!==false&&capabilities?.web_search!=='disabled'){
  tools.push('search_web');
 }
 return tools;
}

function renderEphemeralAgyAgentMarkdown(params:{
 name:string;
 body:string;
 capabilities?:AgentCapabilities;
 fresh?:boolean;
}):string{
 const toolsYaml=buildAgyAgentTools(params.capabilities).map(t=>`  - ${t}`).join('\n');
 const inheritCustomizations=params.fresh?'true':(params.capabilities?.skills_mode==='none'?'false':'true');
 const inheritMcp=params.fresh?'true':'false';
 return [
  '---',
  `name: ${params.name}`,
  'description: ai-distill managed tier-1 execution role',
  'mainAgent: true',
  'subagent: false',
  `inheritCustomizations: ${inheritCustomizations}`,
  `inheritMcp: ${inheritMcp}`,
  'tools:',
  toolsYaml,
  '---',
  params.body.trim(),
  '',
 ].join('\n');
}

async function writeIsolatedAgyCustomizationExclusions(
 workspaceDir:string,
 allowedSkillNames?:ReadonlySet<string>
):Promise<void>{
 const home=homedir();
 const [hostSkills,excludedPlugins]=await Promise.all([
  collectCustomizationEntryNames([
   join(home,'.gemini','config','skills'),
   join(home,'.agents','skills'),
  ]),
  collectCustomizationEntryNames([
   join(home,'.gemini','config','plugins'),
  ]),
 ]);
 const excludedSkills=allowedSkillNames?.size
  ?hostSkills.filter(name=>!allowedSkillNames.has(name))
  :hostSkills;
 const agentsDir=join(workspaceDir,'.agents');
 await mkdir(agentsDir,{recursive:true,mode:0o700});
 await writeFile(join(agentsDir,'skills.json'),JSON.stringify({exclude:excludedSkills}),{mode:0o600});
 await writeFile(join(agentsDir,'plugins.json'),JSON.stringify({exclude:excludedPlugins}),{mode:0o600});
}

function mergeTokenUsage(previous:unknown,next:unknown):unknown{
 if(!previous||typeof previous!=='object')return next??null;
 if(!next||typeof next!=='object')return previous;
 const out:Record<string,unknown>={...(previous as Record<string,unknown>),...(next as Record<string,unknown>)};
 for(const [key,val] of Object.entries(next as Record<string,unknown>)){
  const prevVal=(previous as Record<string,unknown>)[key];
  if(typeof val==='number'&&typeof prevVal==='number'){
   out[key]=prevVal+val;
  }
 }
 return out;
}

export async function agyLoginStatus(
 binary=defaultAgyBinary(),
 credentialsHome?:string,
 call_id?:string,
 onProcess?:(pid:number|null)=>void,
 signal?:AbortSignal
):Promise<{status:'authenticated'|'unavailable'}>{
 try{
  const result=await executeCliProcess(AGY_SPEC,binary,['--help'],{
   timeout:10000,
   env:agyEnvironment(credentialsHome),
   call_id,
   onProcess,
   signal,
  });
  const text=result.stdout+'\n'+result.stderr;
  return{status:result.code===0&&/Usage of agy/i.test(text)?'authenticated':'unavailable'};
 }catch(error){
  if(signal?.aborted)throw error;
  return{status:'unavailable'};
 }
}

export interface AgyRunOutput<T> {
 result:T;
 session_id:string;
 usage:unknown;
 events_path:string;
 duration_ms:number;
 returned_model:string|null;
 artifacts?:CollectedArtifactFile[];
 telemetry?:AgentTelemetry;
}

export async function runAgy<T>(options:AgyOptions<T>):Promise<AgyRunOutput<T>>{
 return runWithCliTimeoutBoundary(AGY_SPEC,options,runAgyInternal);
}

async function runAgyInternal<T>(options:AgyOptions<T>):Promise<AgyRunOutput<T>>{
 if(options.signal?.aborted)throw new Error('Antigravity执行已取消');
 const workspaceMode=options.workspace_mode??'default';
 const fresh=options.execution_profile==='fresh_authoring'&&workspaceMode==='default';
 const outputFormat=options.output_format??'json';
 const observeMode=options.settle_mode==='observe';
 const session=options.authoring_session;
 if(session&&(!fresh||observeMode||!session.objective.trim()||options.privilege_tier==='high')){
  throw new Error('Antigravity 目标与分支仅支持全量注入的普通出题');
 }
 if(session?.mode==='fork'&&(options.agy_options?.mode||options.agy_options?.new_project||options.agy_options?.settings)){
  throw new Error('Antigravity ACP 分支不支持 print 专用设置');
 }
 if(fresh&&(!options.working_directory||options.isolate_context||options.developer_instructions||outputFormat==='text'||outputFormat==='artifacts'||options.input_files?.length||options.skill_dirs?.length||options.mounts?.length)){
  throw new Error('普通出题执行配置冲突');
 }
 if(options.capabilities?.mcp_servers&&Object.keys(options.capabilities.mcp_servers).length>0){
  throw Object.assign(new Error('Antigravity驱动当前不支持按单次命令内联注入 mcp_servers，请使用 codex 驱动'),{kind:'configuration',reason_code:'unsupported_driver_capability'});
 }
 const binary=options.binary??defaultAgyBinary();
 const resolved=resolveAgyModelAndEffort(options.model,options.reasoning_effort);
 const noTimeout=options.timeout_ms===0||options.timeout_ms===null;
 const call_id=options.call_id??randomUUID(),model=options.model,reasoning_effort=options.reasoning_effort,timeout_ms=noTimeout?0:(options.timeout_ms??30*60*1000),startedAt=Date.now();
 await withLogContext({call_id,provider:'agy',model,reasoning_effort},async()=>logEvent('call.started',{level:'info',operation:'agy_exec',timeout_ms:noTimeout?null:timeout_ms}));

 const started=Date.now();
 const ws=await prepareCliWorkspace(AGY_SPEC,options,call_id);

 // AGY 无路径级只读内核锁：若在 cleanroom 下传入了 direct_ro 且未显式放开 allow_inplace_add_dir，将其安全拷入只读子目录
 const addDirArgs:string[]=[];
 for(let i=0;i<ws.directReadDirs.length;i++){
  const dir=ws.directReadDirs[i]!;
  if(options.agy_options?.allow_inplace_add_dir||workspaceMode==='direct'){
   addDirArgs.push('--add-dir',dir);
  }else{
   await copyRegularFilesRecursive(dir,join(ws.directory,'mounted_ro',`dir_${i+1}`),{readonly:true});
  }
 }
 for(const rwDir of ws.directWriteDirs){
  addDirArgs.push('--add-dir',rwDir);
 }

 const skillNotice=ws.mountedSkills.length>0
  ?`【唯一生效 Skill】本次任务已绑定以下工作区内 Skill 目录：${ws.mountedSkills.map(s=>`\`${s.entry_rel_path}\``).join('、')}（内部引用按各自目录相对路径读取）；禁止读取或使用任何其他未绑定的外部 Skill。`
  :'';
 const chunkedAuthoringHint=fresh||(options.execution_profile==='fresh_authoring'&&workspaceMode==='cleanroom');
 const boundaryInstruction=chunkedAuthoringHint
  ?`【执行环境边界】仅读取当前项目工作区与本次任务目录（${fresh?options.directory:'.'}）内的文件；禁止搜索或读取 ~/.gemini/antigravity/brain 等外部会话记录；禁止读取或调用与本题无关的宿主全局 Skill（~/.agents/skills、~/.gemini/*/skills）及仓库操作 Skill（.agents/skills），仅读取本次提示词明确指定的项目 Skill 及其引用文件。\n【纯文本分片落盘防断流与免转义约束（严禁删减质量与篇幅）】Antigravity 单步流式输出受网关单步时限约束，且将数万字长文内联进 JSON 字符串极易引发转义报错。必须保持题面、rubric、作答思路与标准答案的最高完整度与深度，严禁为缩减单步耗时而删减、压缩或省略任何实质内容；写入 ${ws.resultPath} 时，禁止在单次工具调用中一次性内联全部字段，也禁止将长篇 answer_approach 或 reference_answer 手写转义进 JSON 文件：第 1 步先将题面、表头、answer_requirements、rubric 及本次 delivery.json 的 schema 指定的其余结构字段 写入 ${ws.output}/_part_rubric.json（题面较长时也可单独写纯文本 ${ws.output}/_part_question.txt）；第 2 步将 answer_approach 直接以纯文本（无需 JSON 转义）写入 ${ws.output}/_part_approach.txt；第 3 步起将 reference_answer 按自然章节分 1 至 3 片以纯文本直接写入 ${ws.output}/_part_ref_1.txt（及 _part_ref_2.txt、_part_ref_3.txt）；最后可用简短脚本按文件流读取分片拼装写入 ${ws.resultPath}（若未手动拼装，宿主也会在会话结束时自动无损合并上述分片为 ${ws.resultPath}），核验通过后立即结束会话。`
  :'【执行环境边界】当前为独立沙箱目录。仅读取和操作当前工作目录（.）内的文件；禁止搜索、读取或遍历上层目录（..）、用户主目录（~ / /Users）或任何外部路径（含宿主全局 Skill 目录）。';
 const combinedDeveloperInstructions=[options.developer_instructions?.trim(),skillNotice,boundaryInstruction].filter(Boolean).join('\n\n');
 const effectivePrompt=`<developer_instructions>\n${combinedDeveloperInstructions}\n</developer_instructions>\n\n${options.prompt}`;
 const stdinMessage=JSON.stringify({event:'user',message:{content:session?.mode==='goal'?`/goal ${session.objective}`:effectivePrompt}})+'\n';

 const mergedSettings={
  ...AGY_SCORE_ISOLATION_SETTINGS,
  ...(options.agy_options?.settings??{}),
 };
 const useSandbox=!fresh&&options.capabilities?.network!==true;
 const disableSlashCommands=!session&&options.capabilities?.skills_mode!=='host';

 let ephemeralAgentName:string|undefined;
 let ephemeralAgentFile:string|undefined;
 if((ws.privilegedInstructions||session)&&ws.effectivePrivilegeTier==='highest'){
  const agentsDir=options.agy_options?.agents_dir??join(homedir(),'.gemini','config','agents');
  await cleanupStaleEphemeralAgyAgents(agentsDir);
  await mkdir(agentsDir,{recursive:true,mode:0o700});
  ephemeralAgentName=`ai-distill-run-${process.pid}-${call_id.slice(0,8)}`;
  ephemeralAgentFile=join(agentsDir,`${ephemeralAgentName}.md`);
  await writeFile(
   ephemeralAgentFile,
   renderEphemeralAgyAgentMarkdown({
    name:ephemeralAgentName,
    body:session?[ws.privilegedInstructions,options.prompt].filter(Boolean).join('\n\n'):ws.privilegedInstructions!,
    capabilities:options.capabilities,
    fresh,
   }),
   {mode:0o600},
  );
 }

 const baseArgs=session?.mode==='fork'?[
  'acp','--disable-telemetry','--dangerously-skip-permissions','--agent',ephemeralAgentName!,...addDirArgs,
 ]:[
  ...(session?['--no-server','--settings',JSON.stringify({...mergedSettings,useG1Credits:false})]:[]),
  '--model',resolved.model,
  '--effort',resolved.effort,
  ...(ephemeralAgentName?['--agent',ephemeralAgentName]:[]),
  ...(options.agy_options?.mode?['--mode',options.agy_options.mode]:[]),
  ...(options.agy_options?.new_project?['--new-project']:[]),
  ...addDirArgs,
  '--input-format','stream-json',
  '--output-format','stream-json',
  ...(chunkedAuthoringHint||outputFormat==='text'||outputFormat==='artifacts'?[]:['--json-schema',ws.schemaPath]),
  ...(disableSlashCommands?['--disable-slash-commands']:[]),
  ...(fresh?[]:[
   ...(useSandbox?['--sandbox']:[]),
   '--settings',JSON.stringify(mergedSettings),
  ]),
  '--dangerously-skip-permissions',
  '--print=',
 ];

 const deadline=noTimeout?Infinity:started+timeout_ms;
 const autoResumeAllowed=!session&&options.agy_options?.auto_resume!==false&&!observeMode;
 const maxResumes=autoResumeAllowed?MAX_AGY_TRANSIENT_RESUMES:0;
 const maxColdRetries=autoResumeAllowed?MAX_AGY_COLD_RETRIES:0;
 const stallTimeoutMs=options.agy_options?.stall_timeout_ms??(noTimeout?0:AGY_STALL_TIMEOUT_MS);

 let streamState=createAgyStreamSessionState();
 let accumulatedUsage:unknown=null;
 let totalTurns=0,totalTools=0,resumesUsed=0,coldRetriesUsed=0;
 let invocation!:{stdout:string;stderr:string;code:number|null;stalled?:boolean;timedOut?:boolean};

 const buildTelemetry=(termStatus:AgentTelemetry['termination_status']):AgentTelemetry=>{
  const usageObj=accumulatedUsage&&typeof accumulatedUsage==='object'?(accumulatedUsage as Record<string,unknown>):(streamState.completed_result?.usage as Record<string,unknown>|undefined);
  const rawIn=typeof usageObj?.input_tokens==='number'?usageObj.input_tokens:null;
  const cachedTok=session&&typeof usageObj?.cache_read_tokens==='number'?usageObj.cache_read_tokens:
   typeof usageObj?.cached_input_tokens==='number'?usageObj.cached_input_tokens:null;
  const inTok=session&&rawIn!==null?rawIn+(cachedTok??0):rawIn;
  const outTok=typeof usageObj?.output_tokens==='number'?usageObj.output_tokens:null;
  const reasonTok=session&&typeof usageObj?.thinking_tokens==='number'?usageObj.thinking_tokens:
   typeof usageObj?.reasoning_output_tokens==='number'?usageObj.reasoning_output_tokens:null;
  const totTok=typeof usageObj?.total_tokens==='number'?usageObj.total_tokens:(inTok!==null&&outTok!==null?inTok+outTok:null);
  return{
   termination_status:termStatus,
   exit_code:invocation?.code??null,
   timed_out:Boolean(invocation?.timedOut),
   model_turns:totalTurns,
   tool_calls:totalTools,
   input_tokens:inTok,
   cached_input_tokens:cachedTok,
   uncached_input_tokens:inTok!==null?Math.max(0,inTok-(cachedTok??0)):null,
   output_tokens:outTok,
   reasoning_output_tokens:reasonTok,
   total_tokens:totTok,
   model_context_window:null,
   effective_compaction_window:null,
   peak_call_input_tokens:null,
   resume_count:resumesUsed,
   ...(invocation?.stderr?{stderr:invocation.stderr}:{}),
  };
 };

 const recoverFromDisk=async(reason:string):Promise<AgyRunOutput<T>|undefined>=>{
  if(session||!chunkedAuthoringHint)return undefined;
  try{
   await assembleAgyChunkedOutput(ws.sourceOutput,ws.resultPath,fresh);
   const validated=options.validate(JSON.parse(await readSafeCliResultText(ws.sourceOutput,ws.resultPath,fresh)));
   const duration_ms=Date.now()-started,usage=accumulatedUsage??streamState.completed_result?.usage??null,session_id=streamState.session_id??'';
   withLogContext({call_id,provider:'agy',model,reasoning_effort,...(session_id?{session_id}:{})},()=>{
    logEvent('agy.result_recovered_from_disk',{level:'warn',reason_code:reason});
    logEvent('call.completed',{level:'info',operation:'agy_exec',elapsed_ms:duration_ms,token_usage:usage});
   });
   return{
    result:validated,
    session_id,
    usage,
    events_path:ws.events_path,
    duration_ms,
    returned_model:streamState.returned_model??resolved.model,
    telemetry:buildTelemetry('recovered_from_disk'),
   };
  }catch{return undefined;}
 };

 const extraBinDirs=(options.capabilities?.runtime_read_dirs??[])
  .map(d=>join(d,'bin'))
  .filter(d=>existsSync(d));
 const childEnv=agyEnvironment(options.credentialsHome,{
  scratchDir:!fresh&&(workspaceMode!=='default'||outputFormat==='artifacts')?ws.scratchDir:undefined,
  extraPathDirs:extraBinDirs.length?extraBinDirs:undefined,
 });

 let persisted:{files:CollectedArtifactFile[];symlinkRejected:boolean}={files:[],symlinkRejected:false};
 try{
  if(!fresh&&ws.stagingRoot&&options.capabilities?.skills_mode!=='host'){
   const allowed=new Set(ws.mountedSkills.map(s=>s.name));
   await writeIsolatedAgyCustomizationExclusions(ws.directory,allowed);
  }
  await ws.writeRequestSnapshot({
   argv:baseArgs,
   ...(session?{authoring_mode:session.mode,transport:session.mode==='goal'?'agy-print':'agy-acp'}:{}),
   resolved_model:resolved.model,
   configuration_home:options.credentialsHome??process.env.AGY_HOME??join(homedir(),'.gemini','antigravity-cli'),
  });
  if(session?.mode==='fork'){
   const fork=await runAgyFork({
    binary,args:baseArgs,cwd:ws.directory,env:childEnv,signal:options.signal,
    onProcess:options.onProcess,onKillCleanup:options.onKillCleanup,
    objective:session.objective,model:resolved.model,effort:resolved.effort,
    record:async event=>{await ws.eventsFile.write(JSON.stringify(event)+'\n');},
   });
   streamState.session_id=fork.parentId;
   streamState.returned_model=resolved.model;
   streamState.completed_result={response:fork.response,usage:fork.usage,status:'SUCCESS'};
   totalTurns=fork.turns;
   totalTools=fork.tools;
   invocation={stdout:'',stderr:'',code:0};
  }else for(let attempt=0;attempt<=maxResumes+maxColdRetries;attempt++){
   const resumingSessionId=attempt>0?streamState.session_id:undefined;
   const prevModel=streamState.returned_model;
   streamState=createAgyStreamSessionState();
   if(resumingSessionId)streamState.session_id=resumingSessionId;
   if(prevModel)streamState.returned_model=prevModel;

   const currentArgs=resumingSessionId
    ?[
      '--model',resolved.model,
      '--effort',resolved.effort,
      '--conversation',resumingSessionId,
      ...baseArgs.slice(4),
     ]
    :baseArgs;
   const resumePrompt=chunkedAuthoringHint
    ?`网络连接短暂中断。请先检查当前输出目录（${ws.output}）已落盘的分片或结果文件，在保留已完成内容的基础上从断点继续完成剩余步骤并交付 ${ws.resultPath}，严禁删减篇幅或重头重写已完成部分。`
    :'网络连接短暂中断。请先检查当前工作目录已生成的进度或结果文件，从断点继续完成剩余步骤与本地校验，并按原格式要求返回最终结果。';
   const currentStdin=resumingSessionId
    ?JSON.stringify({event:'user',message:{content:resumePrompt}})+'\n'
    :stdinMessage;

   let eventBuffer='';
   const onStdout=async(chunk:string)=>{
    await ws.eventsFile.write(chunk);
    eventBuffer+=chunk;
    const lines=eventBuffer.split('\n');
    eventBuffer=lines.pop()??'';
    for(const line of lines)ingestAgyStreamLine(streamState,line);
   };

   const remainingTimeout=noTimeout?0:Math.max(1,deadline-Date.now());
   invocation=await withLogContext({call_id,provider:'agy',model,reasoning_effort,...(resumingSessionId?{session_id:resumingSessionId}:{})},()=>executeCliProcess(AGY_SPEC,binary,currentArgs,{
    directory:ws.directory,
    stdinText:currentStdin,
    env:childEnv,
    timeout:remainingTimeout,
    signal:options.signal,
    onStdout,
    captureStdout:false,
    call_id,
    onProcess:options.onProcess,
    onKillCleanup:options.onKillCleanup,
    idleTimeout:stallTimeoutMs>0?stallTimeoutMs:undefined,
    observeNonFatalExit:observeMode,
   }));
   if(invocation.stalled){
    withLogContext({call_id,provider:'agy',model,reasoning_effort,...(streamState.session_id?{session_id:streamState.session_id}:{})},()=>
     logEvent('agy.session_stalled',{level:'warn',idle_timeout_ms:stallTimeoutMs})
    );
   }
   if(eventBuffer.trim()){
    if(invocation.code===0){
     ingestAgyStreamLine(streamState,eventBuffer);
    }else{
     try{
      JSON.parse(eventBuffer.trim());
      ingestAgyStreamLine(streamState,eventBuffer);
     }catch{
      logEvent('agy.truncated_tail_ignored',{level:'warn',exit_code:invocation.code});
     }
    }
   }
   totalTurns+=streamState.agent_turn_count;
   totalTools+=streamState.tool_call_count;
   if(streamState.completed_result?.usage!==undefined){
    accumulatedUsage=mergeTokenUsage(accumulatedUsage,streamState.completed_result.usage);
   }

   const canResume=
    resumesUsed<maxResumes&&
    deadline-Date.now()>1000&&
    isTransientAgyInterruption(streamState,invocation.code,invocation.stderr,options.signal);
   const canColdRetry=
    !canResume&&
    coldRetriesUsed<maxColdRetries&&
    deadline-Date.now()>60_000&&
    isColdStartRetryableAgyError(streamState,invocation.code,invocation.stderr,options.signal);
   if(!canResume&&!canColdRetry)break;
   if(canResume)resumesUsed++;else coldRetriesUsed++;

   const nextAttempt=canResume?resumesUsed:coldRetriesUsed;
   const backoffMs=Math.min(nextAttempt*2000,Math.max(200,Math.floor((deadline-Date.now())/10)));
   withLogContext({call_id,provider:'agy',model,reasoning_effort,...(streamState.session_id?{session_id:streamState.session_id}:{})},()=>
    logEvent(canResume?'agy.session_resuming':'agy.cold_retrying',{level:'warn',resume_attempt:nextAttempt,exit_code:invocation.code??undefined})
   );
   if(canResume){
    await ws.eventsFile.write(JSON.stringify({type:'distill.session_resume',conversation_id:streamState.session_id,attempt:nextAttempt,exit_code:invocation.code})+'\n');
   }
   await abortableDelay(backoffMs,options.signal);
  }
  if(session?.mode==='goal'){
   assertAgyGoalCompleted(invocation.code,streamState);
   await ws.eventsFile.write(JSON.stringify({type:'distill.goal_completed',conversation_id:streamState.session_id})+'\n');
  }
  await ws.eventsFile.close();
  persisted=await ws.persistOutput();
 }catch(error){
  await ws.recordExecutionFailure(error,startedAt);
  if(error instanceof Error&&error.message===`${AGY_SPEC.label}执行超时`){
   const recovered=await recoverFromDisk('agy_timeout');
   if(recovered)return recovered;
  }
  throw error;
 }finally{
  if(ephemeralAgentFile){
   await rm(ephemeralAgentFile,{force:true}).catch(()=>{});
  }
 }
 await ws.cleanupStaging();
 if(!observeMode&&invocation.code!==0){
  const recovered=await recoverFromDisk(invocation.stalled?'agy_stalled':'process_exit_nonzero');
  if(recovered)return recovered;
  await ws.recordNonZeroExit(invocation.code,invocation.stderr,startedAt);
 }

 try{
  const session_id=streamState.session_id??'';
  const completedEvent=streamState.completed_result;
  if(!observeMode){
   if(streamState.malformed_event)throw createCliResultError('Antigravity','invalid_json');
   if(!session_id||!completedEvent||streamState.failed_event){
    const recovered=await recoverFromDisk('incomplete_turn');
    if(recovered)return recovered;
    throw createCliResultError('Antigravity','incomplete_turn');
   }
   if(outputFormat==='artifacts'&&persisted.symlinkRejected)throw createCliResultError('Antigravity','symlink_rejected');
  }

  let value:unknown;
  try{
   if(outputFormat==='artifacts'){
    const lastMessage=typeof completedEvent?.response==='string'?completedEvent.response:'';
    if(lastMessage)await writeFile(ws.cliResultPath,lastMessage,{mode:0o600}).catch(()=>{});
    const payload:ArtifactsOutputPayload={
     output_dir:ws.sourceOutput,
     last_message:lastMessage,
     files:persisted.files,
     ...(persisted.symlinkRejected?{symlink_rejected:true}:{}),
    };
    value=payload;
   }else if(chunkedAuthoringHint){
    if(typeof completedEvent?.response==='string'){
     await writeFile(ws.cliResultPath,completedEvent.response,{mode:0o600});
    }
    await assembleAgyChunkedOutput(ws.sourceOutput,ws.resultPath,fresh);
    const text=await readSafeCliResultText(ws.sourceOutput,ws.resultPath,fresh);
    value=JSON.parse(text);
   }else if(outputFormat==='text'){
    const text=typeof completedEvent?.response==='string'?completedEvent.response:'';
    await writeFile(ws.resultPath,text,{mode:0o600});
    value=text;
   }else if(observeMode&&(invocation.timedOut||invocation.code!==0||!completedEvent||streamState.failed_event)){
    value=completedEvent?.structured_output??null;
   }else{
    if(completedEvent!.structured_output!==undefined){
     value=completedEvent!.structured_output;
     await writeFile(ws.resultPath,JSON.stringify(value),{mode:0o600});
    }else{
     let parsedFromResponse=false;
     if(typeof completedEvent!.response==='string'&&completedEvent!.response.trim()){
      try{
       value=parseAgyJsonResponseText(completedEvent!.response);
       parsedFromResponse=true;
       await writeFile(ws.resultPath,JSON.stringify(value),{mode:0o600});
      }catch{
       parsedFromResponse=false;
      }
     }
     if(!parsedFromResponse){
      try{
       await assembleAgyChunkedOutput(ws.sourceOutput,ws.resultPath,false);
       const text=await readFile(ws.resultPath,'utf8');
       value=JSON.parse(text);
      }catch(fileError){
       if(typeof completedEvent!.response==='string'&&completedEvent!.response.trim()&&(fileError as NodeJS.ErrnoException)?.code==='ENOENT'){
        throw new SyntaxError('invalid json response');
       }
       throw fileError;
      }
     }
    }
   }
  }catch(error){
   const code=error&&typeof error==='object'&&'code'in error?(error as {code?:unknown}).code:undefined;
   throw createCliResultError('Antigravity',code==='ENOENT'?'result_missing':code?'result_read_failed':'invalid_json');
  }

  withLogContext({call_id,provider:'agy',model,reasoning_effort,...(session_id?{session_id}:{})},()=>logEvent('result.parsed',{level:'info'}));
  let validated:T;
  try{
   validated=options.validate(value);
  }catch(error){
   const reason=error&&typeof error==='object'&&'reason_code'in error?(error as {reason_code?:unknown}).reason_code:undefined;
   throw createCliResultError('Antigravity',typeof reason==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(reason)?reason:'result_validation_failed');
  }
  const duration_ms=Date.now()-started;
  const finalUsage=accumulatedUsage??completedEvent?.usage??null;
  const termStatus:AgentTelemetry['termination_status']=invocation.timedOut
   ?'timeout'
   :streamState.recovered_completion
    ?'healed_stream'
    :(invocation.code===0&&completedEvent&&!streamState.failed_event?'completed':'process_failed');

  withLogContext({call_id,provider:'agy',model,reasoning_effort,...(session_id?{session_id}:{})},()=>{
   logEvent('result.validated',{level:'info'});
   logEvent('call.completed',{level:'info',operation:'agy_exec',elapsed_ms:duration_ms,token_usage:finalUsage});
  });
  return{
   result:validated,
   session_id,
   usage:finalUsage,
   events_path:ws.events_path,
   duration_ms,
   returned_model:streamState.returned_model??resolved.model,
   ...(outputFormat==='artifacts'?{artifacts:persisted.files}:{}),
   telemetry:buildTelemetry(termStatus),
  };
 }catch(error){
  const reason=error&&typeof error==='object'&&'reason_code'in error&&(error as {reason_code?:unknown}).reason_code;
  const reason_code=typeof reason==='string'?reason:'result_invalid';
  withLogContext({call_id,provider:'agy',model,reasoning_effort},()=>logEvent('call.failed',{level:'error',operation:'agy_exec',reason_code,...classifyLogError(error)}));
  throw Object.assign(new Error('Antigravity结果缺失、无效或执行未完整结束'),{kind:classifyLogError(error).error_kind,reason_code,retryable:false});
 }
}
