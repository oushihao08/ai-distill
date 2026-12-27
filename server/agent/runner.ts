/**
 * 职责：提供独立 Agent 执行任务的公共契约与单次调用入口。
 * 关键方法：`runAgent()` 将明确任务交给所选执行适配器或按模型标识路由至对应 CLI 驱动（默认支持 `codex` 与 `agy`，可通过驱动注册表扩展）。
 * 使用场景：出题、脱敏、材料整理及各项目定制步骤（如 ALE 多槽标定、初牛 3 模型 L4 盲跑）统一从此处调用 Agent，无需手写底层 CLI 子进程管理。
 */
import {AGENT_DEVELOPER_INSTRUCTIONS} from './system-instructions';
export {SCORE_ISOLATION_CONFIG} from '../codex/client';
import type {
 AgentCapabilities,
 AgentMountSpec,
 AgentPrivilegeTier,
 AgentSettleMode,
 AgentSkillInput,
 AgentTelemetry,
 AgentWorkspaceMode,
 AgyDriverOptions,
 CliInputFile,
 CodexDriverOptions,
 CollectedArtifactFile,
} from './cli-runtime';
import {DEFAULT_AGENT_PRIVILEGE_TIER} from './cli-runtime';
import {resolveAgentDriver} from './driver';

/** 单次任务的模型、上下文工作区、挂载范围、工具能力与输出契约由调用方声明传入。 */
export interface AgentTask<T=unknown>{
 authoring_session?:import('./authoring-session').AuthoringSession;
 task_type:string;
 directory:string;
 execution_profile?:'fresh_authoring'|'project_delivery';
 working_directory?:string;
 /**
  * 上下文工作区入口模式（默认 `'default'`，兼容既有全部任务）：
  * - `'default'`：`fresh_authoring` 使用 `working_directory`；其他任务拷入临时沙箱；
  * - `'cleanroom'`：像新建独立项目文件夹一样在系统临时目录（或 `sandbox_parent_dir`）建立干净工作区，脱离宿主 Git 仓库与无关目录，仅暴露显式挂载的 `skill_dirs`、`mounts` 与 `input_files`；
  * - `'direct'`：直接打开 `working_directory ?? directory` 作为受控工作目录（适用于调用方已预置好独立沙箱目录的容器/实跑任务）。
  */
 workspace_mode?:AgentWorkspaceMode;
 sandbox_parent_dir?:string;
 copy_source_directory?:boolean;
 output_directory?:string;
 scratch_directory?:string;
 /** 可选显式系统/开发者指令覆盖：传入字符串（含空串 `''`）时按传入值生效；未传时沿用原默认边界策略。 */
 system_prompt?:string;
 /** 提示词特权档位（默认 `DEFAULT_AGENT_PRIVILEGE_TIER`；仅当存在非空指令或挂载 Skill 时生效，盲测自动保持 0 规则）。 */
 privilege_tier?:AgentPrivilegeTier;
 prompt:string;
 provider?:string;
 model:string;
 reasoning_effort:string;
 schema?:Record<string,unknown>;
 output_format?:'json'|'text'|'artifacts';
 /** 结束结算策略：`'strict'`（默认，超时/非0退出抛错）| `'observe'`（标定/实跑观测模式，超时或非0退出保留半成品与轨迹正常返回，仅外部取消抛错）。 */
 settle_mode?:AgentSettleMode;
 input_files?:CliInputFile[];
 /** 按需绑定的 1..N 个具体 Skill 目录（如 `['projects/ALE/skills/legal']`），完整只读挂载 `SKILL.md`、`assets/`、`references/` 并物理屏蔽兄弟垂类与宿主全局 Skill。 */
 skill_dirs?:AgentSkillInput[];
 /** 按需挂载的附加读取/写入文件或目录（支持二进制原件、参考规范、外置数据室与外置产出目录）。 */
 mounts?:AgentMountSpec[];
 /** 工具、联网、网页检索、项目文档、Skill 可见性与单次受控 MCP 服务能力开关。 */
 capabilities?:AgentCapabilities;
 /** Codex 驱动专属精细参数（登录策略、独立 `CODEX_HOME` 原生会话留存、`-c` 配置覆盖等）。 */
 codex_options?:CodexDriverOptions;
 /** Antigravity 驱动专属精细参数（执行模式、会话级 `--settings`、新建项目、断流续跑控制等）。 */
 agy_options?:AgyDriverOptions;
 validate:(value:unknown)=>T;
 /** 总执行时限（毫秒）；传 `0` 或 `null` 表示不超时。 */
 timeout_ms?:number|null;
 signal?:AbortSignal;
 onKillCleanup?:()=>void;
 call_id?:string;
}

