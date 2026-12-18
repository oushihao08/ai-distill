/** 服务端、工作台和本机脚本共用的初始 Agent 设置。已保存的配置由各入口独立读取。 */
export const DEFAULT_AGENT_SETTINGS = {
  model: 'gpt-6.3-astra',
  reasoning_effort: 'medium',
} as const;
