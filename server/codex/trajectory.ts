/**
 * 职责：跨项目纯函数轨迹解析、宿主机路径脱敏与本机 Python 运行时目录探测底座（零业务规则耦合）。
 * 主要公开入口：
 * - `scrubHostPaths()`：按 `realpath` 优先顺序擦除临时沙盒、工作区、仓库根与宿主机用户路径。
 * - `resolveMacPythonRuntimeDirs()`：探测 macOS/Unix 下受限沙盒运行 Python 所需的只读运行时目录与 PATH。
 * - `findFirstRolloutJsonl()`：在隔离 `CODEX_HOME/sessions` 中定位最新原生会话文件。
 * - `parseNativeCodexSessionRollout()`：从原生 Codex session JSONL 精确提取真实模型轮数（`token_count` 增量）、返回模型标识、缓存/未缓存 Token、上下文窗口峰值与脱敏轨迹。
 * - `parseRolloutStepsFromEvents()`：从 CLI `--json` 扁平事件流提取回退轨迹、工具调用次数与 Token 汇总。
 * 调用方：`server/codex/client.ts`、`projects/初牛/scripts/rollout-runner.ts`、`projects/ALE/scripts/` 及后续接入项目。
 */
import { existsSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface PerTurnContextUsage {
  turn_index: number;
  timestamp: string;
  model: string;
  reasoning_effort?: string | null;
  context_window: number | null;
  effective_compaction_window?: number | null;
  input_tokens: number;
  cached_input_tokens: number;
  uncached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  cumulative_input_tokens: number;
  cumulative_cached_input_tokens: number;
  cumulative_uncached_input_tokens: number;
  cumulative_total_tokens: number;
}

export interface ScrubHostPathsContext {
  workspaceDir?: string;
  realWorkspaceDir?: string;
  workRoot?: string;
  realWorkRoot?: string;
  hostHome?: string;
  repoRoot?: string;
}

/**
 * 擦除事件流与日志中的宿主机真实路径，防止工作目录、系统临时目录或用户名泄露进交付包。
 * 注意：必须先替换 `realpath`（如 macOS `/private/var/folders/...`），再替换原始软链路径，避免残留 `/private/workspace`。
 */
export function scrubHostPaths(input: string, ctx: ScrubHostPathsContext = {}): string {
  let out = input;
  const replaceToken = (from: string | undefined, to: string) => {
    if (from && from.length > 1) {
      out = out.split(from).join(to);
    }
  };
  replaceToken(ctx.realWorkspaceDir, '/workspace');
  replaceToken(ctx.workspaceDir, '/workspace');
  replaceToken(ctx.realWorkRoot, '/tmp/harbor_sandbox');
  replaceToken(ctx.workRoot, '/tmp/harbor_sandbox');
  out = out.split('/private/workspace').join('/workspace');
  out = out.split('/private/tmp/harbor_sandbox').join('/tmp/harbor_sandbox');
  replaceToken(ctx.repoRoot, '/opt/harbor_runner');
  replaceToken(ctx.hostHome ?? homedir(), '/opt/harbor_host');
  out = out.replace(/\/Users\/[A-Za-z0-9._-]+/g, '/opt/harbor_host');
  out = out.replace(/(?:\/private)?\/var\/folders\/[^\s"'<>\\]+/g, '/tmp/harbor_sandbox');
  return out;
}

export function resolveMacPythonRuntimeDirs(): { dirs: string[]; binDirs: string[] } {
  const home = homedir();
  const pyenvVersionsDir = join(home, '.pyenv/versions');
  const dynamicPyenvDirs: string[] = [];
  if (existsSync(pyenvVersionsDir)) {
    dynamicPyenvDirs.push(join(home, '.pyenv'));
  }
  const candidates = [
    ...dynamicPyenvDirs,
    join(home, '.pyenv/versions/3.12.1'),
    '/opt/homebrew',
    '/usr/local',
    '/Library/Developer/CommandLineTools',
    '/Applications/Xcode.app/Contents/Developer',
  ];
  const dirs = Array.from(new Set(candidates.filter((d) => existsSync(d))));
  const binCandidates = [
    join(home, '.pyenv/shims'),
    join(home, '.pyenv/versions/3.12.1/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const binDirs = Array.from(new Set(binCandidates.filter((d) => existsSync(d))));
  return { dirs, binDirs };
}

export async function findFirstRolloutJsonl(dirPath: string): Promise<string | null> {
  if (!existsSync(dirPath)) return null;
  const found: Array<{ path: string; mtimeMs: number }> = [];
  const walk = async (cur: string): Promise<void> => {
    for (const item of await readdir(cur, { withFileTypes: true }).catch(() => [])) {
      const abs = join(cur, item.name);
      if (item.isDirectory()) {
        await walk(abs);
      } else if (item.isFile() && item.name.startsWith('rollout-') && item.name.endsWith('.jsonl')) {
        const st = await lstat(abs).catch(() => null);
        if (st) found.push({ path: abs, mtimeMs: st.mtimeMs });
      }
    }
  };
  await walk(dirPath);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found[0]?.path ?? null;
}

function resolveProviderContextWindow(effectiveWindow: number | null): number | null {
  if (effectiveWindow === null || effectiveWindow <= 0) return null;
  const restored = Math.round(effectiveWindow / 0.95);
  if (
    Math.abs(restored * 0.95 - effectiveWindow) < 1e-6 &&
    (restored % 1000 === 0 || restored % 1024 === 0)
  ) {
    return restored;
  }
  return effectiveWindow;
}

/**
 * 解析隔离 `CODEX_HOME/sessions/` 原生会话 JSONL：
 * - 按真实 LLM API 请求-返回（`event_msg:token_count` 累计值递增）统计有效模型轮数 `modelTurns`，单轮内并行多工具仅计 1 轮；
 * - 提取实际返回模型名 `returnedModel`、`modelContextWindow`、单轮输入峰值 `peakCallInputTokens` 及 `uncachedInputTokens`；
 * - 生成剥离宿主机账号字段、加密推理块与宿主机路径的 `sanitizedSessionJsonl`。
 */
export function parseNativeCodexSessionRollout(
  sessionJsonlText: string,
  opts: ScrubHostPathsContext & { fallbackModel?: string } = {},
): {
  returnedModel: string | null;
  modelTurns: number;
  toolCalls: number;
  totalTokens: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
  modelContextWindow: number | null;
  effectiveCompactionWindow: number | null;
  peakCallInputTokens: number | null;
  perTurnUsage: PerTurnContextUsage[];
  normalizedJsonl: string;
  sanitizedSessionJsonl: string;
} {
  const scrubPaths = (s: string): string =>
    scrubHostPaths(s, {
      workspaceDir: opts.workspaceDir,
      realWorkspaceDir: opts.realWorkspaceDir,
      workRoot: opts.workRoot,
      realWorkRoot: opts.realWorkRoot,
      hostHome: opts.hostHome,
      repoRoot: opts.repoRoot,
    });

  const lines = sessionJsonlText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let observedModel: string | null = null;
  let currentModel = opts.fallbackModel || 'codex';
  let currentEffort: string | null = null;
  let effectiveCompactionWindow: number | null = null;
  let peakCallInputTokens = 0;
  let prevCumTotal = -1;
  let prevCumIn = 0;
  let prevCumCached = 0;
  let prevCumOut = 0;
  let modelTurns = 0;
  let toolCalls = 0;
  let latestTotalUsage: Record<string, number> | null = null;

  const entries: Array<Record<string, any>> = [];
  const sanitizedLines: string[] = [];
  const perTurnUsage: PerTurnContextUsage[] = [];

  let pendingTexts: string[] = [];
  let pendingReasoning: string[] = [];
  let pendingToolCalls: Array<{ id: string; name: string; arguments: any; timestamp?: string }> = [];
  let pendingToolResults: Array<Record<string, any>> = [];
  const callNameById = new Map<string, string>();
  let userPromptRecorded = false;

  const extractMessageText = (content: unknown): string => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .map((part: any) => {
        if (typeof part === 'string') return part;
        if (typeof part?.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  };

  const extractToolOutputText = (rawOutput: unknown): string => {
    if (typeof rawOutput === 'string') return rawOutput;
    if (Array.isArray(rawOutput)) {
      return rawOutput
        .map((item: any) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object' && typeof item.text === 'string') return item.text;
          return JSON.stringify(item);
        })
        .filter((t) => !/^Wall time:\s*[\d.]+\s*seconds\r?\nOutput:\s*$/i.test(t.trim()))
        .join('\n');
    }
    if (rawOutput === undefined || rawOutput === null) return '';
    return JSON.stringify(rawOutput);
  };

  for (const rawLine of lines) {
    let ev: any;
    try {
      ev = JSON.parse(scrubPaths(rawLine));
    } catch {
      continue;
    }

    const ts = typeof ev?.timestamp === 'string' && ev.timestamp ? ev.timestamp : new Date().toISOString();
    const topType = String(ev?.type ?? '');
    const payload = ev?.payload && typeof ev.payload === 'object' ? { ...ev.payload } : null;

    if (topType === 'session_meta' && payload) {
      for (const k of Object.keys(payload)) {
        if (/creator_|account_id|user_id|email|token|secret/i.test(k)) {
          delete payload[k];
        }
      }
      ev = { ...ev, timestamp: ts, payload };
    } else if (topType === 'response_item' && payload) {
      delete payload.encrypted_content;
      delete payload.internal_chat_message_metadata_passthrough;
      ev = { ...ev, timestamp: ts, payload };
    } else {
      ev = { ...ev, timestamp: ts };
    }
    sanitizedLines.push(JSON.stringify(ev));

    if (topType === 'turn_context' && payload) {
      if (typeof payload.model === 'string' && payload.model.trim()) {
        const trimmedModel = payload.model.trim();
        observedModel = trimmedModel;
        currentModel = trimmedModel;
      }
      if (typeof payload.effort === 'string' && payload.effort.trim()) {
        currentEffort = payload.effort.trim();
      }
      if (typeof payload.model_context_window === 'number' && payload.model_context_window > 0) {
        effectiveCompactionWindow = Math.max(effectiveCompactionWindow ?? 0, payload.model_context_window);
      }
      continue;
    }

    if (topType === 'response_item' && payload) {
      const pType = String(payload.type ?? '');
      if (pType === 'message') {
        const role = String(payload.role ?? '');
        const msgText = scrubPaths(extractMessageText(payload.content).trim());
        const isSystemContextWrapper =
          msgText.startsWith('<environment_context>') ||
          msgText.startsWith('<permissions') ||
          msgText.startsWith('<collaboration_mode>') ||
          msgText.startsWith('<multi_agent_');
        if (role === 'user' && msgText && !isSystemContextWrapper && !userPromptRecorded) {
          userPromptRecorded = true;
          entries.push({
            timestamp: ts,
            role: 'user',
            type: 'user_request',
            text: msgText,
          });
        } else if (role === 'assistant' && msgText) {
          pendingTexts.push(msgText);
        }
      } else if (pType === 'reasoning') {
        const sumText = scrubPaths(extractMessageText(payload.summary).trim());
        if (sumText) pendingReasoning.push(sumText);
      } else if (pType === 'custom_tool_call' || pType === 'function_call' || pType === 'tool_search_call') {
        const callId = String(payload.call_id || payload.id || `call_${toolCalls + 1}`);
        const rawName = pType === 'tool_search_call' ? 'tool_search' : String(payload.name || pType);
        const ns = typeof payload.namespace === 'string' && payload.namespace.trim() ? payload.namespace.trim() : '';
        const name = ns && !rawName.startsWith(`${ns}__`) ? `${ns}__${rawName}` : rawName;
        const rawArgsVal = payload.input !== undefined ? payload.input : payload.arguments ?? '';
        const argsVal = typeof rawArgsVal === 'string' ? scrubPaths(rawArgsVal) : rawArgsVal;
        callNameById.set(callId, name);
        pendingToolCalls.push({ id: callId, name, arguments: argsVal, timestamp: ts });
        if (pType !== 'tool_search_call') {
          toolCalls += 1;
        }
      } else if (pType === 'custom_tool_call_output' || pType === 'function_call_output' || pType === 'tool_search_output') {
        const callId = String(payload.call_id || payload.id || '');
        const resolvedName = callNameById.get(callId) || (pType === 'tool_search_output' ? 'tool_search' : 'unknown_tool');
        const outText =
          pType === 'tool_search_output'
            ? JSON.stringify(
                (Array.isArray(payload.tools) ? payload.tools : []).map((t: any) => t?.name).filter(Boolean),
              )
            : scrubPaths(extractToolOutputText(payload.output));
        const resultEntry = {
          turn_index: Math.max(1, modelTurns + (pendingToolCalls.length > 0 ? 1 : 0)),
          timestamp: ts,
          role: 'tool',
          type: 'tool_result',
          tool_call_id: callId,
          name: resolvedName,
          output: outText,
        };
        if (pendingToolCalls.length > 0) {
          pendingToolResults.push(resultEntry);
        } else {
          entries.push(resultEntry);
        }
      }
      continue;
    }

    if (topType === 'event_msg' && payload?.type === 'token_count' && payload?.info && typeof payload.info === 'object') {
      const info = payload.info as Record<string, any>;
      if (typeof info.model_context_window === 'number' && info.model_context_window > 0) {
        effectiveCompactionWindow = Math.max(effectiveCompactionWindow ?? 0, info.model_context_window);
      }
      const resolvedWin = resolveProviderContextWindow(effectiveCompactionWindow);
      const totU = info.total_token_usage && typeof info.total_token_usage === 'object' ? info.total_token_usage : null;
      const lastU = info.last_token_usage && typeof info.last_token_usage === 'object' ? info.last_token_usage : null;
      if (!totU) continue;

      const cumIn = Number(totU.input_tokens ?? 0);
      const cumCached = Number(totU.cached_input_tokens ?? 0);
      const cumOut = Number(totU.output_tokens ?? 0);
      const cumReason = Number(totU.reasoning_output_tokens ?? 0);
      const cumTot = Number(totU.total_tokens ?? cumIn + cumOut);

      if (cumTot <= prevCumTotal) continue;

      modelTurns += 1;
      const callIn = lastU ? Number(lastU.input_tokens ?? Math.max(0, cumIn - prevCumIn)) : Math.max(0, cumIn - prevCumIn);
      const callCached = lastU
        ? Number(lastU.cached_input_tokens ?? Math.max(0, cumCached - prevCumCached))
        : Math.max(0, cumCached - prevCumCached);
      const callOut = lastU ? Number(lastU.output_tokens ?? Math.max(0, cumOut - prevCumOut)) : Math.max(0, cumOut - prevCumOut);
      const callReason = lastU ? Number(lastU.reasoning_output_tokens ?? 0) : 0;
      const callUncached = Math.max(0, callIn - callCached);
      const cumUncached = Math.max(0, cumIn - cumCached);

      peakCallInputTokens = Math.max(peakCallInputTokens, callIn);
      prevCumTotal = cumTot;
      prevCumIn = cumIn;
      prevCumCached = cumCached;
      prevCumOut = cumOut;
      latestTotalUsage = {
        input_tokens: cumIn,
        cached_input_tokens: cumCached,
        uncached_input_tokens: cumUncached,
        output_tokens: cumOut,
        reasoning_output_tokens: cumReason,
        total_tokens: cumTot,
      };

      const turnUsageItem: PerTurnContextUsage = {
        turn_index: modelTurns,
        timestamp: ts,
        model: currentModel,
        ...(currentEffort ? { reasoning_effort: currentEffort } : {}),
        context_window: resolvedWin,
        effective_compaction_window: effectiveCompactionWindow,
        input_tokens: callIn,
        cached_input_tokens: callCached,
        uncached_input_tokens: callUncached,
        output_tokens: callOut,
        reasoning_output_tokens: callReason,
        cumulative_input_tokens: cumIn,
        cumulative_cached_input_tokens: cumCached,
        cumulative_uncached_input_tokens: cumUncached,
        cumulative_total_tokens: cumTot,
      };
      perTurnUsage.push(turnUsageItem);

      entries.push({
        turn_index: modelTurns,
        timestamp: ts,
        role: 'assistant',
        type: 'model_response',
        raw_type: 'llm_api_turn',
        model: currentModel,
        ...(currentEffort ? { reasoning_effort: currentEffort } : {}),
        context_window: resolvedWin,
        effective_compaction_window: effectiveCompactionWindow,
        ...(pendingTexts.length ? { text: pendingTexts.join('\n\n') } : {}),
        ...(pendingReasoning.length ? { reasoning_summary: pendingReasoning.join('\n') } : {}),
        tool_calls: pendingToolCalls.map((tc) => ({ id: tc.id, name: tc.name, arguments: tc.arguments })),
        call_usage: {
          input_tokens: callIn,
          cached_input_tokens: callCached,
          uncached_input_tokens: callUncached,
          output_tokens: callOut,
          reasoning_output_tokens: callReason,
          total_tokens: callIn + callOut,
        },
        cumulative_usage: latestTotalUsage,
      });
      for (const tr of pendingToolResults) {
        entries.push({ ...tr, turn_index: modelTurns });
      }

      pendingTexts = [];
      pendingReasoning = [];
      pendingToolCalls = [];
      pendingToolResults = [];
    }
  }

  const finalProviderWin = resolveProviderContextWindow(effectiveCompactionWindow);

  if (pendingTexts.length > 0 || pendingToolCalls.length > 0 || pendingToolResults.length > 0) {
    if (modelTurns === 0) {
      modelTurns = 1;
    }
    entries.push({
      turn_index: modelTurns,
      timestamp: new Date().toISOString(),
      role: 'assistant',
      type: 'model_response',
      raw_type: 'llm_api_turn_tail',
      model: currentModel,
      context_window: finalProviderWin,
      effective_compaction_window: effectiveCompactionWindow,
      ...(pendingTexts.length ? { text: pendingTexts.join('\n\n') } : {}),
      tool_calls: pendingToolCalls.map((tc) => ({ id: tc.id, name: tc.name, arguments: tc.arguments })),
    });
    for (const tr of pendingToolResults) {
      entries.push({ ...tr, turn_index: modelTurns });
    }
  }

  if (entries.length === 0) {
    entries.push({ type: 'empty_trajectory', timestamp: new Date().toISOString() });
  }

  return {
    returnedModel: observedModel,
    modelTurns,
    toolCalls,
    totalTokens: latestTotalUsage ? latestTotalUsage.total_tokens! : null,
    inputTokens: latestTotalUsage ? latestTotalUsage.input_tokens! : null,
    cachedInputTokens: latestTotalUsage ? latestTotalUsage.cached_input_tokens! : null,
    uncachedInputTokens: latestTotalUsage ? latestTotalUsage.uncached_input_tokens! : null,
    outputTokens: latestTotalUsage ? latestTotalUsage.output_tokens! : null,
    reasoningOutputTokens:
      latestTotalUsage && typeof latestTotalUsage.reasoning_output_tokens === 'number'
        ? latestTotalUsage.reasoning_output_tokens
        : null,
    modelContextWindow: finalProviderWin,
    effectiveCompactionWindow,
    peakCallInputTokens: peakCallInputTokens > 0 ? peakCallInputTokens : null,
    perTurnUsage,
    normalizedJsonl: `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`,
    sanitizedSessionJsonl: `${sanitizedLines.join('\n')}\n`,
  };
}

/**
 * 解析 Codex NDJSON 或通用 CLI 事件流为标准 `trajectory.jsonl`（无原生 session 文件时的回退解析器）。
 */
export function parseRolloutStepsFromEvents(rawEventsText: string): {
  steps: number;
  toolCalls: number;
  totalTokens: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
  normalizedJsonl: string;
} {
  const lines = rawEventsText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let steps = 0;
  let toolCalls = 0;
  let finalUsage: Record<string, any> | undefined;
  const entries: Array<Record<string, any>> = [];

  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      const evType = String(ev?.type ?? '');
      const role = String(ev?.role ?? ev?.message?.role ?? '');
      const ts = typeof ev?.timestamp === 'string' ? ev.timestamp : undefined;

      if (evType === 'item.completed' && ev?.item && typeof ev.item === 'object') {
        const item = ev.item as Record<string, any>;
        if (
          item.type === 'command_execution' ||
          item.type === 'mcp_tool_call' ||
          item.type === 'web_search' ||
          item.type === 'file_change'
        ) {
          const callArgs =
            item.command ??
            item.arguments ??
            item.query ??
            (item.type === 'file_change' ? { changes: item.changes ?? [] } : item);
          const resolvedToolName =
            item.type === 'mcp_tool_call' ? `${item.server ?? 'mcp'}__${item.tool ?? 'call'}` : item.type;
          const resolvedToolOutput =
            typeof item.aggregated_output === 'string'
              ? item.aggregated_output
              : typeof item.result === 'string'
                ? item.result
                : Array.isArray(item.result?.content)
                  ? item.result.content.map((c: any) => (typeof c?.text === 'string' ? c.text : JSON.stringify(c))).join('\n')
                  : item.result !== undefined
                    ? JSON.stringify(item.result)
                    : item.changes !== undefined
                      ? JSON.stringify(item.changes)
                      : '';
          entries.push({
            ...(ts ? { timestamp: ts } : {}),
            role: 'assistant',
            type: 'model_response',
            raw_type: 'assistant_tool_turn',
            tool_calls: [{ id: item.id, name: resolvedToolName, arguments: callArgs }],
          });
          entries.push({
            ...(ts ? { timestamp: ts } : {}),
            role: 'tool',
            type: 'tool_result',
            tool_call_id: item.id,
            name: resolvedToolName,
            status: item.status ?? 'completed',
            exit_code: typeof item.exit_code === 'number' ? item.exit_code : null,
            output: resolvedToolOutput,
          });
          steps += 1;
          toolCalls += 1;
        } else if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
          entries.push({
            ...(ts ? { timestamp: ts } : {}),
            role: 'assistant',
            type: 'model_response',
            raw_type: 'agent_message',
            text: item.text,
            tool_calls: [],
          });
          steps += 1;
        }
        continue;
      }

      if (evType === 'turn.completed' && ev?.usage && typeof ev.usage === 'object') {
        finalUsage = ev.usage;
        continue;
      }

      if (evType === 'thread.started' || evType === 'turn.started' || evType === 'item.started') {
        continue;
      }

      entries.push(ev);
      if (
        role === 'assistant' ||
        role === 'model' ||
        evType === 'assistant' ||
        evType === 'model_response' ||
        evType === 'turn.completed'
      ) {
        steps += 1;
      }
      if (Array.isArray(ev?.tool_calls)) {
        toolCalls += ev.tool_calls.length;
      } else if (evType.includes('command_execution') || evType.includes('tool_use') || evType === 'tool_call') {
        toolCalls += 1;
      }
    } catch {
      entries.push({ type: 'raw_stdout_line', text: line });
    }
  }

  let totalTokens: number | null = null;
  let inputTokens: number | null = null;
  let cachedInputTokens: number | null = null;
  let uncachedInputTokens: number | null = null;
  let outputTokens: number | null = null;
  let reasoningOutputTokens: number | null = null;
  if (finalUsage) {
    const inTok = Number(finalUsage.input_tokens ?? 0);
    const cachedTok = Number(finalUsage.cached_input_tokens ?? 0);
    const outTok = Number(finalUsage.output_tokens ?? 0);
    const reasonTok = finalUsage.reasoning_output_tokens !== undefined ? Number(finalUsage.reasoning_output_tokens) : NaN;
    const tot = Number(finalUsage.total_tokens ?? inTok + outTok);
    totalTokens = Number.isFinite(tot) && tot > 0 ? tot : null;
    inputTokens = Number.isFinite(inTok) && inTok > 0 ? inTok : null;
    cachedInputTokens = Number.isFinite(cachedTok) && cachedTok >= 0 ? cachedTok : null;
    uncachedInputTokens = inputTokens !== null ? Math.max(0, inputTokens - (cachedInputTokens ?? 0)) : null;
    outputTokens = Number.isFinite(outTok) && outTok >= 0 ? outTok : null;
    reasoningOutputTokens = Number.isFinite(reasonTok) && reasonTok >= 0 ? reasonTok : null;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]!.role === 'assistant') {
        entries[i]!.usage = finalUsage;
        break;
      }
    }
  }

  if (steps === 0 && lines.length > 0) {
    steps = 1;
  }
  if (entries.length === 0) {
    entries.push({ type: 'empty_trajectory', timestamp: new Date().toISOString() });
  }
  return {
    steps,
    toolCalls,
    totalTokens,
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    normalizedJsonl: `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`,
  };
}
