/** 出题专用：经隔离的 Codex App Server stdio 执行原生 Goal/Fork，转发轮次与用量，归档本次线程。 */
import { runForkAuthoring } from '../agent/authoring-session';
import { withSessionRpc } from '../agent/session-rpc';

interface AuthoringSessionOptions {
  binary: string;
  args: string[];
  cwd: string;
  outputDir: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onProcess?: (pid: number | null) => void;
  onKillCleanup?: () => void;
  model: string;
  effort: string;
  mode: 'goal' | 'fork';
  objective: string;
  context: string;
  onEvent: (line: string) => Promise<void>;
}

type Totals = {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  reasoningOutputTokens?: number;
};

// App Server 发累计用量。子线程会重播父轮的 tokenUsage，不能再计算一次。
function usageDelta(total: Totals, previous?: Totals) {
  function difference(key: 'cachedInputTokens' | 'reasoningOutputTokens') {
    const to = total[key], from = previous ? previous[key] : 0;
    return to === undefined || from === undefined ? undefined : to - from;
  }
  return {
    input_tokens: total.inputTokens - (previous?.inputTokens ?? 0),
    cached_input_tokens: difference('cachedInputTokens'),
    output_tokens: total.outputTokens - (previous?.outputTokens ?? 0),
    reasoning_output_tokens: difference('reasoningOutputTokens'),
  };
}

// 可选计数缺失时仍保留已知用量。明细不参加 turn.completed 汇总。
function isUsageSnapshot(value: Totals | undefined): value is Totals {
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
  return !!value && valid(value.inputTokens) && valid(value.outputTokens)
    && (value.cachedInputTokens === undefined || valid(value.cachedInputTokens))
    && (value.reasoningOutputTokens === undefined || valid(value.reasoningOutputTokens));
}

const toolTypes: Record<string, string> = {
  commandExecution: 'command_execution',
  fileChange: 'file_change',
  mcpToolCall: 'mcp_tool_call',
  webSearch: 'web_search',
};

// 通知可能先于对应的 RPC 回执到达，包括自动开始的下一轮。按线程保序消费。
class ThreadEvents {
  private queue: { method: string; params: any }[] = [];
  private ready = Promise.withResolvers<void>();
  lastTurnId?: string;
  total?: Totals;

  get pendingTurn() {
    return this.queue.some(event => event.method === 'turn/started');
  }

  push(method: string, params: any) {
    this.queue.push({ method, params });
    this.ready.resolve();
  }

  async next() {
    if (!this.queue.length) {
      this.ready = Promise.withResolvers<void>();
      await this.ready.promise;
    }
    return this.queue.shift()!;
  }
}

