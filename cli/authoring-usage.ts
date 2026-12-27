/** workflow authoring usage：只读本机作者事件，输出协议用量、位置与对账结果，不转发正文。 */
import {constants} from 'node:fs';
import {open, realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline';

const counters = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'] as const;
const rawFields = [...counters, 'cache_read_tokens', 'cache_write_tokens', 'thinking_tokens', 'total_tokens',
  'inputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'outputTokens', 'thoughtTokens', 'totalTokens'];

function numericUsage(value: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  if (!value || typeof value !== 'object') return result;
  for (const key of rawFields) {
    const n = (value as Record<string, unknown>)[key];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) result[key] = n;
  }
  return result;
}

function codexUsage(raw: unknown) {
  const usage = numericUsage(raw);
  const input = usage.input_tokens, cached = usage.cached_input_tokens;
  if (input !== undefined && cached !== undefined && input >= cached) usage.uncached_input_tokens = input - cached;
  return usage;
}

export async function readAuthoringUsage(workspace: string) {
  const dir = join(await realpath(workspace), 'output');
  if (await realpath(dir) !== dir) throw new Error('作者输出目录不能是软链');
  const file = await open(join(dir, 'events.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('作者事件不是普通文件');
    const records = [];
    let line = 0, invalidLines = 0, turn = 0;
    let updates: Record<string, number>[] = [];
    const lines = createInterface({input: file.createReadStream({autoClose:false}), crlfDelay:Infinity});
    for await (const text of lines) {
      line++;
      if (!text.trim()) continue;
      let event;
      try {
        event = JSON.parse(text);
      } catch {
        invalidLines++;
        continue;
      }
      if (event?.type === 'turn.started') {
        turn++;
        updates = [];
      } else if (event?.type === 'distill.usage_delta') {
        const usage = codexUsage(event.delta);
        updates.push(usage);
        records.push({source:'codex.update', line, turn, usage,
          observed_at:Number.isSafeInteger(event.observed_at) ? event.observed_at : null});
      } else if (event?.type === 'turn.completed') {
        const usage = codexUsage(event.usage);
        // 更新与本轮合计是同一笔用量。旧日志只有合计时不能声称对账通过。
        const complete = updates.length > 0 && counters.every(key =>
          usage[key] !== undefined && updates.every(item => item[key] !== undefined));
        const reconciled = complete ? counters.every(key =>
          updates.reduce((sum, item) => sum + item[key]!, 0) === usage[key]) : null;
        records.push({source:'codex.turn', line, turn, usage, reconciled});
        updates = [];
      } else if (event?.type === 'distill.acp_turn') {
        records.push({source:'agy.acp_turn', line, usage:numericUsage(event.usage)});
      } else if (event?.event === 'result') {
        records.push({source:'agy.result', line, usage:numericUsage(event.result?.usage)});
      }
    }
    return {records, invalid_lines:invalidLines};
  } finally {
    await file.close();
  }
}