export interface AgentResult<T=unknown>{
 result:T;
 session_id:string;
 usage:unknown;
 diagnostic_path:string;
 duration_ms:number;
 provider:string;
 /** 历史适配器字段；Codex后端一直记录请求配置，不作为实际返回模型证据。 */
 model:string;
 /** runAgent统一补齐请求模型；字段可选以兼容已有适配器与历史记录。 */
 requested_model?:string;
 /** 仅由后端明确提供的返回模型，缺少证据时为null，不从model推断。 */
 returned_model?:string|null;
 /** `output_format='artifacts'` 下安全回收（已拒收符号链接）的工作区产物清单。 */
 artifacts?:CollectedArtifactFile[];
 /** `codex_options.session_mode='isolated_home'` 下脱敏归档的原生会话文件路径。 */
 native_session_path?:string|null;
 /** 跨驱动统一提炼的执行轮数、工具调用数、缓存/未缓存 Token 与终止状态遥测。 */
 telemetry?:AgentTelemetry;
}
export type AgentAdapter<T=unknown>=(task:AgentTask<T>&{developer_instructions:string})=>Promise<Omit<AgentResult<T>,'result'>&{result:T}>;

let configuredAdapter:AgentAdapter<any>=runDriverRegistryAdapter;
/** 后端选择集中在模块装配处，业务调用始终使用相同任务契约。 */
export function configureAgentAdapter(adapter:AgentAdapter<any>|null){configuredAdapter=adapter??runDriverRegistryAdapter;}

/** 显式传入 `system_prompt` 时优先采用；未传时普通出题保持空开发者指令，其余业务任务注入通用边界指令。 */
export async function runAgent<T>(task:AgentTask<T>,adapter:AgentAdapter<T>=configuredAdapter as AgentAdapter<T>):Promise<AgentResult<T>>{
 if(task.authoring_session&&(task.task_type!=='question_authoring'||task.execution_profile!=='fresh_authoring'||(task.workspace_mode??'default')!=='default')){
  throw new Error('原生作者会话仅用于本地普通步骤 4');
 }
 if(!task.task_type.trim()||!task.prompt.trim()||!task.directory.trim()||!task.model.trim()||!task.reasoning_effort.trim())throw new Error('Agent任务配置无效');
 if(task.execution_profile==='fresh_authoring'&&(task.task_type!=='question_authoring'||((task.workspace_mode??'default')==='default'&&!task.working_directory?.trim())))throw new Error('普通出题执行配置无效');
 if(task.execution_profile==='project_delivery'&&task.task_type!=='project_delivery')throw new Error('项目交付执行配置无效');
 const defaultDevInstructions=task.execution_profile==='fresh_authoring'?'':AGENT_DEVELOPER_INSTRUCTIONS;
 const developer_instructions=task.system_prompt!==undefined?task.system_prompt:defaultDevInstructions;
 const privilege_tier=task.privilege_tier??DEFAULT_AGENT_PRIVILEGE_TIER;
 const result=await adapter({...task,privilege_tier,developer_instructions});
 return {...result,requested_model:task.model,returned_model:result.returned_model??null};
}

async function runDriverRegistryAdapter<T>(task:AgentTask<T>&{developer_instructions:string}){
 const {driver,resolvedModel}=resolveAgentDriver(task.model,task.provider);
 return driver.execute({...task,resolved_model:resolvedModel});
}
