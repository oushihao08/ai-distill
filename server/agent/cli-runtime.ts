/**
 * 职责：为多 CLI Agent 驱动（Codex、Antigravity 等）提供统一的子进程流控、环境净化、参数化上下文沙箱（独立文件夹/Skill子树/文件与目录挂载）与安全产物读取底座。
 * 核心入口：
 * - `executeCliProcess()`：带 64MiB/4MiB 流缓冲、进程组 `-pid SIGKILL` 强杀、超时/取消控制及可选非致命观测模式（`observeNonFatalExit`）的 CLI 子进程执行器。
 * - `prepareCliWorkspace()`：准备默认沙箱、独立干净上下文工作区（`cleanroom`）或指定工作目录（`direct`），完成 `skill_dirs` 子树只读挂载、`mounts` 文件/目录挂载、多级/二进制 `input_files` 写入及防软链产物回收。
 * - `copyRegularFilesRecursive()` / `assertNoSymlinksInTree()`：递归 `lstat` 拦截符号链接的安全文件拷贝与校验。
 * - `readSafeCliResultText()`：带 `O_NOFOLLOW` 与 32MiB 上限的产物文本安全读取。
 * - `runWithCliTimeoutBoundary()`：外层总超时控制与统一错误码包装。
 * 不变量与修改禁区：
 * - 子进程环境变量仅转发白名单与显式凭证目录，严禁透传 `DATABASE_URL` 或未授权模型 API 密钥。
 * - `readSafeCliResultText(sourceOutput, resultPath, fresh)` 文件路径与函数签名不可变更（`authoring/executor.ts` 动态生成 `render-package.cjs` 直接引用）。
 */
