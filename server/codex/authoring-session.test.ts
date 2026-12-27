/** 用隔离 stdio 替身验证出题 Goal 自动续轮、Fork 父子归属、聚合计费及失败退出；不访问账户。 */
import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCodexAuthoringSession } from './authoring-session';

const fixture = String.raw`
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const kind = process.argv[2];
const send = message => console.log(JSON.stringify(message));
let seq = 0;
const totals = {parent: 0, child: 0};
function turn(threadId) {
  const turnId = 'turn-' + (++seq);
  const notify = (method, data) => send({method, params: {threadId, turnId, ...data}});
  notify('turn/started', {turn: {id: turnId}});
  notify('item/completed', {item: {id: 'item', type: 'agentMessage', text: 'candidate'}});
  const n = ++totals[threadId];
  const total = {inputTokens: 20*n, outputTokens: 5*n, cachedInputTokens: 2*n, reasoningOutputTokens: n};
  if (kind === 'partial') delete total.reasoningOutputTokens;
  const partial = {...total, inputTokens:20*n-8, cachedInputTokens:2*n-1, outputTokens:5*n-3};
  notify('thread/tokenUsage/updated', {tokenUsage: {total:partial}});
  notify('thread/tokenUsage/updated', {tokenUsage: {total:partial}});
  notify('thread/tokenUsage/updated', {tokenUsage: {total}});
  notify('thread/tokenUsage/updated', {tokenUsage: {total:partial}});
  notify('thread/tokenUsage/updated', {turnId:'stale', tokenUsage: {total:{...total,inputTokens:9999}}});
  if (kind === 'goal' && seq === 2) notify('thread/goal/updated', {goal: {status:'complete'}});
  notify('turn/completed', {turn: {id: turnId, status: kind === 'interrupted' ? 'interrupted' : 'completed'}});
}
createInterface({input:process.stdin}).on('line', line => {
  appendFileSync('calls', line+'\n');
  const {id,method,params} = JSON.parse(line);
  if (id === undefined) return;
  const reply = result => send({id,result});
  if (method === 'thread/start') reply({thread:{id:'parent'}});
  else if (method === 'thread/goal/set') {
    if (kind === 'cancel') return;
    turn('parent');
    if (kind === 'goal') turn('parent');
    reply({goal:{status:'active'}});
  } else if (method === 'thread/goal/get') reply({goal:{status:kind==='blocked'?'blocked':'complete'}});
  else if (method === 'turn/start') {
    turn(params.threadId);
    reply({});
  } else if (method === 'thread/fork') {
    totals.child = totals.parent;
    reply({thread:{id:'child',forkedFromId:kind==='wrong-parent'?'other':'parent'}});
  } else reply({});
});
`;

async function exercise(kind: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'authoring-session-'));
  const args = [join(cwd, 'fixture.mjs'), kind];
  const outputDir = join(cwd, 'output');
  const events: any[] = [];
  const controller = new AbortController();
  try {
    await writeFile(args[0]!, fixture);
    await runCodexAuthoringSession({
      binary: process.execPath, args, cwd, outputDir, env: { HOME: cwd, CODEX_HOME: join(cwd, 'home') },
      signal: controller.signal, model: 'gpt-6.3-astra', effort: 'medium',
      mode: ['fork', 'wrong-parent'].includes(kind) ? 'fork' : 'goal',
      objective: '本题 SKILL.md 原文\n', context: '本题路径',
      async onEvent(line) {
        const event = JSON.parse(line);
        events.push(event);
        if (kind === 'cancel' && event.type === 'thread.started') controller.abort();
      },
    });
    const calls = (await readFile(join(cwd, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const requests = (method: string) => calls.filter(req => req.method === method).map(req => req.params);
    const turns = events.filter(event => event.type === 'turn.completed');
    return { requests, events, turns, outputDir };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test('Goal 仅设置原文一次，等待自动续轮完成，按轮计算用量', async () => {
  const { requests, turns, events } = await exercise('goal');
  expect(requests('thread/start')[0]).toMatchObject({
    ephemeral: false, developerInstructions: '本题路径', config: { model_reasoning_effort: 'medium' },
  });
  expect(requests('thread/goal/set')).toEqual([
    { threadId: 'parent', objective: '本题 SKILL.md 原文\n', status: 'active', origin: 'user' },
  ]);
  expect(requests('turn/start')).toEqual([]);
  expect(turns.map(turn => turn.usage.input_tokens)).toEqual([20, 20]);
  const deltas = events.filter(e => e.type === 'distill.usage_delta');
  expect(deltas.map(e => e.delta.input_tokens)).toEqual([12, 8, 12, 8]);
  expect(deltas[1].delta).toEqual({input_tokens:8, cached_input_tokens:1, output_tokens:3, reasoning_output_tokens:0});
  expect(events.at(-1)).toMatchObject({ type: 'distill.goal', source: 'get', status: 'complete' });
  expect(requests('thread/archive')).toEqual([{ threadId: 'parent' }]);
});

test('Fork 从已完成首轮分支，分支不写交付物，不重复统计继承的 Token', async () => {
  const { requests, turns, events, outputDir } = await exercise('fork');
  const branch = requests('thread/fork')[0];
  expect(branch).toMatchObject({ threadId: 'parent', lastTurnId: 'turn-1' });
  expect(branch.config.permissions.author.filesystem[outputDir]).toBeUndefined();
  expect(turns.map(turn => turn.thread_id)).toEqual(['parent', 'child', 'parent', 'parent']);
  expect(turns.map(turn => turn.usage.input_tokens)).toEqual([20, 20, 20, 20]);
  expect(events.filter(e => e.type === 'distill.usage_delta' && e.thread_id === 'child')
    .map(e => e.delta.input_tokens)).toEqual([12, 8]);
  expect(events).toContainEqual({ type: 'distill.thread.forked', parent_thread_id: 'parent', thread_id: 'child' });
  expect(requests('thread/archive')).toHaveLength(2);
});

test('缺推理计数时保留已知回执，不推算缺项', async () => {
  const {turns} = await exercise('partial');
  expect(turns[0].usage).toEqual({input_tokens:20, cached_input_tokens:2, output_tokens:5});
});

test('中断轮、未完成目标、错误的分支来源和取消都不产生成功终态', async () => {
  await Promise.all([
    expect(exercise('interrupted')).rejects.toThrow('interrupted'),
    expect(exercise('blocked')).rejects.toThrow('blocked'),
    expect(exercise('wrong-parent')).rejects.toThrow('父线程不匹配'),
    expect(exercise('cancel')).rejects.toThrow('取消'),
  ]);
});
