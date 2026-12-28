/**
 * 职责：Codex CLI 客户端：组装 Codex 专属权限配置、登录检查、参数化上下文围栏（`cleanroom`/`direct`、Skill子树、只读挂载、动态MCP、独立`CODEX_HOME`原生会话）与 NDJSON 事件解析；底层进程流控与沙箱管理委托给 `server/agent/cli-runtime.ts`。
 * 核心入口：
 * - `codexLoginStatus()`：检查 ChatGPT 套餐或 API Key 登录状态。
 * - `configureCodexCredentialsHome()`：注册 `CODEX_HOME` 凭证目录读取器。
 * - `runCodex()`：按任务配置选择普通出题项目环境、独立干净工作区或受限沙箱执行，并校验返回结果与归一化遥测。
 * 不变量与修改禁区：
 * - 普通出题默认模式（`fresh_authoring` + `workspace_mode='default'`）在项目工作目录运行并保留完整桌面工具能力。
 * - `SCORE_ISOLATION_CONFIG` 控制受限隔离沙箱的 `codex` 配置项，严禁随意改动其键值。
 */
import {accessSync,constants,existsSync} from 'node:fs';
import {appendFile,chmod,copyFile,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {classifyLogError,logEvent,withLogContext} from '../logging';
import {
 buildSafeCliEnvironment,
 createCliResultError,
 executeCliProcess,
 prepareCliWorkspace,
 readSafeCliResultText,
 runWithCliTimeoutBoundary,
 unlockStagingPermissionsRecursive,
 type AgentTelemetry,
 type ArtifactsOutputPayload,
 type CliClientOptions,
 type CliRuntimeSpec,
 type CollectedArtifactFile,
} from '../agent/cli-runtime';
import {findFirstRolloutJsonl,parseNativeCodexSessionRollout} from './trajectory';
import {runCodexAuthoringSession} from './authoring-session';

export type CodexOptions<T>=CliClientOptions<T>;

/** 评分只使用本次输入；记忆在所有调用中统一关闭，评分还关闭其他宿主上下文入口。（指纹锁死常量，严禁修改键值） */
export const SCORE_ISOLATION_CONFIG={
 'features.skip_host_skill_discovery':true,
 'features.skill_search':false,'features.plugins':false,'features.apps':false,
 'features.hooks':false,'features.multi_agent':false,'features.shell_snapshot':false,
 'features.browser_use':false,'features.computer_use':false,
 'features.shell_tool':true,'features.unified_exec':true,
 'project_doc_max_bytes':0,'mcp_servers':{},'web_search':'disabled',
};

const CODEX_SPEC:CliRuntimeSpec={
 provider:'codex',
 label:'Codex',
 cliOperation:'codex_cli',
 execOperation:'codex_exec',
 tempPrefix:'ai-distill-codex-',
};

const bundledCodex='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const defaultBinary=process.env.CODEX_BIN??(process.platform==='darwin'&&existsSync(bundledCodex)?bundledCodex:process.platform==='win32'?'codex.exe':'codex');
let credentialsHomeProvider:(()=>Promise<string|undefined>)|undefined;

// macOS 登录 shell 会经 path_helper 将 /usr/bin/python3 (3.9) 排回首位。
// 该解释器解析长中文源码可能在多字节字符中间误报 Non-UTF-8。
function authorPythonDir(){
 if(process.platform!=='darwin')return;
 const prefix=process.arch==='arm64'?'/opt/homebrew':'/usr/local';
 const dir=join(prefix,'opt/python@3.12/libexec/bin');
 try{
  accessSync(join(dir,'python3'),constants.X_OK);
  return dir;
 }catch{
  return;
 }
}

export function configureCodexCredentialsHome(provider:()=>Promise<string|undefined>){
 credentialsHomeProvider=provider;
}

function codexEnvironment(credentialsHome?:string,options:{
 allowApiKey?:boolean;
 isolatedHomeEnv?:string;
 scratchDir?:string;
 extraPathDirs?:string[];
}={}){
 const extraKeys=['CODEX_HOME',...(options.allowApiKey?['OPENAI_API_KEY','CODEX_API_KEY']:[])];
 const overrides:Record<string,string|undefined>={};
 if(options.isolatedHomeEnv){
  overrides.HOME=options.isolatedHomeEnv;
 }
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
  extraKeys,
  credentialEnvKey:'CODEX_HOME',
  credentialsHome,
  overrides:Object.keys(overrides).length?overrides:undefined,
 });
}