export async function runCodexAuthoringSession(opts: AuthoringSessionOptions): Promise<void> {
  const home = opts.env.CODEX_HOME ?? '';
  if (!home) throw new Error('Codex 出题会话需要独立 CODEX_HOME');
  const threads = new Map<string, ThreadEvents>();
  const emit = (event: object) => opts.onEvent(JSON.stringify(event) + '\n');
  const onNotification = (method: string, params: any) => {
    switch (method) {
      case 'turn/started':
      case 'turn/completed':
      case 'thread/tokenUsage/updated':
      case 'thread/goal/updated':
      case 'thread/goal/cleared':
      case 'item/completed':
        threads.get(params.threadId)?.push(method, params);
    }
  };

  await withSessionRpc({ ...opts, onNotification }, async rpc => {
    await rpc.call('initialize', {
      clientInfo: { name: 'ai_distill', version: '1' },
      capabilities: { experimentalApi: true },
    });
    rpc.notify('initialized', {});
    const settings = {
      model: opts.model, cwd: opts.cwd, approvalPolicy: 'never',
      ephemeral: false, developerInstructions: opts.context,
      config: {
        model_reasoning_effort: opts.effort,
        default_permissions: 'author',
      },
    };
    async function start(parentId?: string) {
      const parent = parentId ? threads.get(parentId) : undefined;
      const filesystem: Record<string, string> = { ':root': 'read', [home]: 'write' };
      if (!parentId) filesystem[opts.outputDir] = 'write';
      const config = {
        ...settings.config,
        permissions: { author: { filesystem, network: { enabled: true } } },
      };
      const { thread } = parentId
        ? await rpc.call('thread/fork', {
            ...settings, config, threadId: parentId, lastTurnId: parent?.lastTurnId, excludeTurns: true,
          })
        : await rpc.call('thread/start', { ...settings, config });
      const id = thread?.id;
      if (typeof id !== 'string' || !id || threads.has(id)) throw new Error('Codex 出题线程 ID 无效');
      const events = new ThreadEvents();
      threads.set(id, events);
      if (parentId) {
        if (thread.forkedFromId !== parentId) throw new Error('Codex Fork 父线程不匹配');
        events.total = parent?.total;
        await emit({ type: 'distill.thread.forked', thread_id: id, parent_thread_id: parentId });
      } else {
        await emit({ type: 'thread.started', thread_id: id });
      }
      return id;
    }

    async function run(threadId: string, prompt: string) {
      const events = threads.get(threadId)!;
      const goal = opts.mode === 'goal';
      if (goal) {
        // active 会自动开始首轮及续轮，不再发送 turn/start。
        await rpc.call('thread/goal/set', {
          threadId, objective: prompt, status: 'active', origin: 'user',
        });
      } else {
        await rpc.call('turn/start', { threadId, input: [{ type: 'text', text: prompt }] });
      }
      let message = '';
      let current: Totals | undefined;
      let turnId: string | undefined;
      for (;;) {
        const { method, params } = await events.next();
        const ids = { thread_id: threadId, turn_id: turnId };
        switch (method) {
          case 'thread/goal/cleared':
            throw new Error('Codex Goal 在出题结束前被清除');
          case 'thread/goal/updated':
            await emit({ type: 'distill.goal', ...ids, status: params.goal.status });
            if (!turnId && !['active', 'complete'].includes(params.goal.status)) {
              throw new Error('Codex Goal 未完成：' + params.goal.status);
            }
            break;
          case 'turn/started':
            turnId = params.turn.id;
            message = '';
            current = undefined;
            await emit({ type: 'turn.started', thread_id: threadId, turn_id: turnId });
            break;
          case 'thread/tokenUsage/updated': {
            const total = params.tokenUsage?.total;
            if (!turnId || params.turnId !== turnId || !isUsageSnapshot(total)) break;
            const delta = usageDelta(total, current ?? events.total);
            if (Object.values(delta).some(n => n !== undefined && n < 0)) break;
            if (delta.input_tokens || delta.output_tokens) {
              await emit({ type: 'distill.usage_delta', ...ids, observed_at: Date.now(), delta });
            }
            current = total;
            break;
          }
          case 'item/completed': {
            const item = params.item;
            if (item.type === 'agentMessage' && item.phase !== 'commentary') message = item.text;
            const type = toolTypes[item.type];
            if (type) await emit({ type: 'item.completed', ...ids, item: { type, id: item.id } });
            break;
          }
          case 'turn/completed': {
            if (!turnId || params.turn.id !== turnId || params.turn.status !== 'completed') {
              await emit({ type: 'turn.failed', ...ids, status: params.turn.status });
              throw new Error('Codex 出题轮次未完成：' + params.turn.status);
            }
            const usage = current && usageDelta(current, events.total);
            await emit({ type: 'turn.completed', ...ids, usage });
            events.lastTurnId = turnId;
            events.total = current ?? events.total;
            turnId = undefined;
            if (!goal) return message;
            const state = await rpc.call('thread/goal/get', { threadId });
            const status = state.goal?.status;
            await emit({ type: 'distill.goal', ...ids, status: status ?? 'missing', source: 'get' });
            // 若回读期间已经自动续轮，complete 可能来自新一轮，等其最终交付。
            if (events.pendingTurn) break;
            if (status === 'complete') return message;
            if (status !== 'active') throw new Error('Codex Goal 未完成：' + (status ?? 'missing'));
            break;
          }
        }
      }
    }

    try {
      const id = await start();
      if (opts.mode === 'goal') await run(id, opts.objective);
      else await runForkAuthoring(id, run, start, opts.objective);
    } finally {
      if (!opts.signal?.aborted) {
        await Promise.allSettled([...threads.keys()].map(threadId => rpc.call('thread/archive', { threadId })));
      }
    }
  });
}