import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {isUtf8} from 'node:buffer';
import {constants} from 'node:fs';
import {appendFile,chmod,cp,lstat,mkdir,mkdtemp,open,readdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,posix,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import type {PerTurnContextUsage} from '../codex/trajectory';
import {classifyLogError,logEvent,withLogContext} from '../logging';

export type AgentWorkspaceMode='default'|'cleanroom'|'direct';
export type AgentSettleMode='strict'|'observe';
export type AgentPrivilegeTier='highest'|'high';
export const DEFAULT_AGENT_PRIVILEGE_TIER:AgentPrivilegeTier='highest';
export type AgentSkillInput=string|{path:string;name?:string};

export interface AgentMountSpec {
 /** 宿主机源路径（文件或目录，支持绝对路径或相对当前仓库的工作路径）。 */
 source:string;
 /** 工作区内挂载相对路径（`copy_*` 模式必填，如 `'refs/ALE数据交付标准.md'` 或 `'input/raw'`；`direct_*` 模式可选）。 */
 target?:string;
 /**
  * 挂载模式（默认 `'copy_ro'`）：
  * - `'copy_ro'`：校验无符号链接后拷入工作区并设为只读（文件 `0o444` / 目录 `0o555`）；
  * - `'copy_rw'`：校验无符号链接后拷入工作区并保持可读写；
  * - `'direct_ro'`：原地只读白名单授权（Codex 写入 `permissions.distill_role.filesystem='read'`，大目录零拷贝；AGY 无内核只读锁时自动拷入或按需 `--add-dir`）；
  * - `'direct_rw'`：原地可读写授权（如外置 `output` 或外置 `scratch` 目录）。
  */
 mode?:'copy_ro'|'copy_rw'|'direct_ro'|'direct_rw';
}

export interface AgentMcpServerSpec {
 command:string;
 args?:string[];
 env?:Record<string,string>;
 enabled?:boolean;
 startup_timeout_sec?:number;
 tool_timeout_sec?:number;
 approval_mode?:'approve'|'prompt'|'deny';
}

export interface AgentCapabilities {
 /** 是否启用本地 shell / 终端命令执行（默认 true）。 */
 shell?:boolean;
 /** 是否开启沙箱外网连接（受限模式默认 false）。 */
 network?:boolean;
 /** 内置网页搜索模式（`true`/`'live'` 开启实时检索，`false`/`'disabled'` 关闭）。 */
 web_search?:boolean|'live'|'cached'|'disabled';
 /** 是否允许加载工作区内 `AGENTS.md` 项目指令（受限模式默认 false；`cleanroom` 挂载了 `skill_dirs`/`mounts` 时默认生成导航并允许读取工作区内 `AGENTS.md`）。 */
 load_project_docs?:boolean;
 /** Skill 可见性控制：`'none'` 屏蔽一切宿主与工作区 Skill；`'scoped'` 仅开放本次 `skill_dirs` 并屏蔽全局宿主 Skill；`'host'` 允许宿主全局 Skill。 */
 skills_mode?:'none'|'scoped'|'host';
 /** 单次调用级动态注入的受控本地 Stdio MCP 服务表（不写全局配置）。 */
 mcp_servers?:Record<string,AgentMcpServerSpec>;
 /** 额外允许只读访问的本机运行时目录（如 `~/.pyenv`、`/opt/homebrew`）。 */
 runtime_read_dirs?:string[];
}

export interface CodexDriverOptions {
 /** 登录态校验策略：默认 `'chatgpt_only'`（拒绝 API Key 防误计费）；显式传 `'allow_api_key'` 允许 API Key 模式。 */
 auth_policy?:'chatgpt_only'|'allow_api_key';
 /** 会话持久化策略：默认 `'ephemeral'`；`'isolated_home'` 创建独立临时 `CODEX_HOME`（仅复制 `auth.json`），保存并归档原生 `sessions/rollout-*.jsonl`。 */
 session_mode?:'ephemeral'|'isolated_home';
 /** `isolated_home` 下是否将子进程 `HOME` 同步指向隔离目录以彻底物理屏蔽 `$HOME/.agents/skills`（默认 true）。 */
 isolate_home_env?:boolean;
 /** 是否在宿主机侧对 `ws.output` 授予写权限（默认 true；ALE Order v2 纯容器写入模式下可设 false 强制模型仅经容器 MCP 写产出）。 */
 host_output_writable?:boolean;
 /** 是否彻底禁用全部非 MCP 宿主内置工具与宿主工作区写权限（默认 false；ALE Order v2 纯容器隔离标定设为 true）。 */
 disable_host_tools?:boolean;
 /** 是否省略 `:minimal = "read"`（默认 false，保留系统最小基础库只读）。 */
 omit_minimal_read?:boolean;
 /** 额外追加的 Codex `-c key=value` 配置项（位于基础隔离参数之后，可精确覆盖如 `model_context_window`、`tool_output_token_limit`、`model_catalog_json` 等）。 */
 config_overrides?:Record<string,unknown>;
 /** `direct` 工作区模式下用于原生会话与轨迹路径脱敏的临时沙箱根目录。 */
 scrub_work_root?:string;
 /** 静默无输出看门狗超时毫秒数（默认 35 分钟，stdout/stderr 任一有数据到达即重置；传 0 禁用）。 */
 stall_timeout_ms?:number;
 /** 可选：流式逐行接收子进程标准输出事件（如实时防越权读取监控）。 */
 on_event_line?:(line:string)=>void;
 /** 额外追加的 CLI 参数列表。 */
 extra_args?:string[];
}

export interface AgyDriverOptions {
 /** AGY 会话执行模式。 */
 mode?:'accept-edits'|'auto'|'plan';
 /** 会话级 `--settings` 覆盖（仅当次生效，永不写盘）。 */
 settings?:Record<string,unknown>;
 /** 是否传 `--new-project` 在当前工作目录建立独立项目会话。 */
 new_project?:boolean;
 /** 遇瞬时断网是否自动 `--conversation` 续跑（默认 true；严苛单次基准标定可传 false 禁用续传）。 */
 auto_resume?:boolean;
 /** 静默无输出看门狗超时毫秒数（默认 20 分钟）。 */
 stall_timeout_ms?:number;
 /** 是否对 `direct_ro` 目录使用 `--add-dir` 原地挂载（默认 false，默认拷入只读以防 `--dangerously-skip-permissions` 误改原件）。 */
 allow_inplace_add_dir?:boolean;
 /** 仅测试覆盖用：自定义全局自定义 Agent 目录，避免单测写入真实用户配置目录。 */
 agents_dir?:string;
}

export interface CliInputFile {
 name:string;
 text?:string;
 bytes?:Uint8Array;
 readonly?:boolean;
}

export interface CollectedArtifactFile {
 path:string;
 size_bytes:number;
 sha256:string;
}

export interface ArtifactsOutputPayload {
 output_dir:string;
 last_message:string;
 files:CollectedArtifactFile[];
 symlink_rejected?:boolean;
}

export interface MountedSkillInfo {
 name:string;
 source_dir:string;
 rel_dir:string;
 entry_rel_path:string;
}

export interface AgentTelemetry {
 termination_status:'completed'|'recovered_from_disk'|'healed_stream'|'timeout'|'cancelled'|'process_failed';
 exit_code:number|null;
 timed_out:boolean;
 model_turns:number;
 tool_calls:number;
 input_tokens:number|null;
 cached_input_tokens:number|null;
 uncached_input_tokens:number|null;
 output_tokens:number|null;
 reasoning_output_tokens:number|null;
 total_tokens:number|null;
 model_context_window:number|null;
 effective_compaction_window:number|null;
 peak_call_input_tokens:number|null;
 resume_count:number;
 per_turn_usage?:PerTurnContextUsage[];
 normalized_trajectory_jsonl?:string;
 stderr?:string;
}

export interface CliClientOptions<T> {
 authoring_session?:import('./authoring-session').AuthoringSession;
 binary?:string;
 directory:string;
 execution_profile?:'fresh_authoring'|'project_delivery';
 working_directory?:string;
 workspace_mode?:AgentWorkspaceMode;
 /** `cleanroom` 或默认临时沙箱的父目录（默认 `os.tmpdir()`；macOS Colima 容器挂载可传 `$HOME/.cache/...`）。 */
 sandbox_parent_dir?:string;
 /** `cleanroom` 下是否拷贝 `directory` 内的既有输入文件（默认 false，仅通过 `mounts`/`skill_dirs`/`input_files` 显式注入）。 */
 copy_source_directory?:boolean;
 /** `direct` 模式下可显式指定独立输出目录与临时草稿目录。 */
 output_directory?:string;
 scratch_directory?:string;
 prompt:string;
 model:string;
 reasoning_effort:string;
 schema?:Record<string,unknown>;
 output_format?:'json'|'text'|'artifacts';
 settle_mode?:AgentSettleMode;
 input_files?:CliInputFile[];
 skill_dirs?:AgentSkillInput[];
 mounts?:AgentMountSpec[];
 capabilities?:AgentCapabilities;
 codex_options?:CodexDriverOptions;
 agy_options?:AgyDriverOptions;
 validate:(value:unknown)=>T;
 /** 总执行超时毫秒数；传 `0` 或 `null` 表示不设总超时上限（仅响应外部取消或显式 stall_timeout_ms）。 */
 timeout_ms?:number|null;
 signal?:AbortSignal;
 credentialsHome?:string;
 developer_instructions?:string;
 /** 提示词特权档位：`'highest'`（System Prompt 第 0 节，`--agent` / `model_instructions_file`）| `'high'`（沙盒 `AGENTS.md` `<user_rules>`）。 */
 privilege_tier?:AgentPrivilegeTier;
 call_id?:string;
 onProcess?:(pid:number|null)=>void;
 onKillCleanup?:()=>void;
 isolate_context?:boolean;
}

export interface CliRuntimeSpec {
 /** 日志与错误前缀标识，如 `'codex'`、`'agy'`。 */
 provider:string;
 /** 面向错误消息的显示名，如 `'Codex'`、`'Antigravity'`。 */
 label:string;
 /** 子进程日志 operation 名，如 `'codex_cli'`、`'agy_cli'`。 */
 cliOperation:string;
 /** 调用日志 operation 名，如 `'codex_exec'`、`'agy_exec'`。 */
 execOperation:string;
 /** 临时沙箱目录前缀，如 `'ai-distill-codex-'`。 */
 tempPrefix:string;
}

const BASE_ENV_KEYS=[
 'HOME','PATH','LANG','TMPDIR',
 'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY',
 'http_proxy','https_proxy','all_proxy','no_proxy',
 ...(process.platform==='win32'?['SystemRoot','WINDIR','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','COMSPEC','PATHEXT']:[]),
];

export function buildSafeCliEnvironment(options:{
 extraKeys?:string[];
 credentialEnvKey?:string;
 credentialsHome?:string;
 overrides?:Record<string,string|undefined>;
}={}):NodeJS.ProcessEnv{
 const keys=[...BASE_ENV_KEYS,...(options.extraKeys??[])];
 const env:NodeJS.ProcessEnv=Object.fromEntries(keys.flatMap(key=>process.env[key]===undefined?[]:[[key,process.env[key]!]]));
 if(options.credentialEnvKey&&options.credentialsHome){
  env[options.credentialEnvKey]=options.credentialsHome;
 }
 if(options.overrides){
  for(const [k,v] of Object.entries(options.overrides)){
   if(v!==undefined)env[k]=v;
  }
 }
 return env;
}

export function createCliResultError(label:string,reason_code:string){
 return Object.assign(new Error(`${label}结果无效`),{kind:'invalid_response' as const,reason_code});
}

function formatCancelMessage(label:string,signal?:AbortSignal):string{
 const base=`${label}执行已取消`;
 const reason=signal?.reason;
 if(reason instanceof Error&&reason.name!=='AbortError'&&reason.message.trim()){
  if(reason.message.startsWith(label))return reason.message;
  return `${base}：${reason.message.trim()}`;
 }
 return base;
}

export function normalizeSafeRelativeSubpath(raw:string,forbidOutputRoot=true):string{
 if(!raw||typeof raw!=='string'||raw.startsWith('/')||/[\\\x00-\x1f]/.test(raw)){
  throw new Error('输入文件名无效');
 }
 const parts=raw.split('/');
 if(parts.some(p=>!p||p==='.'||p==='..')){
  throw new Error('输入文件名无效');
 }
 const normalized=posix.join(...parts);
 if(forbidOutputRoot&&(normalized==='output'||normalized.startsWith('output/'))){
  throw new Error('输入文件名无效');
 }
 return normalized;
}

export async function assertNoSymlinksInTree(targetPath:string):Promise<void>{
 const info=await lstat(targetPath);
 if(info.isSymbolicLink()){
  throw new Error(`挂载路径包含禁止的符号链接: ${targetPath}`);
 }
 if(info.isDirectory()){
  for(const entry of await readdir(targetPath)){
   await assertNoSymlinksInTree(join(targetPath,entry));
  }
 }
}

export async function copyRegularFilesRecursive(
 srcDir:string,
 dstDir:string,
 options:{readonly?:boolean;excludeNames?:Set<string>}={}
):Promise<CollectedArtifactFile[]>{
 const collected:CollectedArtifactFile[]=[];
 const walk=async(curSrc:string,curDst:string,relPrefix:string):Promise<void>=>{
  await mkdir(curDst,{recursive:true,mode:0o700});
  const entries=(await readdir(curSrc)).sort((a:string,b:string)=>a.localeCompare(b));
  for(const name of entries){
   if(options.excludeNames?.has(name))continue;
   const sPath=join(curSrc,name);
   const dPath=join(curDst,name);
   const rel=relPrefix?`${relPrefix}/${name}`:name;
   const info=await lstat(sPath);
   if(info.isSymbolicLink()){
    throw new Error(`目录包含禁止的符号链接: ${rel}`);
   }
   if(info.isDirectory()){
    await walk(sPath,dPath,rel);
    if(options.readonly)await chmod(dPath,0o555);
   }else if(info.isFile()){
    const bytes=await readFile(sPath);
    await writeFile(dPath,bytes,{mode:options.readonly?0o444:0o600});
    if(options.readonly)await chmod(dPath,0o444);
    collected.push({
     path:rel,
     size_bytes:bytes.byteLength,
     sha256:createHash('sha256').update(bytes).digest('hex'),
    });
   }
  }
 };
 await walk(srcDir,dstDir,'');
 if(options.readonly)await chmod(dstDir,0o555);
 return collected;
}

export async function unlockStagingPermissionsRecursive(targetPath:string):Promise<void>{
 try{
  const info=await lstat(targetPath);
  if(info.isSymbolicLink())return;
  if(info.isDirectory()){
   await chmod(targetPath,0o700).catch(()=>{});
   for(const name of await readdir(targetPath).catch(()=>[])){
    await unlockStagingPermissionsRecursive(join(targetPath,name));
   }
  }else if(info.isFile()){
   await chmod(targetPath,0o600).catch(()=>{});
  }
 }catch{
  // 最佳努力恢复权限供清理删除
 }
}

export async function executeCliProcess(
 spec:Pick<CliRuntimeSpec,'provider'|'label'|'cliOperation'>,
 binary:string,
 args:string[],
 options:{
  directory?:string;
  stdinText?:string;
  env:NodeJS.ProcessEnv;
  timeout:number|null;
  signal?:AbortSignal;
  onStdout?:(chunk:string)=>void|Promise<void>;
  onStderr?:(chunk:string)=>void|Promise<void>;
  captureStdout?:boolean;
  call_id?:string;
  onProcess?:(pid:number|null)=>void;
  onKillCleanup?:()=>void;
  /** 可选：stdout/stderr连续静默超过该毫秒数即判定卡死，结束子进程并以 stalled=true 正常返回，交由调用方续传或回收结果。 */
  idleTimeout?:number;
  /** 观测模式：超时不抛异常，杀死整个进程组后以 timedOut=true 正常返回，保留已生成的半成品供上层采集与判分。 */
  observeNonFatalExit?:boolean;
 }
):Promise<{stdout:string;stderr:string;code:number|null;stalled?:boolean;timedOut?:boolean}>{
 const timeoutMsg=`${spec.label}执行超时`;
 const stallMsg=`${spec.label}输出静默卡死`;
 if(options.signal?.aborted){
  const isTimeout=options.signal.reason instanceof Error&&options.signal.reason.message.includes('超时');
  throw new Error(isTimeout?timeoutMsg:formatCancelMessage(spec.label,options.signal));
 }
 try{
  const effectiveTimeout=(typeof options.timeout==='number'&&Number.isFinite(options.timeout)&&options.timeout>0)?options.timeout:null;
  const call_id=options.call_id??randomUUID(),started=performance.now(),startedAt=Date.now(),deadline=effectiveTimeout!==null?started+effectiveTimeout:Infinity;
  return await withLogContext({call_id,provider:spec.provider},()=>new Promise<{stdout:string;stderr:string;code:number|null;stalled?:boolean;timedOut?:boolean}>((resolveResult,reject)=>{
   const child=spawn(binary,args,{cwd:options.directory,env:options.env,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe']});
   let observed=false;
   const stdoutDecoder=new StringDecoder('utf8'),stderrDecoder=new StringDecoder('utf8');
   let stdout='',stderr='',stdoutBytes=0,stderrBytes=0,stopped:string|undefined,timedOutFlag=false,outputTask=Promise.resolve(),stderrTask=Promise.resolve();
   if(typeof child.pid==='number'){
    try{options.onProcess?.(child.pid);observed=!!options.onProcess;}
    catch(error){logEvent('process.registration_failed',{level:'error',operation:spec.cliOperation,...classifyLogError(error)});}
   }
   logEvent('process.spawned',{level:'info',operation:spec.cliOperation,child_pid:child.pid,timeout_ms:effectiveTimeout});
   const stop=(reason:string,isTimeout=false)=>{
    if(stopped)return;
    stopped=reason;
    if(isTimeout)timedOutFlag=true;
    const kind=reason.includes('超时')?'timeout':'cancelled';
    logEvent('process.kill_requested',{level:'warn',process_state:kind,elapsed_ms:Math.round(performance.now()-started)});
    try{
     if(process.platform!=='win32'&&child.pid)process.kill(-child.pid,'SIGKILL');
     else child.kill('SIGKILL');
    }catch(error){
     logEvent('process.kill_failed',{level:'error',process_state:kind,...classifyLogError(error)});
     try{child.kill('SIGKILL');}catch(failure){logEvent('process.kill_failed',{level:'error',process_state:kind,...classifyLogError(failure)});}
    }
    try{options.onKillCleanup?.();}catch{/* 忽略外部容器清理回调异常 */}
   };
   const timer=effectiveTimeout!==null?setTimeout(()=>{
    const fired=performance.now();
    logEvent('timeout.fired',{level:'error',timeout_ms:effectiveTimeout,elapsed_ms:Math.round(fired-started),timer_lateness_ms:Math.max(0,Math.round(fired-deadline))});
    stop(timeoutMsg,true);
   },effectiveTimeout):undefined;
   let idleTimer:ReturnType<typeof setTimeout>|undefined;
   const armIdle=()=>{
    if(!options.idleTimeout||stopped)return;
    if(idleTimer)clearTimeout(idleTimer);
    idleTimer=setTimeout(()=>{
     logEvent('process.stalled',{level:'warn',operation:spec.cliOperation,idle_timeout_ms:options.idleTimeout,elapsed_ms:Math.round(performance.now()-started)});
     stop(stallMsg);
    },options.idleTimeout);
   };
   armIdle();
   const cancel=()=>{
    if(options.signal?.reason instanceof Error&&options.signal.reason.message.includes('超时')){stop(timeoutMsg,true);return;}
    logEvent('cancel.requested',{level:'warn',process_state:'cancelled',elapsed_ms:Math.round(performance.now()-started)});
    stop(formatCancelMessage(spec.label,options.signal));
   };
   options.signal?.addEventListener('abort',cancel,{once:true});
   if(options.signal?.aborted)cancel();
   child.stdout.on('data',(chunk:Uint8Array)=>{
    armIdle();
    child.stdout.pause();
    outputTask=outputTask.then(async()=>{
     const size=Buffer.byteLength(chunk);
     if(stdoutBytes+size>64*1024*1024){stop(`${spec.label}输出超过限制`);return;}
     stdoutBytes+=size;
     const value=stdoutDecoder.write(chunk);
     if(options.captureStdout!==false)stdout+=value;
     await options.onStdout?.(value);
     if(!stopped)child.stdout.resume();
    }).catch(()=>stop(`${spec.label}执行事件记录失败`));
   });
   child.stderr.on('data',(chunk:Uint8Array)=>{
    armIdle();
    const size=Buffer.byteLength(chunk);
    if(stderrBytes+size>4*1024*1024){stop(`${spec.label}错误输出超过限制`);return;}
    stderrBytes+=size;
    const value=stderrDecoder.write(chunk);
    stderr+=value;
    if(options.onStderr){
     stderrTask=stderrTask.then(()=>Promise.resolve(options.onStderr?.(value))).catch(()=>{});
    }
   });
   child.stdin.on('error',()=>stop(`${spec.label}执行输入发送失败`));
   child.stdin.end(options.stdinText??'');
   let exitRecorded=false;
   const cleanup=()=>{
    if(timer)clearTimeout(timer);
    if(idleTimer)clearTimeout(idleTimer);
    options.signal?.removeEventListener('abort',cancel);
    if(observed){
     observed=false;
     try{options.onProcess?.(null);}
     catch(error){logEvent('process.registration_cleanup_failed',{level:'error',operation:spec.cliOperation,...classifyLogError(error)});}
    }
   };
   child.on('error',(error:Error)=>{
    cleanup();
    logEvent('process.error',{level:'error',elapsed_ms:Math.round(performance.now()-started),...classifyLogError(error)});
    reject(new Error(`${spec.label}执行器不可用`));
   });
   child.on('exit',(code:number|null,signal:string|null)=>{
    exitRecorded=true;
    logEvent('process.exited',{level:code===0?'info':'warn',exit_code:code??undefined,signal:signal??undefined,elapsed_ms:Math.round(performance.now()-started),wall_elapsed_ms:Date.now()-startedAt});
   });
   child.on('close',async(code:number|null,signal:string|null)=>{
    await outputTask;
    const tail=stdoutDecoder.end();
    if(options.captureStdout!==false)stdout+=tail;
    if(tail&&!stopped){
     try{await options.onStdout?.(tail);}
     catch{stop(`${spec.label}执行事件记录失败`);}
    }
    const errTail=stderrDecoder.end();
    if(errTail){
     stderr+=errTail;
     if(options.onStderr)stderrTask=stderrTask.then(()=>Promise.resolve(options.onStderr?.(errTail))).catch(()=>{});
    }
    await stderrTask;
    cleanup();
    logEvent('process.closed',{level:stopped||code!==0?'warn':'info',exit_code:code??undefined,signal:signal??undefined,process_state:exitRecorded?'exited':'unknown',elapsed_ms:Math.round(performance.now()-started),wall_elapsed_ms:Date.now()-startedAt});
    if(stopped===stallMsg)resolveResult({stdout,stderr:`${stderr}\n${stallMsg}`,code:null,stalled:true});
    else if(timedOutFlag&&options.observeNonFatalExit)resolveResult({stdout,stderr,code,timedOut:true});
    else if(stopped)reject(new Error(stopped));
    else resolveResult({stdout,stderr,code});
   });
  }));
 }catch(error){
  if(error instanceof Error&&error.message.startsWith(spec.label))throw error;
  throw new Error(`${spec.label}执行失败`);
 }
}

export async function runWithCliTimeoutBoundary<T extends CliClientOptions<any>,R>(
 spec:Pick<CliRuntimeSpec,'provider'|'label'>,
 options:T,
 runner:(resolvedOptions:T&{call_id:string;timeout_ms:number;signal:AbortSignal})=>Promise<R>
):Promise<R>{
 const noTimeout=options.timeout_ms===0||options.timeout_ms===null;
 const call_id=options.call_id??randomUUID(),timeout_ms=noTimeout?0:(options.timeout_ms??30*60*1000),started=performance.now(),controller=new AbortController();
 const observeMode=options.settle_mode==='observe';
 // 观测模式下内层 executeCliProcess 按精确 timeout_ms 强杀并返回半成品，外层边界预留 30 秒用于落盘回收与轨迹解析；noTimeout 时不设外层定时器。
 const outerLimitMs=noTimeout?null:(observeMode?timeout_ms+30_000:timeout_ms);
 const timeoutMsg=`${spec.label}执行超时`;
 const timer=outerLimitMs!==null?setTimeout(()=>{
  withLogContext({call_id,provider:spec.provider,model:options.model,reasoning_effort:options.reasoning_effort},()=>logEvent('timeout.fired',{level:'error',timeout_ms,elapsed_ms:Math.round(performance.now()-started)}));
  controller.abort(new Error(timeoutMsg));
 },outerLimitMs):undefined;
 const signal=options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal;
 try{
  return await runner({...options,call_id,timeout_ms,signal});
 }catch(error){
  const cause=controller.signal.aborted?new Error(timeoutMsg):options.signal?.aborted?new Error(formatCancelMessage(spec.label,options.signal)):error;
  const classified=classifyLogError(cause),rawReason=cause&&typeof cause==='object'&&'reason_code'in cause?(cause as {reason_code?:unknown}).reason_code:undefined;
  const reason_code=typeof rawReason==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(rawReason)?rawReason:`${spec.provider}_${classified.error_kind}`;
  throw Object.assign(new Error(cause instanceof Error?cause.message:`${spec.label}执行失败`),{
   kind:classified.error_kind,
   reason_code,
   call_id,
   retryable:classified.retryable??false,
   occurred_at:new Date().toISOString(),
  });
 }finally{
  if(timer)clearTimeout(timer);
 }
}

export interface PreparedCliWorkspace {
 fresh:boolean;
 workspaceMode:AgentWorkspaceMode;
 stagingRoot:string;
 directory:string;
 output:string;
 scratchDir:string;
 sourceOutput:string;
 resultPath:string;
 cliResultPath:string;
 schemaPath:string;
 events_path:string;
 eventsFile:Awaited<ReturnType<typeof open>>;
 mountedSkills:MountedSkillInfo[];
 directReadDirs:string[];
 directWriteDirs:string[];
 generatedAgentsMd:boolean;
 effectivePrivilegeTier:AgentPrivilegeTier;
 privilegedInstructions:string|null;
 persistOutput:()=>Promise<{files:CollectedArtifactFile[];symlinkRejected:boolean}>;
 cleanupStaging:()=>Promise<void>;
 recordExecutionFailure:(error:unknown,startedAt:number)=>Promise<void>;
 recordNonZeroExit:(code:number|null,stderr:string,startedAt:number)=>Promise<never>;
 writeRequestSnapshot:(extra:Record<string,unknown>)=>Promise<void>;
}

function stripSkillFrontmatter(markdown:string):string{
 const trimmed=markdown.trim();
 const fm=trimmed.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
 return fm?trimmed.slice(fm[0].length).trim():trimmed;
}

// 仅遍历已绑定的 Skill 根。工具源码与示例保留其文件用途，二进制资源按原路径读取。
async function readBoundSkill(entry:string,name:string,tier:AgentPrivilegeTier):Promise<string>{
 const root=dirname(entry);
 if(await realpath(root)!==root)throw new Error('Skill 根路径不能经过符号链接');
 const sections=[`## Bound Skill (${name})`];
 async function visit(path:string,relative:string):Promise<void>{
  const info=await lstat(path);
  if(info.isSymbolicLink())throw new Error('Skill 禁止符号链接');
  if(info.isDirectory()){
   const children=(await readdir(path)).sort();
   for(const child of children){
    if(!relative&&child==='SKILL.md')continue;
    await visit(join(path,child),posix.join(relative,child));
   }
   return;
  }
  if(!info.isFile())throw new Error('Skill 文件类型无效');
  const bytes=await readFile(path);
  const binary=bytes.includes(0)||!isUtf8(bytes);
  if(relative==='SKILL.md'&&binary)throw new Error('Skill 入口必须为 UTF-8 文本');
  sections.push(`### ${JSON.stringify(relative)}`,binary
   ?`Binary asset, read the mounted file. SHA-256: ${createHash('sha256').update(bytes).digest('hex')}`
   :bytes.toString('utf8'));
 }
 if(tier==='high'){
  sections.push(stripSkillFrontmatter(await readFile(entry,'utf8')));
 }else{
  sections.push('Apply the complete bound Skill. Use its examples and tool source only in the roles defined by SKILL.md.');
  await visit(entry,'SKILL.md');
  await visit(root,'');
 }
 return sections.join('\n');
}

export async function buildPrivilegedInstructionsPayload(params:{
 directory:string;
 developerInstructions?:string;
 mountedSkills:MountedSkillInfo[];
 extraSkillFiles?:Array<{name:string;path:string}>;
 tier?:AgentPrivilegeTier;
}):Promise<string|null>{
 const devText=params.developerInstructions?.trim()??'';
 const entries=[
  ...params.mountedSkills.map(skill=>({name:skill.name,path:join(params.directory,skill.entry_rel_path)})),
  ...(params.extraSkillFiles??[]),
 ];
 const skillBodies=await Promise.all(entries.map(skill=>
  readBoundSkill(skill.path,skill.name,params.tier??DEFAULT_AGENT_PRIVILEGE_TIER)));
 if(!devText&&skillBodies.length===0)return null;
 return [devText,...skillBodies].filter(Boolean).join('\n\n');
}

function buildCleanroomAgentsGuide(params:{
 skills:MountedSkillInfo[];
 copiedMounts:Array<{target:string;readonly:boolean}>;
 inputFileNames:string[];
}):string{
 const lines=[
  '# Workspace Context Map',
  '',
  'Current directory (`.`) is an isolated task workspace. Operate strictly within `./` and do not inspect parent (`..`) or host user directories.',
 ];
 if(params.skills.length){
  lines.push('','## Bound Skills (Read before executing)');
  for(const s of params.skills){
   lines.push(`- \`${s.entry_rel_path}\` (resolve relative links inside \`${s.rel_dir}/\`)`);
  }
 }
 if(params.copiedMounts.length||params.inputFileNames.length){
  lines.push('','## Mounted Inputs & References');
  for(const m of params.copiedMounts){
   lines.push(`- \`${m.target}\` (${m.readonly?'read-only':'read-write'})`);
  }
  for(const f of params.inputFileNames){
   lines.push(`- \`${f}\``);
  }
 }
 lines.push(
  '',
  '## Writable Directories',
  '- `output/`: Final required deliverables only.',
  '- `tmp/`: Intermediate scripts, caches, and verification scratch files.',
  '',
 );
 return lines.join('\n');
}

export async function prepareCliWorkspace<T>(
 spec:CliRuntimeSpec,
 options:CliClientOptions<T>,
 call_id:string
):Promise<PreparedCliWorkspace>{
 const workspaceMode:AgentWorkspaceMode=options.workspace_mode??'default';
 const fresh=options.execution_profile==='fresh_authoring'&&workspaceMode==='default';
 const outputFormat=options.output_format??'json';
 const {model,reasoning_effort}=options;
 let directory='',output='',scratchDir='',resultPath='',cliResultPath='',schemaPath='',events_path='',sourceOutput='',stagingRoot='',eventsFile!:Awaited<ReturnType<typeof open>>;
 const mountedSkills:MountedSkillInfo[]=[];
 const directReadDirs:string[]=[];
 const directWriteDirs:string[]=[];
 const copiedMounts:Array<{target:string;readonly:boolean}>=[];
 let generatedAgentsMd=false;
 const effectivePrivilegeTier:AgentPrivilegeTier=options.privilege_tier??DEFAULT_AGENT_PRIVILEGE_TIER;
 let privilegedInstructions:string|null=null;

 try{
  const sourceDirectory=await realpath(resolve(options.directory));
  sourceOutput=join(sourceDirectory,'output');
  await mkdir(sourceOutput,{recursive:true,mode:0o700});
  if(await realpath(sourceOutput)!==sourceOutput)throw new Error(`${spec.label}执行输出目录不能是外部链接`);
  events_path=join(sourceOutput,'events.jsonl');
  await rm(join(sourceOutput,'result.json'),{force:true});
  await rm(join(sourceOutput,'result.txt'),{force:true});
  for(const entry of await readdir(sourceOutput)){
   if(/^_part_.*\.(?:json|txt)$/i.test(entry))await rm(join(sourceOutput,entry),{force:true});
  }
  if(fresh){
   await rm(join(sourceOutput,'题目.md'),{force:true});
   await rm(join(sourceOutput,'completion.txt'),{force:true});
  }
  await rm(events_path,{force:true});
  await writeFile(events_path,'',{mode:0o600,flag:'wx'});
  eventsFile=await open(events_path,'a');
  if(outputFormat==='json'&&!options.schema)throw new Error('结构化任务缺少输出 schema');
  const schema=options.schema?JSON.stringify(options.schema):undefined;
  if(schema)await writeFile(join(sourceOutput,'schema.json'),schema,{mode:0o600});

  const sandboxParent=options.sandbox_parent_dir?resolve(options.sandbox_parent_dir):tmpdir();
  if(options.sandbox_parent_dir)await mkdir(sandboxParent,{recursive:true,mode:0o700});

  if(fresh){
   directory=await realpath(resolve(options.working_directory!));
   output=sourceOutput;
   scratchDir='';
  }else if(workspaceMode==='direct'){
   if(options.skill_dirs?.length)throw new Error('direct工作区模式不支持拷贝挂载skill_dirs，请使用cleanroom模式');
   directory=await realpath(resolve(options.working_directory??options.directory));
   output=options.output_directory
    ?await realpath(resolve(options.output_directory))
    :directory===sourceDirectory?sourceOutput:join(directory,'output');
   await mkdir(output,{recursive:true,mode:0o700});
   output=await realpath(output);
   scratchDir=options.scratch_directory
    ?await realpath(resolve(options.scratch_directory))
    :join(directory,'tmp');
   await mkdir(scratchDir,{recursive:true,mode:0o700});
   scratchDir=await realpath(scratchDir);
  }else{
   // default（非 fresh）与 cleanroom 均在宿主机 Git 仓库外的临时沙箱根下创建独立工作文件夹
   stagingRoot=await realpath(await mkdtemp(join(sandboxParent,spec.tempPrefix)));
   directory=join(stagingRoot,'workspace');
   await mkdir(directory,{recursive:true,mode:0o700});
   const shouldCopySource=workspaceMode==='default'?options.copy_source_directory!==false:options.copy_source_directory===true;
   if(shouldCopySource){
    await cp(sourceDirectory,directory,{recursive:true,filter:(path:string)=>resolve(path)!==sourceOutput});
   }
   output=join(directory,'output');
   scratchDir=join(directory,'tmp');
   await mkdir(output,{recursive:true,mode:0o700});
   await mkdir(scratchDir,{recursive:true,mode:0o700});
  }

  if(await realpath(output)!==output)throw new Error(`${spec.label}执行输出目录不能是外部链接`);

  // 1. 挂载指定的 Skill 子树（同时放入 skills/<slug> 与 .agents/skills/<slug>，支持 SKILL.md 内 references/ 与 assets/ 原生相对引用）
  const seenSkillSlugs=new Set<string>();
  for(const rawSkill of options.skill_dirs??[]){
   if(fresh)throw new Error('fresh_authoring 原地工作区不支持覆盖挂载 skill_dirs，请使用 cleanroom 模式');
   const specObj=typeof rawSkill==='string'?{path:rawSkill}:rawSkill;
   const srcAbs=resolve(specObj.path);
   await assertNoSymlinksInTree(srcAbs);
   const srcInfo=await lstat(srcAbs);
   if(!srcInfo.isDirectory())throw new Error(`Skill路径不是有效目录: ${specObj.path}`);
   const skillMdPath=join(srcAbs,'SKILL.md');
   const mdInfo=await lstat(skillMdPath).catch(()=>null);
   if(!mdInfo||mdInfo.isSymbolicLink()||!mdInfo.isFile()){
    throw new Error(`指定的 Skill 目录缺少有效 SKILL.md: ${specObj.path}`);
   }
   const slug=(specObj.name?.trim()||basename(srcAbs)).replace(/[^A-Za-z0-9._-]/g,'_');
   if(!slug||slug==='.'||slug==='..'||seenSkillSlugs.has(slug))throw new Error(`Skill挂载名称冲突或无效: ${slug}`);
   seenSkillSlugs.add(slug);
   const relDir=`skills/${slug}`;
   await copyRegularFilesRecursive(srcAbs,join(directory,'skills',slug),{readonly:true});
   await copyRegularFilesRecursive(srcAbs,join(directory,'.agents','skills',slug),{readonly:true});
   mountedSkills.push({
    name:slug,
    source_dir:await realpath(srcAbs),
    rel_dir:relDir,
    entry_rel_path:`${relDir}/SKILL.md`,
   });
  }

  // 2. 处理附加文件与目录挂载（copy_ro / copy_rw / direct_ro / direct_rw）
  for(const m of options.mounts??[]){
   const mode=m.mode??'copy_ro';
   const srcAbs=resolve(m.source);
   const topStat=await lstat(srcAbs);
   if(topStat.isSymbolicLink())throw new Error(`挂载源路径不能是符号链接: ${m.source}`);
   if(mode==='direct_ro'||mode==='direct_rw'){
    const realSrc=await realpath(srcAbs);
    if(mode==='direct_ro')directReadDirs.push(realSrc);
    else directWriteDirs.push(realSrc);
   }else{
    if(fresh)throw new Error('fresh_authoring 原地工作区不支持 copy 挂载');
    if(!m.target)throw new Error(`copy挂载模式必须指定 target 相对路径: ${m.source}`);
    const allowOutputTarget=mode==='copy_rw'&&(m.target==='output'||m.target.startsWith('output/'));
    const relTarget=normalizeSafeRelativeSubpath(m.target,!allowOutputTarget);
    await assertNoSymlinksInTree(srcAbs);
    const dstAbs=join(directory,relTarget);
    const isReadonly=mode==='copy_ro';
    if(topStat.isDirectory()){
     await copyRegularFilesRecursive(srcAbs,dstAbs,{readonly:isReadonly});
    }else if(topStat.isFile()){
     await mkdir(dirname(dstAbs),{recursive:true,mode:0o700});
     const bytes=await readFile(srcAbs);
     await writeFile(dstAbs,bytes,{mode:isReadonly?0o444:0o600});
     if(isReadonly)await chmod(dstAbs,0o444);
    }
    copiedMounts.push({target:relTarget,readonly:isReadonly});
   }
  }

  // 3. 写入内联文本或二进制 input_files（支持安全多级相对路径）
  const writtenInputNames:string[]=[];
  for(const file of options.input_files??[]){
   const relName=normalizeSafeRelativeSubpath(file.name,true);
   const dstFile=join(directory,relName);
   await mkdir(dirname(dstFile),{recursive:true,mode:0o700});
   const payload=file.bytes!==undefined?file.bytes:(file.text??'');
   await writeFile(dstFile,payload,{mode:file.readonly?0o444:0o600,flag:'wx'});
   if(file.readonly)await chmod(dstFile,0o444);
   writtenInputNames.push(relName);
  }

  const extraSkillFiles:Array<{name:string;path:string}>=[];
  if(options.execution_profile==='fresh_authoring'&&mountedSkills.length===0){
   for(const relSkill of ['input/project-context/skill/SKILL.md','input/rules/skill/SKILL.md']){
    const absSkill=join(sourceDirectory,relSkill);
    const st=await lstat(absSkill).catch(error=>{
     if(error.code==='ENOENT')return null;
     throw error;
    });
    if(!st)continue;
    if(!st.isFile())throw new Error('Skill 入口必须为普通文件');
    extraSkillFiles.push({name:'project-skill',path:absSkill});
    break;
   }
  }
  privilegedInstructions=await buildPrivilegedInstructionsPayload({
   directory,
   developerInstructions:options.developer_instructions,
   tier:effectivePrivilegeTier,
   mountedSkills,
   extraSkillFiles,
  });

  // 4. cleanroom 模式下生成受管 AGENTS.md（含 Tier-2 提权规则或极简工作区导航）
  const shouldWriteCleanroomAgents=
   workspaceMode==='cleanroom'&&
   options.capabilities?.load_project_docs!==false&&
   !writtenInputNames.includes('AGENTS.md')&&
   !copiedMounts.some(m=>m.target==='AGENTS.md')&&
   (mountedSkills.length>0||copiedMounts.length>0||(effectivePrivilegeTier==='high'&&Boolean(privilegedInstructions)));
  if(shouldWriteCleanroomAgents){
   const navGuide=buildCleanroomAgentsGuide({
    skills:mountedSkills,
    copiedMounts,
    inputFileNames:writtenInputNames,
   });
   const agentsBody=
    effectivePrivilegeTier==='high'&&privilegedInstructions
     ?`# Privileged Execution Rules\n\n${privilegedInstructions}\n\n${navGuide}`
     :navGuide;
   const agentsBytes=Buffer.byteLength(agentsBody,'utf8');
   if(effectivePrivilegeTier==='high'&&agentsBytes>22_000){
    withLogContext({call_id,provider:spec.provider,model,reasoning_effort},()=>logEvent('agent.high_tier_payload_large',{level:'warn',bytes:agentsBytes,threshold:22_000}));
   }
   await writeFile(join(directory,'AGENTS.md'),agentsBody,{mode:0o444});
   generatedAgentsMd=true;
  }

  const resultName=outputFormat==='text'?'result.txt':'result.json';
  resultPath=join(sourceOutput,resultName);
  cliResultPath=outputFormat==='artifacts'
   ?join(scratchDir||sourceOutput,'last_message.txt')
   :join(output,fresh?'completion.txt':resultName);
  schemaPath=join(outputFormat==='artifacts'?sourceOutput:output,'schema.json');
  if(schema&&outputFormat!=='artifacts')await writeFile(schemaPath,schema,{mode:0o600});
 }catch(error){
  try{await eventsFile?.close();}catch(closeError){withLogContext({call_id,provider:spec.provider,model,reasoning_effort},()=>logEvent(`${spec.provider}.events_close_failed`,{level:'error',...classifyLogError(closeError)}));}
  try{
   if(stagingRoot){
    await unlockStagingPermissionsRecursive(stagingRoot);
    await rm(stagingRoot,{recursive:true,force:true});
   }
  }catch(cleanupError){withLogContext({call_id,provider:spec.provider,model,reasoning_effort},()=>logEvent(`${spec.provider}.workspace_cleanup_failed`,{level:'error',...classifyLogError(cleanupError)}));}
  withLogContext({call_id,provider:spec.provider,model,reasoning_effort},()=>logEvent('call.failed',{level:'error',operation:spec.execOperation,reason_code:'workspace_setup_failed',...classifyLogError(error)}));
  throw Object.assign(new Error(`${spec.label}执行准备失败`),{kind:'configuration',reason_code:'workspace_setup_failed',cause:error});
 }

 const persistOutput=async():Promise<{files:CollectedArtifactFile[];symlinkRejected:boolean}>=>{
  if(fresh)return{files:[],symlinkRejected:false};
  if(outputFormat==='artifacts'){
   if(resolve(output)===resolve(sourceOutput)){
    try{
     await assertNoSymlinksInTree(sourceOutput);
     const allFiles=await copyRegularFilesRecursive(sourceOutput,join(scratchDir,'_verify_sink'),{
      excludeNames:new Set(['events.jsonl','request.json','last_message.txt','codex_session.jsonl','schema.json']),
     });
     await rm(join(scratchDir,'_verify_sink'),{recursive:true,force:true}).catch(()=>{});
     return{files:allFiles,symlinkRejected:false};
    }catch{
     return{files:[],symlinkRejected:true};
    }
   }
   try{
    const files=await copyRegularFilesRecursive(output,sourceOutput,{
     excludeNames:new Set(['schema.json']),
    });
    return{files,symlinkRejected:false};
   }catch{
    return{files:[],symlinkRejected:true};
   }
  }
  if(resolve(output)!==resolve(sourceOutput)){
   await assertNoSymlinksInTree(output);
   await cp(output,sourceOutput,{recursive:true,force:true});
  }
  return{files:[],symlinkRejected:false};
 };
 const cleanupStaging=async()=>{
  try{
   if(stagingRoot){
    await unlockStagingPermissionsRecursive(stagingRoot);
    await rm(stagingRoot,{recursive:true,force:true});
   }
  }catch(cleanupError){withLogContext({call_id,provider:spec.provider,model,reasoning_effort},()=>logEvent(`${spec.provider}.workspace_cleanup_failed`,{level:'error',...classifyLogError(cleanupError)}));}
 };
 const recordExecutionFailure=async(error:unknown,startedAt:number)=>{
  try{
   await eventsFile.close();
   await appendFile(events_path,JSON.stringify({type:'distill.failed',message:error instanceof Error?error.message:`${spec.label}执行失败`})+'\n');
  }catch(eventWriteError){
   withLogContext({call_id,provider:spec.provider,model,reasoning_effort},()=>logEvent(`${spec.provider}.events_write_failed`,{level:'error',...classifyLogError(eventWriteError)}));
  }
  try{await persistOutput();}catch(persistError){withLogContext({call_id,provider:spec.provider,model,reasoning_effort},()=>logEvent(`${spec.provider}.output_persist_failed`,{level:'error',...classifyLogError(persistError)}));}
  await cleanupStaging();
  withLogContext({call_id,provider:spec.provider,model,reasoning_effort},()=>logEvent('call.failed',{level:'error',operation:spec.execOperation,elapsed_ms:Date.now()-startedAt,...classifyLogError(error)}));
 };
 const recordNonZeroExit=async(code:number|null,stderr:string,startedAt:number):Promise<never>=>{
  try{
   await appendFile(events_path,JSON.stringify({type:'distill.process_failed',exit_code:code,...(stderr.trim()?{stderr:stderr.trim().slice(-4096)}:{})})+'\n');
  }catch(error){
   withLogContext({call_id,provider:spec.provider,model,reasoning_effort},()=>logEvent(`${spec.provider}.events_write_failed`,{level:'error',...classifyLogError(error)}));
  }
  withLogContext({call_id,provider:spec.provider,model,reasoning_effort},()=>logEvent('call.failed',{level:'error',operation:spec.execOperation,reason_code:'process_exit_nonzero',error_kind:'provider',exit_code:code,elapsed_ms:Date.now()-startedAt}));
  throw Object.assign(new Error(`${spec.label}执行失败，详情保留在私有事件记录`),{kind:'provider',reason_code:'process_exit_nonzero'});
 };
 const writeRequestSnapshot=async(extra:Record<string,unknown>)=>{
  let input_manifest:unknown;
  if(fresh){
   try{input_manifest=JSON.parse(await readFile(join(options.directory,'input/input.json'),'utf8'));}
   catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  if(options.isolate_context||fresh||workspaceMode!=='default'||options.skill_dirs?.length||options.mounts?.length){
   const sanitizedMcp=options.capabilities?.mcp_servers
    ?Object.fromEntries(Object.entries(options.capabilities.mcp_servers).map(([k,v])=>[k,{...v,env:v.env?Object.keys(v.env):undefined}]))
    :undefined;
   await writeFile(join(sourceOutput,'request.json'),JSON.stringify({
    ...extra,
    ...(options.authoring_session?{
     authoring_mode:options.authoring_session.mode,
     objective_sha256:createHash('sha256').update(options.authoring_session.objective).digest('hex'),
    }:{}),
    stdin:options.prompt,
    cwd:directory,
    workspace_mode:workspaceMode,
    execution_profile:options.execution_profile,
    model,
    reasoning_effort,
    input_manifest,
    mounted_skills:mountedSkills.map(s=>({name:s.name,entry:s.entry_rel_path})),
    privilege_tier:effectivePrivilegeTier,
    privileged_instructions_sha256:privilegedInstructions
     ?createHash('sha256').update(privilegedInstructions).digest('hex'):null,
    ...(sanitizedMcp?{mcp_servers:sanitizedMcp}:{}),
    developer_instructions:options.developer_instructions,
    schema:options.schema,
    output_format:options.output_format,
   }),{mode:0o600});
  }
 };

 return{
  fresh,
  workspaceMode,
  stagingRoot,
  directory,
  output,
  scratchDir,
  sourceOutput,
  resultPath,
  cliResultPath,
  schemaPath,
  events_path,
  eventsFile,
  mountedSkills,
  directReadDirs,
  directWriteDirs,
  generatedAgentsMd,
  effectivePrivilegeTier,
  privilegedInstructions,
  persistOutput,
  cleanupStaging,
  recordExecutionFailure,
  recordNonZeroExit,
  writeRequestSnapshot,
 };
}

export async function readSafeCliResultText(sourceOutput:string,resultPath:string,fresh:boolean):Promise<string>{
 if(!fresh)return readFile(resultPath,'utf8');
 if(await realpath(sourceOutput)!==sourceOutput)throw new Error('invalid result directory');
 const handle=await open(resultPath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const info=await handle.stat();
  if(!info.isFile()||info.size>32*1024*1024)throw new Error('invalid result file');
  return await handle.readFile('utf8');
 }finally{
  await handle.close();
 }
}
