/**
 * 职责：独立 Agent 执行模块公共导出，汇集任务入口、参数化上下文沙箱契约、多驱动注册表、安全文件拷贝与设置能力。
 * 使用场景：业务执行器、项目笼定制步骤及 HTTP 层只从本入口依赖 Agent 能力，不直接耦合底层 CLI 子进程实现。
 */
export {configureAgentAdapter,runAgent,SCORE_ISOLATION_CONFIG} from './runner';
export type {AgentTask,AgentResult,AgentAdapter} from './runner';
export {
 assertNoSymlinksInTree,
 buildSafeCliEnvironment,
 copyRegularFilesRecursive,
 DEFAULT_AGENT_PRIVILEGE_TIER,
 executeCliProcess,
 unlockStagingPermissionsRecursive,
} from './cli-runtime';
export type {
 AgentCapabilities,
 AgentMcpServerSpec,
 AgentMountSpec,
 AgentPrivilegeTier,
 AgentSettleMode,
 AgentSkillInput,
 AgentTelemetry,
 AgentWorkspaceMode,
 AgyDriverOptions,
 ArtifactsOutputPayload,
 CliInputFile,
 CodexDriverOptions,
 CollectedArtifactFile,
 MountedSkillInfo,
} from './cli-runtime';
export {
 registerAgentDriver,
 unregisterAgentDriver,
 resetAgentDrivers,
 listAgentDrivers,
 isRegisteredAgentProvider,
 isAgentProviderConfig,
 resolveAgentDriver,
 codexDriver,
 agyDriver,
} from './driver';
export type {AgentDriver,AgentDriverCapabilities,AgentDriverCatalog,AgentProviderName} from './driver';
export {registerAgentProcess} from './processes';
export * from './config';