function formatTomlConfigValue(val:unknown):string{
 if(typeof val==='number'&&Number.isFinite(val))return String(val);
 if(typeof val==='boolean')return val?'true':'false';
 return JSON.stringify(val);
}

function buildMcpConfigArgs(mcpServers:NonNullable<NonNullable<CodexOptions<any>['capabilities']>['mcp_servers']>):string[]{
 const out:string[]=[];
 for(const [rawName,srv] of Object.entries(mcpServers)){
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(rawName))throw new Error(`MCP服务名称无效: ${rawName}`);
  if(!srv?.command?.trim())throw new Error(`MCP服务缺少启动命令: ${rawName}`);
  out.push('-c',`mcp_servers.${rawName}.command=${JSON.stringify(srv.command)}`);
  if(srv.args)out.push('-c',`mcp_servers.${rawName}.args=${JSON.stringify(srv.args)}`);
  out.push('-c',`mcp_servers.${rawName}.enabled=${srv.enabled===false?'false':'true'}`);
  out.push('-c',`mcp_servers.${rawName}.default_tools_approval_mode=${JSON.stringify(srv.approval_mode??'approve')}`);
  if(typeof srv.startup_timeout_sec==='number'&&Number.isFinite(srv.startup_timeout_sec)){
   out.push('-c',`mcp_servers.${rawName}.startup_timeout_sec=${Math.max(1,Math.trunc(srv.startup_timeout_sec))}`);
  }
  if(typeof srv.tool_timeout_sec==='number'&&Number.isFinite(srv.tool_timeout_sec)){
   out.push('-c',`mcp_servers.${rawName}.tool_timeout_sec=${Math.max(1,Math.trunc(srv.tool_timeout_sec))}`);
  }
  if(srv.env){
   for(const [ek,ev] of Object.entries(srv.env)){
    if(!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(ek))throw new Error(`MCP环境变量名无效: ${ek}`);
    out.push('-c',`mcp_servers.${rawName}.env.${ek}=${JSON.stringify(ev)}`);
   }
  }
 }
 return out;
}

export async function codexLoginStatus(
 binary=defaultBinary,
 credentialsHome?:string,
 call_id?:string,
 onProcess?:(pid:number|null)=>void,
 signal?:AbortSignal,
 allowApiKey=false
):Promise<{status:'chatgpt'|'api_key'|'unavailable'}>{
 try{
  const result=await executeCliProcess(CODEX_SPEC,binary,['login','status'],{
   timeout:10000,
   env:codexEnvironment(credentialsHome,{allowApiKey}),
   call_id,
   onProcess,
   signal,
  });
  const text=result.stdout+'\n'+result.stderr;
  return{status:result.code!==0?'unavailable':/Logged in using ChatGPT/i.test(text)?'chatgpt':/Logged in using an API key/i.test(text)?'api_key':'unavailable'};
 }catch(error){
  if(signal?.aborted)throw error;
  return{status:'unavailable'};
 }
}

export interface CodexRunOutput<T> {
 result:T;
 session_id:string;
 usage:unknown;
 events_path:string;
 duration_ms:number;
 returned_model?:string|null;
 artifacts?:CollectedArtifactFile[];
 native_session_path?:string|null;
 telemetry?:AgentTelemetry;
}

export async function runCodex<T>(options:CodexOptions<T>):Promise<CodexRunOutput<T>>{
 return runWithCliTimeoutBoundary(CODEX_SPEC,options,runCodexInternal);
}

async function runCodexInternal<T>(options:CodexOptions<T>):Promise<CodexRunOutput<T>>{
 if(options.signal?.aborted)throw new Error('Codex执行已取消');
 const workspaceMode=options.workspace_mode??'default';
 const fresh=options.execution_profile==='fresh_authoring'&&workspaceMode==='default';
 const session=options.authoring_session;
 if(session&&(!fresh||options.privilege_tier==='high'||options.settle_mode==='observe')){
  throw new Error('Codex 原生作者会话仅支持 highest 普通出题');
 }
 const projectDelivery=options.execution_profile==='project_delivery';
 const outputFormat=options.output_format??'json';
 const observeMode=options.settle_mode==='observe';
 if(fresh&&(!options.working_directory||options.isolate_context||options.developer_instructions||outputFormat==='text'||outputFormat==='artifacts'||options.input_files?.length||options.skill_dirs?.length||options.mounts?.length)){
  throw new Error('普通出题执行配置冲突');
 }
 const binary=options.binary??defaultBinary;
 const allowApiKey=options.codex_options?.auth_policy==='allow_api_key';
 const noTimeout=options.timeout_ms===0||options.timeout_ms===null;
 const call_id=options.call_id??randomUUID(),model=options.model,reasoning_effort=options.reasoning_effort,timeout_ms=noTimeout?0:(options.timeout_ms??30*60*1000),startedAt=Date.now();
 await withLogContext({call_id,provider:'codex',model,reasoning_effort},async()=>logEvent('call.started',{level:'info',operation:'codex_exec',timeout_ms:noTimeout?null:timeout_ms}));
 let credentialsHome:string|undefined;
 try{
  credentialsHome=options.credentialsHome??await credentialsHomeProvider?.();
  if(options.signal?.aborted)throw options.signal.reason;
 }catch(error){
  withLogContext({call_id,provider:'codex',model,reasoning_effort},()=>logEvent('call.failed',{level:'error',operation:'codex_exec',reason_code:'credentials_lookup_failed',...classifyLogError(error)}));
  throw Object.assign(new Error('Codex执行准备失败'),{kind:'configuration',reason_code:'credentials_lookup_failed'});
 }
 const login=await codexLoginStatus(binary,credentialsHome,call_id,options.onProcess,options.signal,allowApiKey);
 if(options.signal?.aborted)throw options.signal.reason;
 const isAuthenticated=allowApiKey?(login.status==='chatgpt'||login.status==='api_key'):login.status==='chatgpt';
 await withLogContext({call_id,provider:'codex',model,reasoning_effort},async()=>logEvent('auth.checked',{level:isAuthenticated?'info':'error',operation:'codex_login',process_state:isAuthenticated?'authenticated':'unavailable'}));
 if(!isAuthenticated){
  const authMsg=allowApiKey?'Codex需要有效的登录凭证':'Codex需要有效的ChatGPT套餐登录';
  await withLogContext({call_id,provider:'codex',model,reasoning_effort},async()=>logEvent('call.failed',{level:'error',operation:'codex_exec',reason_code:'authentication_required',...classifyLogError(new Error(authMsg))}));
  throw Object.assign(new Error(authMsg),{kind:'authentication',reason_code:'authentication_required'});
 }

 const started=Date.now();
 const ws=await prepareCliWorkspace(CODEX_SPEC,options,call_id);
 let standaloneCodexHome='';
 let isolatedCodexHome='';
 let modelInstructionsPath:string|undefined;
 let cleanupModelInstructions=false;

 try{
  if(session||(!fresh&&options.codex_options?.session_mode==='isolated_home')){
   if(ws.stagingRoot){
    isolatedCodexHome=join(ws.stagingRoot,'codex_home');
    await mkdir(isolatedCodexHome,{recursive:true,mode:0o700});
   }else{
    standaloneCodexHome=await realpath(await mkdtemp(join(tmpdir(),'ai-distill-codex-home-')));
    isolatedCodexHome=standaloneCodexHome;
   }
   const hostCodexHome=credentialsHome??process.env.CODEX_HOME??join(homedir(),'.codex');
   const hostAuth=join(hostCodexHome,'auth.json');
   if(existsSync(hostAuth)){
    const dstAuth=join(isolatedCodexHome,'auth.json');
    await copyFile(hostAuth,dstAuth);
    await chmod(dstAuth,0o600);
   }
  }

  const disableHostTools=options.codex_options?.disable_host_tools===true;
  const filesystem:Record<string,string>={':root':'deny'};
  if(options.codex_options?.omit_minimal_read!==true)filesystem[':minimal']='read';
  for(const rtDir of options.capabilities?.runtime_read_dirs??[]){
   if(rtDir)filesystem[rtDir]='read';
  }
  filesystem[ws.directory]='read';
  for(const roDir of ws.directReadDirs)filesystem[roDir]='read';
  if(!disableHostTools&&options.codex_options?.host_output_writable!==false)filesystem[ws.output]='write';
  if(!disableHostTools&&ws.scratchDir)filesystem[ws.scratchDir]='write';
  if(!disableHostTools){
   for(const rwDir of ws.directWriteDirs)filesystem[rwDir]='write';
  }
  if(isolatedCodexHome)filesystem[isolatedCodexHome]='write';
  if(process.platform==='win32'){
   for(const runtime of [process.execPath,Bun.which('pwsh.exe'),Bun.which('node.exe')]){
    if(runtime)filesystem[dirname(runtime)]??='read';
   }
  }
  const table=`{${Object.entries(filesystem).map(([key,value])=>`${JSON.stringify(key)}=${JSON.stringify(value)}`).join(',')}}`;

  const caps=options.capabilities;
  const allowNetwork=caps?.network===true;
  const skillsMode=caps?.skills_mode??(ws.mountedSkills.length>0?'scoped':undefined);
  const skipHostSkills=fresh||(skillsMode==='none'||skillsMode==='scoped');

  const isolationArgs=[
   ...(skipHostSkills&&!options.isolate_context?['-c','features.skip_host_skill_discovery=true','-c','features.skill_search=false']:[]),
   ...(!fresh&&process.platform==='win32'?['-c','windows.sandbox="mxc"']:[]),
   ...(options.isolate_context?Object.entries(SCORE_ISOLATION_CONFIG).flatMap(([key,value])=>['-c',`${key}=${JSON.stringify(value)}`]):[]),
  ];

  const capabilityOverrideArgs:string[]=[];
  if(caps?.shell===false){
   capabilityOverrideArgs.push('-c','features.shell_tool=false','-c','features.unified_exec=false','-c','features.unified_exec_tty=false');
  }
  if(disableHostTools){
   capabilityOverrideArgs.push(
    '-c','features.view_image=false',
    '-c','features.image_generation=false',
    '-c','features.sleep_tool=false',
    '-c','features.goals=false',
    '-c','features.plugins=false',
    '-c','features.apps=false',
    '-c','features.hooks=false',
    '-c','features.multi_agent=false',
    '-c','features.browser_use=false',
    '-c','features.computer_use=false',
    '-c','features.shell_snapshot=false',
   );
  }
  if(caps?.web_search!==undefined){
   const wsVal=caps.web_search===true?'live':caps.web_search===false?'disabled':caps.web_search;
   capabilityOverrideArgs.push('-c',`web_search=${JSON.stringify(wsVal)}`);
  }else if(projectDelivery){
   capabilityOverrideArgs.push('-c','web_search="live"');
  }
  if(!fresh){
   if(caps?.load_project_docs===true||ws.generatedAgentsMd){
    capabilityOverrideArgs.push('-c','project_doc_max_bytes=32768');
   }else if(caps?.load_project_docs===false&&!options.isolate_context){
    capabilityOverrideArgs.push('-c','project_doc_max_bytes=0');
   }
  }
  if(caps?.mcp_servers&&Object.keys(caps.mcp_servers).length>0){
   capabilityOverrideArgs.push(...buildMcpConfigArgs(caps.mcp_servers));
  }
  if(options.codex_options?.config_overrides){
   for(const [k,v] of Object.entries(options.codex_options.config_overrides)){
    if(v!==undefined)capabilityOverrideArgs.push('-c',`${k}=${formatTomlConfigValue(v)}`);
   }
  }

  if(ws.privilegedInstructions&&ws.effectivePrivilegeTier==='highest'){
   const instDir=ws.scratchDir||ws.sourceOutput;
   modelInstructionsPath=join(instDir,`model_instructions_${call_id.slice(0,8)}.md`);
   await writeFile(modelInstructionsPath,`${ws.privilegedInstructions}\n`,{mode:0o600});
   cleanupModelInstructions=!ws.scratchDir;
  }

  const pythonDir=fresh?authorPythonDir():undefined;
  const authorShellArgs=pythonDir?['-c','allow_login_shell=false','-c','features.shell_snapshot=false']:[];
  const useEphemeral=!isolatedCodexHome;
  if(session&&!modelInstructionsPath)throw new Error('原生作者会话缺少完整 Skill');
  const args=session?[
   'app-server','--stdio','--enable','goals',
   ...authorShellArgs,
   '-c','features.memories=false','-c','features.skip_host_skill_discovery=true',
   '-c','model_instructions_file='+JSON.stringify(modelInstructionsPath),
   '-c','model_reasoning_effort='+JSON.stringify(options.reasoning_effort),
  ]:[
   'exec',
   ...(fresh?['--dangerously-bypass-approvals-and-sandbox']:['--ignore-user-config','--ignore-rules']),
   ...(useEphemeral?['--ephemeral']:[]),
   '--skip-git-repo-check',
   '--cd',ws.directory,
   '--model',options.model,
   '--json',
   '--color','never',
   ...(fresh||outputFormat==='text'||outputFormat==='artifacts'?[]:['--output-schema',ws.schemaPath]),
   '--output-last-message',ws.cliResultPath,
   ...(fresh?[]:[
    '-c','default_permissions="distill_role"',
    '-c',`permissions.distill_role.filesystem=${table}`,
    '-c',`permissions.distill_role.network.enabled=${allowNetwork?'true':'false'}`,
    '-c','approval_policy="never"',
   ]),
   '-c','features.memories=false',
   '-c',`model_reasoning_effort=${JSON.stringify(options.reasoning_effort)}`,
   ...(modelInstructionsPath?['-c',`model_instructions_file=${JSON.stringify(modelInstructionsPath)}`]:[]),
   ...isolationArgs,
   ...authorShellArgs,
   ...capabilityOverrideArgs,
   ...(options.developer_instructions?['-c',`developer_instructions=${JSON.stringify(options.developer_instructions)}`]:[]),
   ...(options.codex_options?.extra_args??[]),
   '-',
  ];

  const skillGuidePrefix=
   ws.mountedSkills.length>0&&!ws.mountedSkills.some(s=>options.prompt.includes(s.entry_rel_path))
    ?`【绑定 Skill 入口】执行前请先读取当前工作区绑定的 Skill 规范：${ws.mountedSkills.map(s=>`\`${s.entry_rel_path}\``).join('、')}（内部相对引用均按各自目录解析）。\n\n`
    :'';
  const effectiveStdin=skillGuidePrefix+options.prompt;

  let eventBuffer='',session_id:string|undefined,completed:Record<string,any>|undefined,malformedEvent=false,failedEvent=false;
  let observedTurns=0,observedToolCalls=0;
  let sumInTok=0,sumCachedTok=0,sumOutTok=0,sumReasonTok=0,sawTurnUsage=false;
  const parseEvent=(line:string)=>{
   if(!line.trim())return;
   try{options.codex_options?.on_event_line?.(line);}catch{/* 忽略外部流式事件回调异常 */}
   try{
    const event=JSON.parse(line),type=event.type;
    if(type==='thread.started'&&typeof event.thread_id==='string')session_id=event.thread_id;
    else if(type==='item.completed'&&event.item&&typeof event.item==='object'){
     const itType=String(event.item.type??'');
     if(itType==='command_execution'||itType==='mcp_tool_call'||itType==='web_search'||itType==='file_change'){
      observedToolCalls+=1;
     }
    }else if(type==='turn.completed'){
     completed=event;
     observedTurns+=1;
     if(event.usage&&typeof event.usage==='object'){
      sawTurnUsage=true;
      sumInTok+=Number(event.usage.input_tokens??0);
      sumCachedTok+=Number(event.usage.cached_input_tokens??0);
      sumOutTok+=Number(event.usage.output_tokens??0);
      sumReasonTok+=Number(event.usage.reasoning_output_tokens??0);
     }
    }else if(type==='turn.failed'||type==='error'&&!/^Reconnecting\.\.\./.test(event.message??''))failedEvent=true;
    if(type==='thread.started')logEvent('codex.thread_started',{level:'info'});
    else if(type==='turn.started')logEvent('codex.turn_started',{level:'info'});
    else if(type==='turn.completed')logEvent('codex.turn_completed',{level:'info',token_usage:event.usage});
    else if(type==='turn.failed'||type==='error')logEvent('codex.event_failed',{level:'warn',event_type:type});
   }catch{
    malformedEvent=true;
    logEvent('codex.event_parse_failed',{level:'warn',event_type:'malformed'});
   }
  };
  const onStdout=async(chunk:string)=>{
   await ws.eventsFile.write(chunk);
   eventBuffer+=chunk;
   const lines=eventBuffer.split('\n');
   eventBuffer=lines.pop()??'';
   for(const line of lines)parseEvent(line);
  };

  const effectiveCredHome=isolatedCodexHome||credentialsHome;
  const bundledSiblingBinDir=resolve(dirname(binary),'../../../bin');
  const extraBinDirs=[
   ...(pythonDir?[pythonDir]:[]),
   ...(existsSync(bundledSiblingBinDir)?[bundledSiblingBinDir]:[]),
   ...(caps?.runtime_read_dirs??[])
    .map(d=>join(d,'bin'))
    .filter(d=>existsSync(d)),
  ];
  const childEnv=codexEnvironment(effectiveCredHome,{
   allowApiKey,
   isolatedHomeEnv:isolatedCodexHome&&options.codex_options?.isolate_home_env!==false?isolatedCodexHome:undefined,
   scratchDir:!fresh&&(workspaceMode!=='default'||outputFormat==='artifacts')?ws.scratchDir:undefined,
   extraPathDirs:extraBinDirs.length?extraBinDirs:undefined,
  });

  let invocation!:{stdout:string;stderr:string;code:number|null;stalled?:boolean;timedOut?:boolean};
  let persisted:{files:CollectedArtifactFile[];symlinkRejected:boolean}={files:[],symlinkRejected:false};
  let nativeSessionArchivedPath:string|null=null;
  let nativeParsed:ReturnType<typeof parseNativeCodexSessionRollout>|undefined;

  try{
   const rawStallMs=options.codex_options?.stall_timeout_ms??(noTimeout?0:35*60_000);
   const idleTimeout=rawStallMs>0?(timeout_ms>0?Math.min(timeout_ms,rawStallMs):rawStallMs):undefined;
   const sanitizedArgv=args.map(arg=>/^mcp_servers\.[A-Za-z0-9_-]+\.env\.[A-Za-z_][A-Za-z0-9_]*=/.test(arg)?`${arg.split('=')[0]}="[REDACTED]"`:arg);
   await ws.writeRequestSnapshot({
    argv:sanitizedArgv,
    configuration_home:effectiveCredHome??process.env.CODEX_HOME??join(homedir(),'.codex'),
    idle_timeout_ms:session?null:idleTimeout??null,
   });
   if(session){
    await runCodexAuthoringSession({
     binary,args,cwd:ws.directory,outputDir:ws.output,env:childEnv,
     signal:options.signal,onProcess:options.onProcess,onKillCleanup:options.onKillCleanup,
     model,effort:reasoning_effort,...session,context:options.prompt,onEvent:onStdout,
    });
    invocation={code:0,stdout:'',stderr:''};
   }else invocation=await withLogContext({call_id,provider:'codex',model,reasoning_effort},()=>executeCliProcess(CODEX_SPEC,binary,args,{
    directory:ws.directory,
    stdinText:effectiveStdin,
    env:childEnv,
    timeout:timeout_ms,
    idleTimeout,
    signal:options.signal,
    onStdout,
    captureStdout:false,
    call_id,
    onProcess:options.onProcess,
    onKillCleanup:options.onKillCleanup,
    observeNonFatalExit:observeMode,
   }));
   if(eventBuffer)parseEvent(eventBuffer);
   await ws.eventsFile.close();
   persisted=await ws.persistOutput();

   if(isolatedCodexHome&&!session){
    const rolloutPath=await findFirstRolloutJsonl(join(isolatedCodexHome,'sessions'));
    if(rolloutPath){
     const rawSession=await readFile(rolloutPath,'utf8');
     const scrubWorkRoot=ws.stagingRoot||options.codex_options?.scrub_work_root||undefined;
     const realScrubWorkRoot=scrubWorkRoot?await realpath(scrubWorkRoot).catch(()=>scrubWorkRoot):undefined;
     nativeParsed=parseNativeCodexSessionRollout(rawSession,{
      fallbackModel:model,
      workspaceDir:ws.directory,
      realWorkspaceDir:ws.directory,
      workRoot:scrubWorkRoot,
      realWorkRoot:realScrubWorkRoot,
      hostHome:homedir(),
      repoRoot:resolve(process.cwd()),
     });
     nativeSessionArchivedPath=join(ws.sourceOutput,'codex_session.jsonl');
     await writeFile(nativeSessionArchivedPath,nativeParsed.sanitizedSessionJsonl,{mode:0o600});
    }
   }
  }catch(error){
   await ws.recordExecutionFailure(error,startedAt);
   throw error;
  }
  await ws.cleanupStaging();

  if(!observeMode&&invocation.stalled){
   try{await appendFile(ws.events_path,JSON.stringify({type:'distill.stalled',stderr:invocation.stderr.trim().slice(-4096)})+'\n');}catch{/* 忽略私有事件补写失败 */}
   withLogContext({call_id,provider:'codex',model,reasoning_effort},()=>logEvent('call.failed',{level:'error',operation:'codex_exec',reason_code:'codex_stalled',error_kind:'timeout',retryable:true,elapsed_ms:Date.now()-startedAt}));
   throw Object.assign(new Error('Codex输出静默卡死超时'),{kind:'timeout',reason_code:'codex_stalled',retryable:true});
  }
  if(!observeMode&&invocation.code!==0){
   await ws.recordNonZeroExit(invocation.code,invocation.stderr,startedAt);
  }

  try{
   if(!observeMode){
    if(malformedEvent)throw createCliResultError('Codex','invalid_json');
    if(typeof session_id!=='string'||!completed||failedEvent)throw createCliResultError('Codex','incomplete_turn');
    if(outputFormat==='artifacts'&&persisted.symlinkRejected)throw createCliResultError('Codex','symlink_rejected');
   }

   let value:unknown;
   try{
    if(outputFormat==='artifacts'){
     const lastMessage=await readFile(ws.cliResultPath,'utf8').catch(()=>'');
     const payload:ArtifactsOutputPayload={
      output_dir:ws.sourceOutput,
      last_message:lastMessage,
      files:persisted.files,
      ...(persisted.symlinkRejected?{symlink_rejected:true}:{}),
     };
     value=payload;
    }else if(observeMode&&(invocation.timedOut||invocation.stalled||invocation.code!==0||!completed||failedEvent)){
     const rawText=await readFile(ws.resultPath,'utf8').catch(()=>'');
     value=outputFormat==='text'?rawText:(rawText?JSON.parse(rawText):null);
    }else{
     const text=await readSafeCliResultText(ws.sourceOutput,ws.resultPath,fresh);
     value=outputFormat==='text'?text:JSON.parse(text);
    }
   }catch(error){
    if(observeMode&&outputFormat!=='artifacts'){
     value=outputFormat==='text'?'':null;
    }else{
     const code=error&&typeof error==='object'&&'code'in error?(error as {code?:unknown}).code:undefined;
     throw createCliResultError('Codex',code==='ENOENT'?'result_missing':code?'result_read_failed':'invalid_json');
    }
   }

   withLogContext({call_id,provider:'codex',model,reasoning_effort,session_id:session_id??''},()=>logEvent('result.parsed',{level:'info'}));
   let validated:T;
   try{
    validated=options.validate(value);
   }catch(error){
    const reason=error&&typeof error==='object'&&'reason_code'in error?(error as {reason_code?:unknown}).reason_code:undefined;
    throw createCliResultError('Codex',typeof reason==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(reason)?reason:'result_validation_failed');
   }

   const duration_ms=Date.now()-started;
   const finalUsage=(session?undefined:completed?.usage)??(sawTurnUsage?{
    input_tokens:sumInTok,
    cached_input_tokens:sumCachedTok,
    output_tokens:sumOutTok,
    ...(sumReasonTok>0?{reasoning_output_tokens:sumReasonTok}:{}),
    total_tokens:sumInTok+sumOutTok,
   }:null);

   const inTok=nativeParsed?.inputTokens??(sawTurnUsage?sumInTok:null);
   const cachedTok=nativeParsed?.cachedInputTokens??(sawTurnUsage?sumCachedTok:null);
   const outTok=nativeParsed?.outputTokens??(sawTurnUsage?sumOutTok:null);
   const reasonTok=nativeParsed?.reasoningOutputTokens??(sawTurnUsage&&completed?.usage?.reasoning_output_tokens!==undefined?sumReasonTok:null);
   const totTok=nativeParsed?.totalTokens??(inTok!==null&&outTok!==null?inTok+outTok:null);
   const uncachedTok=nativeParsed?.uncachedInputTokens??(inTok!==null?Math.max(0,inTok-(cachedTok??0)):null);
   const termStatus:AgentTelemetry['termination_status']=invocation.timedOut||invocation.stalled
    ?'timeout'
    :(invocation.code===0&&completed&&!failedEvent&&!malformedEvent?'completed':'process_failed');

   const telemetry:AgentTelemetry={
    termination_status:termStatus,
    exit_code:invocation.code,
    timed_out:Boolean(invocation.timedOut||invocation.stalled),
    model_turns:nativeParsed?.modelTurns??observedTurns,
    tool_calls:nativeParsed?.toolCalls??observedToolCalls,
    input_tokens:inTok,
    cached_input_tokens:cachedTok,
    uncached_input_tokens:uncachedTok,
    output_tokens:outTok,
    reasoning_output_tokens:reasonTok,
    total_tokens:totTok,
    model_context_window:nativeParsed?.modelContextWindow??null,
    effective_compaction_window:nativeParsed?.effectiveCompactionWindow??null,
    peak_call_input_tokens:nativeParsed?.peakCallInputTokens??null,
    resume_count:0,
    ...(nativeParsed?.perTurnUsage?{per_turn_usage:nativeParsed.perTurnUsage}:{}),
    ...(nativeParsed?.normalizedJsonl!==undefined?{normalized_trajectory_jsonl:nativeParsed.normalizedJsonl}:{}),
    ...(invocation.stderr?{stderr:invocation.stderr}:{}),
   };

   const resolvedSessionId=session_id??'';
   withLogContext({call_id,provider:'codex',model,reasoning_effort,...(resolvedSessionId?{session_id:resolvedSessionId}:{})},()=>{
    logEvent('result.validated',{level:'info'});
    logEvent('call.completed',{level:'info',operation:'codex_exec',elapsed_ms:duration_ms,token_usage:finalUsage});
   });
   return{
    result:validated,
    session_id:resolvedSessionId,
    usage:finalUsage,
    events_path:ws.events_path,
    duration_ms,
    returned_model:nativeParsed?.returnedModel??null,
    ...(outputFormat==='artifacts'?{artifacts:persisted.files}:{}),
    ...(nativeSessionArchivedPath?{native_session_path:nativeSessionArchivedPath}:{}),
    telemetry,
   };
  }catch(error){
   const reason=error&&typeof error==='object'&&'reason_code'in error&&(error as {reason_code?:unknown}).reason_code;
   const reason_code=typeof reason==='string'?reason:'result_invalid';
   withLogContext({call_id,provider:'codex',model,reasoning_effort},()=>logEvent('call.failed',{level:'error',operation:'codex_exec',reason_code,...classifyLogError(error)}));
   throw Object.assign(new Error('Codex结果缺失、无效或执行未完整结束'),{kind:classifyLogError(error).error_kind,reason_code,retryable:false});
  }
 }finally{
  if(cleanupModelInstructions&&modelInstructionsPath){
   await rm(modelInstructionsPath,{force:true}).catch(()=>{});
  }
  if(standaloneCodexHome){
   await unlockStagingPermissionsRecursive(standaloneCodexHome);
   await rm(standaloneCodexHome,{recursive:true,force:true}).catch(()=>{});
  }
 }
}
