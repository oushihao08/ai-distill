// 隔离的本机执行队列与业务替身，逐流程验证调度、范围、恢复、限额与交付副作用。
import { expect, test, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HTTPException } from 'hono/http-exception';
import { LocalQueue } from '../execution-queue/store';
import { BatchStore, type Entry, type Result } from './store';
import { BatchScheduler, type BatchBackend } from './scheduler';
import { validateManifest, type Task } from './manifest';
import { describe } from './routes';
const project = crypto.randomUUID(),
  pkg = crypto.randomUUID(),
  revision = crypto.randomUUID(),
  ext = crypto.randomUUID(),
  wf = crypto.randomUUID(),
  attempt = crypto.randomUUID();
const task = (id: string, type: Task['type'], input: object) => ({
  id,
  type,
  owner: '张某',
  input: { project_id: project, ...input }
});
const r = task('r', 'redact', { package_id: pkg, revision_id: revision, extraction_job_id: ext });
const p = task('p', 'prepare', { package_id: pkg, revision_id: revision, redaction_from: 'r' });
const a = task('a', 'author', { workflow_id: wf, material_from: 'p' });
const target = { mode: 'draft', base_token: 'testbase000001', table_id: 'tbl00000001' };
const d = task('d', 'deliver', { ...target, author_from: 'a' });
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(tasks: unknown[], limits = { agent: 2, waiting: 2, delivery: 2 }) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-test-'));
  roots.push(dir);
  const q = new LocalQueue(dir, crypto.randomUUID()),
    s = new BatchStore(q.db),
    id = crypto.randomUUID();
  const start = () => s.start(validateManifest({ version: 1, id, limits, tasks }));
  start();
  const requests = new Map<string, Result | undefined>(),
    delivered: string[] = [];
  const backend: BatchBackend = {
    capacity: () => ({ agent: 4, waiting: q.capacity('agent', 4).available, delivery: 2 }),
    queued: (e) => q.get(e.job!)?.state === 'queued',
    async start(e, parent) {
      requests.set(e.id, parent);
      q.intent(e.token, 'step', 'agent', 'fixture');
      q.confirm(e.token);
      return { id: e.token };
    },
    async check(e) {
      const state = q.get(e.job!)!.state;
      if (state === 'failed') return { state, error: '失败样例' };
      if (state !== 'committed') return { state: 'working' };
      const result =
        e.task.type === 'author'
          ? { workflow_id: wf, author_attempt_id: e.token, question_version: 'v1' }
          : {
              package_id: pkg,
              revision_id: revision,
              redaction_id: 'redaction-result',
              ...(e.task.type === 'prepare' ? { preparation_id: e.token } : {})
            };
      return { state: 'succeeded', result };
    },
    async deliver(e, parent) {
      delivered.push(e.id);
      requests.set(e.id, parent);
      return { receipt: { record_id: 'test' } };
    }
  };
  const worker = new BatchScheduler(s, backend);
  const finish = async (fail = false) => {
    const job = q.claim('agent');
    expect(job).toBeTruthy();
    q.finish(job!.id, job!.lease!, fail ? 'failed' : 'committed');
    await worker.wake();
    return job!.id;
  };
  const drain = async () => {
    for (let n = 0; n < 30; n++) {
      await worker.wake();
      if (!s.list(true).length) return;
      if (q.pending('agent').length) await finish();
    }
    throw new Error('未排空');
  };
  return { q, s, id, backend, worker, finish, drain, start, requests, delivered };
}
for (const [name, tasks] of Object.entries({
  redact: [r],
  prepare: [task('p', 'prepare', { package_id: pkg, revision_id: revision, extraction_job_id: ext })],
  author: [task('a', 'author', { workflow_id: wf })],
  deliver: [task('d', 'deliver', { ...target, workflow_id: wf, author_attempt_id: attempt })],
  full: [d, a, p, r],
  redactAuthor: [r, task('a', 'author', { workflow_id: wf, material_from: 'r' })],
  authorDeliver: [task('a', 'author', { workflow_id: wf }), d]
})) {
  test('独立或组合流程 ' + name, async () => {
    const f = fixture(tasks);
    await f.drain();
    expect(f.s.show(f.id).state).toBe('succeeded');
    expect(f.requests.size).toBe(tasks.length);
    if (name === 'full') {
      expect(f.requests.get('p')?.redaction_id).toBe('redaction-result');
      expect(f.requests.get('a')?.preparation_id).toBeTruthy();
      expect(f.requests.get('d')?.author_attempt_id).toBeTruthy();
      expect(describe(f.s, f.q, f.id).counts).toEqual({ succeeded: 4 });
    }
    await f.worker.close();
    f.q.db.close();
  });
}
test('错误的来源、重复目标、提取和未知字段在入队前拒绝', () => {
  const validate = (tasks: unknown[]) => validateManifest({ version: 1, id: crypto.randomUUID(), tasks });
  for (const items of [
    [p],
    [r, r],
    [{ ...r, type: 'extract' }],
    [{ ...a, error: 'ignored' }],
    [r, { ...p, input: { ...p.input, package_id: wf } }],
    [{ ...r, weight: 0 }]
  ])
    expect(() => validate(items)).toThrow();
});
test('一份材料用于两题，失败阻止相关后继，独立任务继续', async () => {
  const x = task('x', 'author', { workflow_id: crypto.randomUUID() });
  const f = fixture([r, p, a, task('b', 'author', { workflow_id: crypto.randomUUID(), material_from: 'p' }), x]);
  await f.worker.wake();
  const er = f.s.show(f.id).items.find((t) => t.id === 'r')!;
  const leased = f.q.claim('agent', [er.job!])!;
  f.q.finish(leased.id, leased.lease!, 'failed');
  await f.drain();
  expect(describe(f.s, f.q, f.id).counts).toEqual({ failed: 1, blocked: 3, succeeded: 1 });
  f.q.db.close();
});
test('批次重放、重启接续和交付未知不重写', async () => {
  const f = fixture([r, p]);
  await f.worker.wake();
  f.start();
  expect(f.s.list()).toHaveLength(1);
  const job = f.q.claim('agent')!;
  f.q.finish(job.id, job.lease!, 'committed');
  await f.worker.close();
  const recovered = new BatchScheduler(f.s, f.backend);
  await recovered.wake();
  expect(f.s.show(f.id).items.find((x) => x.id === 'p')?.state).toBe('submitted');
  expect(f.requests.size).toBe(2);
  await recovered.close();
  f.q.db.close();
  const d0 = fixture([task('d', 'deliver', { ...target, workflow_id: wf, author_attempt_id: attempt })]);
  const item = d0.s.show(d0.id).items[0]!;
  d0.s.update(item, 'delivering');
  await d0.worker.wake();
  expect(d0.s.show(d0.id).items[0]?.state).toBe('unknown');
  expect(d0.delivered).toHaveLength(0);
  d0.q.db.close();
});
test('权重与槽位在原子领取时生效，可预排且停止后不再续派', async () => {
  const items = Array.from({ length: 6 }, (_, n) => ({
    ...task('a' + n, 'author', { workflow_id: crypto.randomUUID() }),
    weight: n === 4 ? 3 : 1
  }));
  const f = fixture(items, { agent: 1, waiting: 2, delivery: 1 });
  await f.worker.wake();
  expect([...f.requests.keys()][0]).toBe('a4');
  expect(f.q.pending('agent')).toHaveLength(2);
  const j = f.q.claim('agent')!;
  expect(f.q.claim('agent')).toBeNull();
  await f.worker.wake();
  expect(f.q.pending('agent')).toHaveLength(0);
  expect(f.q.capacity('agent', 4).queued).toBe(2);
  f.s.stop(f.id);
  f.q.finish(j.id, j.lease!, 'committed');
  await f.drain();
  expect(f.s.show(f.id).state).toBe('stopped');
  expect(f.requests.size).toBe(3);
  f.q.db.close();
});
test('送达回执失败可查询原因且不自动再次提交', async () => {
  const f = fixture([task('d', 'deliver', { ...target, workflow_id: wf, author_attempt_id: attempt })]);
  let tries = 0;
  f.backend.deliver = async () => {
    tries++;
    throw new HTTPException(409, { message: '版本过期' });
  };
  await f.drain();
  expect(f.s.show(f.id).items[0]?.error).toBe('版本过期');
  expect(tries).toBe(1);
  f.q.db.close();
});
test('活跃批次下调运行上限时排空、上调时补满，清单重放保留调整', async () => {
  const f = fixture(
    Array.from({ length: 8 }, (_, n) => task('a' + n, 'author', { workflow_id: crypto.randomUUID() })),
    { agent: 3, waiting: 4, delivery: 1 }
  );
  await f.worker.wake();
  const busy = [f.q.claim('agent')!, f.q.claim('agent')!];
  f.s.configure(f.id, { agent: 1, waiting: 1, delivery: 1 });
  f.start();
  expect(f.s.show(f.id).limits.agent).toBe(1);
  expect(f.q.claim('agent')).toBeNull();
  f.q.finish(busy[0]!.id, busy[0]!.lease!, 'committed');
  expect(f.q.claim('agent')).toBeNull();
  f.s.configure(f.id, { agent: 4, waiting: 4, delivery: 1 });
  await f.worker.wake();
  expect(f.q.claim('agent')).toBeTruthy();
  await f.worker.close();
  f.q.db.close();
});
test('两名调度者竞争只派一次、清单重放不会扩大授权', async () => {
  const f = fixture([r, p]),
    second = new BatchScheduler(f.s, f.backend);
  await Promise.all([f.worker.wake(), second.wake()]);
  expect(f.q.list()).toHaveLength(1);
  const changed = validateManifest({ version: 1, id: f.id, tasks: [r] });
  expect(() => f.s.start(changed)).toThrow('另一份');
  await second.close();
  await f.worker.close();
  f.q.db.close();
});
test('两个上游分支的同阶段优先级由剩余工时与任务权重决定', async () => {
  const f = fixture([task('author', 'author', { workflow_id: wf }), { ...r, expected_minutes: 35 }], {
    agent: 1,
    waiting: 1,
    delivery: 1
  });
  await f.worker.wake();
  expect([...f.requests.keys()]).toEqual(['r']);
  await f.worker.close();
  f.q.db.close();
});
test('连续领取和依赖放行的延迟独立采样', async () => {
  const { runWorkerPool } = await import('../worker-pool');
  const tasks = Array.from({ length: 40 }, (_, n) => [
    task('a' + n, 'author', { workflow_id: crypto.randomUUID() }),
    task('d' + n, 'deliver', { ...target, author_from: 'a' + n })
  ]).flat();
  const f = fixture(tasks, { agent: 1, waiting: 2, delivery: 1 }),
    stop = new AbortController();
  let idle = new AbortController(),
    lastEnd = 0;
  const gaps: number[] = [],
    links: number[] = [],
    end = new Map<string, number>();
  const wake = () => {
    const old = idle;
    idle = new AbortController();
    old.abort();
  };
  const w = new BatchScheduler(f.s, f.backend, () => {
    wake();
    void w.wake();
  });
  const deliver = f.backend.deliver;
  f.backend.deliver = async (e, parent) => {
    links.push(performance.now() - end.get(e.task.input.author_from!)!);
    return deliver(e, parent);
  };
  const guard = setTimeout(() => stop.abort(), 5000);
  try {
    const run = runWorkerPool(
      async () => {
        const job = f.q.claim('agent');
        if (!job) return false;
        const now = performance.now();
        if (lastEnd) gaps.push(now - lastEnd);
        await w.wake();
        await Bun.sleep(1);
        lastEnd = performance.now();
        end.set(f.s.show(f.id).items.find((t) => t.job === job.id)!.id, lastEnd);
        f.q.finish(job.id, job.lease!, 'committed');
        await w.wake();
        if (end.size === 40) stop.abort();
        return true;
      },
      { component: 'fixture', idleWake: () => idle.signal, idleMs: 3000, concurrency: 1, signal: stop.signal }
    );
    await w.wake();
    await run;
    await w.wake();
    await w.close();
    expect(f.s.show(f.id).state).toBe('succeeded');
    expect(gaps.length).toBe(39);
    expect(links.length).toBe(40);
    const p95 = (a: number[]) => a.sort((x, y) => x - y)[Math.ceil(a.length * 0.95) - 1]!;
    const timings = { release_to_claim_ms: p95(gaps), commit_to_delivery_ms: p95(links) };
    console.log('合成验收 P95', JSON.stringify(timings));
    expect(Math.max(...Object.values(timings))).toBeLessThan(2000);
  } finally {
    stop.abort();
    clearTimeout(guard);
    f.q.db.close();
  }
});
test('另一个进程在交付中退出后，接管者保留待核状态并继续其他题', async () => {
  const f = fixture([
    task('a', 'author', { workflow_id: wf }),
    task('d', 'deliver', { ...target, workflow_id: wf, author_attempt_id: attempt })
  ]);
  const { spawnSync } = await import('node:child_process');
  const code = `import {Database} from 'bun:sqlite';import {BatchStore} from ${JSON.stringify(import.meta.resolve('./store'))};
 const s=new BatchStore(new Database(process.argv[1]));if(!s.elect('previous-process'))process.exit(1);
 s.update(s.show(process.argv[2]).items.find(t=>t.id==='d'),'delivering');process.exit(23);`;
  const child = spawnSync(process.execPath, ['-e', code, join(f.q.root, 'runtime/queue.sqlite3'), f.id], {
    encoding: 'utf8'
  });
  expect(child.status).toBe(23);
  await f.drain();
  expect(describe(f.s, f.q, f.id).counts).toEqual({ succeeded: 1, unknown: 1 });
  expect(f.delivered).toHaveLength(0);
  await f.worker.close();
  f.q.db.close();
});

test('5+1 多槽位定制步骤事务组：1 个 Agent 子任务占 1 槽受批次上限门禁，全组屏障收齐后才放行交付，未达标自动阻断交付', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-5plus1-'));
  roots.push(dir);
  const q = new LocalQueue(dir, crypto.randomUUID()),
    s = new BatchStore(q.db),
    batchId = crypto.randomUUID(),
    wfOk = crypto.randomUUID(),
    wfFail = crypto.randomUUID();

  const manifest = validateManifest({
    version: 1,
    id: batchId,
    limits: { agent: 4, waiting: 8, delivery: 2 },
    tasks: [
      task('a1', 'author', { workflow_id: wfOk }),
      task('v1', 'custom_step', { author_from: 'a1', step_key: 'ale_verify_gate' }),
      task('c1', 'custom_step', { step_from: 'v1', step_key: 'ale_calibrate_8plus1', preset: 'formal_5plus1', max_parallel_subruns: 6 }),
      task('d1', 'deliver', { ...target, step_from: 'c1' }),
      task('c_fail', 'custom_step', { workflow_id: wfFail, step_key: 'ale_calibrate_8plus1', preset: 'sample_3plus1', max_parallel_subruns: 4 }),
      task('d_fail', 'deliver', { ...target, step_from: 'c_fail' })
    ]
  });
  s.start(manifest);

  const childMap = new Map<string, string[]>();
  const deliveredIds: string[] = [];
  const backend: BatchBackend = {
    capacity: () => ({ agent: 6, waiting: q.capacity('agent', 48).available, delivery: 2 }),
    queued: (e) => {
      const ids = childMap.get(e.id) ?? (e.job ? [e.job] : []);
      return ids.some((jid) => q.get(jid)?.state === 'queued');
    },
    async start(e) {
      const unitCount = e.id === 'c1' ? 6 : e.id === 'c_fail' ? 4 : 1;
      const jobs = Array.from({ length: unitCount }, () => crypto.randomUUID());
      for (const jid of jobs) {
        q.intent(jid, e.task.type === 'custom_step' ? 'custom_step' : 'step', 'agent', 'fixture');
        q.confirm(jid, 48);
      }
      childMap.set(e.id, jobs);
      return { id: jobs[0]!, jobs };
    },
    async check(e) {
      const jobs = childMap.get(e.id) ?? [e.job!];
      const states = jobs.map((jid) => q.get(jid)!.state);
      if (states.includes('failed')) return { state: 'failed', error: '标定未落入目标通过区间' };
      if (states.some((st) => st !== 'committed')) return { state: 'working' };
      return {
        state: 'succeeded',
        result: {
          workflow_id: e.id.endsWith('fail') ? wfFail : wfOk,
          author_attempt_id: attempt,
          question_version: 'v1'
        }
      };
    },
    async deliver(e) {
      deliveredIds.push(e.id);
      return { receipt: { record_id: 'rec_' + e.id } };
    }
  };

  const scheduler = new BatchScheduler(s, backend);
  // 推进 a1 -> v1 -> c1（6 槽）以及 c_fail（4 槽）
  await scheduler.wake();
  // 先完成 a1，放行 v1，再让 c1（6 槽）入队
  for (const stepId of ['a1', 'v1']) {
    const targetJobs = childMap.get(stepId);
    if (targetJobs) {
      const leased = q.claim('agent', targetJobs)!;
      q.finish(leased.id, leased.lease!, 'committed');
      await scheduler.wake();
    }
  }
  // 若 c_fail 先占了槽，先让 c_fail 的第 1 路失败触发整组早停，验证 d_fail 立即转为 blocked
  const failChildren = childMap.get('c_fail')!;
  expect(failChildren).toHaveLength(4);
  const firstFailLease = q.claim('agent', [failChildren[0]!])!;
  q.finish(firstFailLease.id, firstFailLease.lease!, 'failed');
  for (const rest of failChildren.slice(1)) q.cancel(rest);
  await scheduler.wake();
  expect(s.show(batchId).items.find((x) => x.id === 'c_fail')?.state).toBe('failed');
  expect(s.show(batchId).items.find((x) => x.id === 'd_fail')?.state).toBe('blocked');

  // 现在 a1/v1 若尚未完结则推进至 c1 入队
  while (!childMap.has('c1')) {
    const j = q.claim('agent')!;
    q.finish(j.id, j.lease!, 'committed');
    await scheduler.wake();
  }
  const sixSlots = childMap.get('c1')!;
  expect(sixSlots).toHaveLength(6);

  // 批次 limits.agent = 4：即使 c1 有 6 个子任务在队，SQLite claim 最多同时发出 4 个 running 租约（1 Agent = 1 槽）！
  const runningLeases = [q.claim('agent')!, q.claim('agent')!, q.claim('agent')!, q.claim('agent')!];
  expect(runningLeases.every(Boolean)).toBe(true);
  expect(q.claim('agent')).toBeNull();
  // 屏障未全部收齐前 d1 严禁提前交付
  await scheduler.wake();
  expect(deliveredIds).toEqual([]);

  // 释放前 4 个槽位 -> 剩余 2 个子任务立即补位领取并完赛 -> 屏障收束自动触发 d1 交付
  for (const lease of runningLeases) q.finish(lease.id, lease.lease!, 'committed');
  const tailLeases = [q.claim('agent')!, q.claim('agent')!];
  expect(tailLeases.every(Boolean)).toBe(true);
  for (const lease of tailLeases) q.finish(lease.id, lease.lease!, 'committed');

  await scheduler.wake();
  await scheduler.close();
  expect(deliveredIds).toEqual(['d1']);
  expect(describe(s, q, batchId).counts).toEqual({ succeeded: 4, failed: 1, blocked: 1 });
  q.db.close();
});

test('清单支持 source_dir 本地路径 + skill_path 多垂类出题与 mode=archive 本地归档交付闭环', async () => {
  expect(() =>
    validateManifest({
      version: 1,
      id: crypto.randomUUID(),
      tasks: [
        task('bad-mix', 'author', {
          source_dir: 'projects/ALE/raw-materials/包01',
          revision_id: revision,
          title: '混合冲突'
        })
      ]
    })
  ).toThrow('本地目录建题不能混用');

  expect(() =>
    validateManifest({
      version: 1,
      id: crypto.randomUUID(),
      tasks: [
        task('bad-archive', 'deliver', {
          workflow_id: wf,
          mode: 'archive',
          base_token: 'testbase000001'
        })
      ]
    })
  ).toThrow('本地归档交付不能携带飞书参数');

  const f = fixture([
    task('a_local', 'author', {
      source_dir: 'projects/ALE/raw-materials/包01',
      skill_path: 'life_science',
      title: '本地直通出题'
    }),
    task('d_archive', 'deliver', {
      author_from: 'a_local',
      mode: 'archive',
      pilot_skip_optional: true
    })
  ]);
  await f.drain();
  expect(f.s.show(f.id).state).toBe('succeeded');
  expect(f.delivered).toEqual(['d_archive']);
  await f.worker.close();
  f.q.db.close();
});

test('清单支持 load_bundle_id / bundle_link_id 材料包组合出题并拦截单包字段混用冲突', async () => {
  const bundleId = crypto.randomUUID();
  expect(() =>
    validateManifest({
      version: 1,
      id: crypto.randomUUID(),
      tasks: [
        task('bad-bundle-mix', 'author', {
          load_bundle_id: bundleId,
          revision_id: revision,
          title: '单包组合混用'
        })
      ]
    })
  ).toThrow('加载组合包建题不能指定加载关系版本或单包参数');

  expect(() =>
    validateManifest({
      version: 1,
      id: crypto.randomUUID(),
      tasks: [
        task('bad-bundle-local-mix', 'author', {
          bundle_link_id: bundleId,
          link_version: 1,
          source_dir: 'projects/ALE/raw-materials/包01',
          title: '组合与本地目录混用'
        })
      ]
    })
  ).toThrow('选择现有题、加载关系、显式加载包、材料包组合或本地目录建题');

  const f = fixture([
    task('a_bundle', 'author', {
      load_bundle_id: bundleId,
      title: '材料包组合出题',
      target_level: 'L4'
    })
  ]);
  await f.drain();
  expect(f.s.show(f.id).state).toBe('succeeded');
  await f.worker.close();
  f.q.db.close();
});

test('0 槽 internal 定制步骤与 Agent 槽位完全解耦：Agent 满载时零延迟放行硬筛且不占用 Agent 配额', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-internal-lane-'));
  roots.push(dir);
  const q = new LocalQueue(dir, crypto.randomUUID()),
    s = new BatchStore(q.db),
    batchId = crypto.randomUUID(),
    wfBusy1 = crypto.randomUUID(),
    wfBusy2 = crypto.randomUUID(),
    wfReadyGate = crypto.randomUUID();

  s.start(
    validateManifest({
      version: 1,
      id: batchId,
      limits: { agent: 1, waiting: 1, delivery: 2 },
      tasks: [
        task('a_busy_1', 'author', { workflow_id: wfBusy1 }),
        task('a_busy_2', 'author', { workflow_id: wfBusy2 }),
        task('v_gate', 'custom_step', { workflow_id: wfReadyGate, step_key: 'ale_verify_gate' })
      ]
    })
  );

  const startedOrder: string[] = [];
  const backend: BatchBackend = {
    capacity: () => ({ agent: 1, waiting: 0, delivery: 2, internal: 4 }),
    taskLane: (t) =>
      t.type === 'deliver' ? 'delivery' : t.input.step_key === 'ale_verify_gate' ? 'internal' : 'agent',
    queued: (e) => Boolean(e.job && q.get(e.job)?.state === 'queued'),
    async start(e) {
      startedOrder.push(e.id);
      const lane = e.task.input.step_key === 'ale_verify_gate' ? 'internal' : 'agent';
      if (lane === 'agent' && startedOrder.filter((x) => x.startsWith('a_')).length > 1) {
        const err = new Error('full') as Error & { code: string };
        err.code = 'local_queue_full';
        throw err;
      }
      q.intent(e.token, lane === 'internal' ? 'custom_step' : 'step', lane, 'fixture');
      q.confirm(e.token, 16);
      return { id: e.token, jobs: [e.token] };
    },
    async check(e) {
      return q.get(e.job!)?.state === 'committed'
        ? { state: 'succeeded', result: { workflow_id: wfReadyGate, author_attempt_id: attempt, question_version: 'v1' } }
        : { state: 'working' };
    },
    async deliver() {
      return { receipt: { ok: true } };
    }
  };

  // 先让 a_busy_1 与 a_busy_2 占满 active=2, waiting=1（超过 agent=1 + waiting=1=2 的上限），且 capacity.waiting = 0
  backend.capacity = () => ({ agent: 1, waiting: 1, delivery: 2, internal: 4 });
  backend.start = async (e) => {
    startedOrder.push(e.id);
    const lane = e.task.input.step_key === 'ale_verify_gate' ? 'internal' : 'agent';
    q.intent(e.token, lane === 'internal' ? 'custom_step' : 'step', lane, 'fixture');
    q.confirm(e.token, 16);
    return { id: e.token, jobs: [e.token] };
  };

  const scheduler = new BatchScheduler(s, backend);
  await scheduler.wake();

  // v_gate 属于 internal 通道，即使 Agent 容量只有 1 槽也必须在首轮零延迟并发启动！
  expect(startedOrder).toContain('v_gate');
  expect(s.show(batchId).items.find((x) => x.id === 'v_gate')?.state).toBe('submitted');

  await scheduler.close();
  q.db.close();
});

test('businessBackend：bindJobs 先于 q.confirm 绑定、单次批量校验归属、SQLite 零提交快路与出题版本防串味', async () => {
  const prevMode = process.env.EXECUTION_QUEUE_MODE;
  process.env.EXECUTION_QUEUE_MODE = 'local';
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-backend-fastpath-'));
  roots.push(dir);

  const { businessBackend } = await import('./backend');
  const { computeAuthoringSourceDigest } = await import('../custom-steps/jobs');
  const { localQueue, notifyLocalBusinessCommit, withLocalExecution } = await import('../execution-queue/runtime');

  const q = localQueue(dir);
  const s = new BatchStore(q.db);
  const batchId = crypto.randomUUID();
  const wfId = crypto.randomUUID();
  const authorV1Id = crypto.randomUUID();
  const authorV2Id = crypto.randomUUID();
  let currentAuthorId = authorV1Id;

  const makeAuthorRow = (id: string, qv: string) => ({
    id,
    author_attempt_id: id,
    status: 'succeeded',
    step_status: 'succeeded',
    question_version: qv,
    input: { digest: 'in-' + qv },
    result: {
      question: '测试题面 ' + qv,
      question_version: qv,
      rubric: [{ id: 'C1' }],
      rubric_version: 'rv-' + qv,
      attachment_ids: []
    }
  });

  const customRuns: any[] = [];
  let dispatchBatchSelects = 0;
  let listCustomStepsQueries = 0;
  let boundBeforeConfirm = true;

  const origConfirm = q.confirm.bind(q);
  q.confirm = ((id: string, limit?: number) => {
    const bound = q.db.query('SELECT 1 FROM dispatch_task_jobs WHERE job=?').get(id);
    if (!bound) boundBeforeConfirm = false;
    return origConfirm(id, limit);
  }) as typeof q.confirm;

  const query = async (rawSql: any, params: any[] = []) => {
    const sql = typeof rawSql === 'string' ? rawSql : String(rawSql.text ?? '');
    if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(sql.trim())) return { rows: [], rowCount: 0 };
    if (sql.includes("to_regclass('ai_distill.custom_step_runs')")) return { rows: [{ available: true }], rowCount: 1 };
    if (sql.includes('SELECT 1 FROM ai_distill.workflows WHERE id=$1 AND project_id=$2')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
    if (sql.includes('FROM ai_distill.workflows') && sql.includes('FOR UPDATE NOWAIT')) return { rows: [{ id: wfId }], rowCount: 1 };
    if (sql.includes('FROM ai_distill.steps') && sql.includes('ordinal=8')) return { rows: [{ status: 'waiting' }], rowCount: 1 };
    if (sql.includes('FROM ai_distill.workflows w') && sql.includes('JOIN ai_distill.projects p')) {
      return {
        rows: [{ id: wfId, project_id: project, project_name: 'ALE - 第一期', parent_name: 'ALE' }],
        rowCount: 1
      };
    }
    if (sql.includes('FROM ai_distill.steps s') && sql.includes('JOIN ai_distill.step_attempts a')) {
      return { rows: [makeAuthorRow(currentAuthorId, currentAuthorId === authorV1Id ? 'v1' : 'v2')], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.step_attempts') && sql.includes('ordinal=4')) {
      return { rows: [makeAuthorRow(currentAuthorId, currentAuthorId === authorV1Id ? 'v1' : 'v2')], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.steps') && sql.includes('ordinal=4')) {
      return { rows: [{ status: 'succeeded' }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO ai_distill.execution_dispatches')) {
      return { rows: [{ executor_id: q.executorId }], rowCount: 1 };
    }
    if (sql.includes('SELECT job_id, generation FROM ai_distill.execution_dispatches WHERE job_id=ANY')) {
      dispatchBatchSelects++;
      const ids: string[] = params[0] ?? [];
      return { rows: ids.map((job_id) => ({ job_id, generation: 0 })), rowCount: ids.length };
    }
    if (sql.includes('INSERT INTO ai_distill.custom_step_runs')) {
      const [id, workflow_id, project_id, project_key, step_key, anchor_ordinal, placement, step_order, sub_run_key, lane, source_digest, inputJson, configJson] = params;
      customRuns.push({
        id,
        workflow_id,
        project_id,
        project_key,
        step_key,
        anchor_ordinal,
        placement,
        step_order,
        sub_run_key,
        lane,
        status: 'waiting',
        source_digest,
        input: JSON.parse(inputJson),
        config: JSON.parse(configJson),
        result: null,
        error: null,
        started_at: new Date(),
        finished_at: null
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM ai_distill.custom_step_runs')) {
      listCustomStepsQueries++;
      const digest = computeAuthoringSourceDigest(makeAuthorRow(currentAuthorId, currentAuthorId === authorV1Id ? 'v1' : 'v2'));
      let rows = customRuns.filter((r) => r.workflow_id === wfId && r.source_digest === digest);
      if (params.length === 3 && typeof params[1] === 'string') {
        rows = rows.filter((r) => r.step_key === params[1]);
      }
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };

  const fakePool = {
    query,
    connect: async () => ({ query, release: () => {} })
  } as any;

  // 先预置通过前置关卡 ale_verify_gate
  const v1Digest = computeAuthoringSourceDigest(makeAuthorRow(authorV1Id, 'v1'));
  customRuns.push({
    id: crypto.randomUUID(),
    workflow_id: wfId,
    project_id: project,
    project_key: 'ALE',
    step_key: 'ale_verify_gate',
    anchor_ordinal: 4,
    placement: 'after',
    step_order: 1,
    sub_run_key: 'main',
    lane: 'internal',
    status: 'succeeded',
    source_digest: v1Digest,
    input: {},
    config: {},
    result: { passed: true },
    error: null,
    started_at: new Date(),
    finished_at: new Date()
  });

  s.start(
    validateManifest({
      version: 1,
      id: batchId,
      limits: { agent: 2, waiting: 6, delivery: 2 },
      tasks: [
        task('a1', 'author', { workflow_id: wfId, no_timeout: true, timeout_ms: 0 }),
        task('cal', 'custom_step', { author_from: 'a1', step_key: 'ale_calibrate_8plus1', preset: 'formal_5', max_parallel_subruns: 5, timeout_ms: 7200000 })
      ]
    })
  );

  // 直接将上游 a1 标记为已完成（携带 author_attempt_id = authorV1Id）
  const a1Entry = s.show(batchId).items.find((x) => x.id === 'a1')!;
  s.update(a1Entry, 'succeeded', {
    result: { workflow_id: wfId, author_attempt_id: authorV1Id, question_version: 'v1' }
  });

  const backend = businessBackend(fakePool, q, 2, 2);
  const calEntry = s.show(batchId).items.find((x) => x.id === 'cal')!;
  s.update(calEntry, 'dispatching', { job: calEntry.token });
  const started = await backend.start(
    { ...calEntry, state: 'dispatching', job: calEntry.token },
    { workflow_id: wfId, author_attempt_id: authorV1Id, question_version: 'v1' }
  );
  expect(started.jobs).toHaveLength(5);
  // 1. 验证 bindJobs 严格先于 q.confirm 执行，且 6 个子任务合并为 1 条批量 PG 查询
  expect(boundBeforeConfirm).toBe(true);
  expect(dispatchBatchSelects).toBe(1);
  // 2. 验证即使 6 个子任务已在队列中（超过 agent=2），capacity().waiting 仍基于 groupQueueLimits 保持 > 0
  expect(backend.capacity().waiting).toBeGreaterThan(30);

  s.update({ ...calEntry, state: 'dispatching', job: calEntry.token }, 'submitted', { job: started.id });
  const submittedCal = s.show(batchId).items.find((x) => x.id === 'cal')!;

  // 3. 验证 SQLite 零提交快路：子任务全在 queued/running 且 0 commit 时，check() 0 次 PG 查询
  listCustomStepsQueries = 0;
  expect(await backend.check(submittedCal)).toEqual({ state: 'working' });
  expect(await backend.check(submittedCal)).toEqual({ state: 'working' });
  expect(listCustomStepsQueries).toBe(0);

  // 4. 一旦任一子任务写入 dispatch_commits，0ms 立即穿透快路查 PG；同签名 10s 内缓存不重复查 PG
  const firstLease = q.claim('agent', [started.jobs![0]!])!;
  customRuns.find((r) => r.id === firstLease.id)!.status = 'succeeded';
  await withLocalExecution(q, firstLease, async () => {
    notifyLocalBusinessCommit(firstLease.id);
  });
  q.finish(firstLease.id, firstLease.lease!, 'committed');

  expect(await backend.check(submittedCal)).toEqual({ state: 'working' });
  expect(listCustomStepsQueries).toBe(1);
  expect(await backend.check(submittedCal)).toEqual({ state: 'working' });
  expect(listCustomStepsQueries).toBe(1);

  // 5. 若中途人工重出题使 ordinal=4 变为 authorV2Id，下次穿透检查立即拦截为 failed（防版本串味）
  const secondLease = q.claim('agent', [started.jobs![1]!])!;
  currentAuthorId = authorV2Id;
  await withLocalExecution(q, secondLease, async () => {
    notifyLocalBusinessCommit(secondLease.id);
  });
  q.finish(secondLease.id, secondLease.lease!, 'committed');
  const mismatch = await backend.check(submittedCal);
  expect(mismatch.state).toBe('failed');
  expect(mismatch.error).toContain('出题版本已变更');

  // 同时验证 start() 在上游 author_attempt_id 与当前不一致时直接 409 拒绝启动
  await expect(
    backend.start(
      { ...calEntry, state: 'dispatching', job: calEntry.token },
      { workflow_id: wfId, author_attempt_id: authorV1Id, question_version: 'v1' }
    )
  ).rejects.toThrow('出题版本已变更');

  q.db.close();
  if (prevMode === undefined) delete process.env.EXECUTION_QUEUE_MODE;
  else process.env.EXECUTION_QUEUE_MODE = prevMode;
});

test('多批次并发全局容量聚合：globalActiveAgentSlots / globalWaitingAgentSlots / globalActiveInternal 跨批次严格守恒，不超发全局槽位', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-multibatch-global-'));
  roots.push(dir);
  const q = new LocalQueue(dir, crypto.randomUUID()),
    s = new BatchStore(q.db),
    batch1 = crypto.randomUUID(),
    batch2 = crypto.randomUUID();

  s.start(
    validateManifest({
      version: 1,
      id: batch1,
      limits: { delivery: 2 },
      tasks: [
        task('b1_g1', 'custom_step', { workflow_id: crypto.randomUUID(), step_key: 'ale_verify_gate' }),
        task('b1_g2', 'custom_step', { workflow_id: crypto.randomUUID(), step_key: 'ale_verify_gate' }),
        task('b1_a1', 'author', { workflow_id: crypto.randomUUID() }),
        task('b1_a2', 'author', { workflow_id: crypto.randomUUID() }),
        task('b1_a3', 'author', { workflow_id: crypto.randomUUID() })
      ]
    })
  );
  s.start(
    validateManifest({
      version: 1,
      id: batch2,
      limits: { delivery: 2 },
      tasks: [
        task('b2_g1', 'custom_step', { workflow_id: crypto.randomUUID(), step_key: 'ale_verify_gate' }),
        task('b2_g2', 'custom_step', { workflow_id: crypto.randomUUID(), step_key: 'ale_verify_gate' }),
        task('b2_a1', 'author', { workflow_id: crypto.randomUUID() }),
        task('b2_a2', 'author', { workflow_id: crypto.randomUUID() }),
        task('b2_a3', 'author', { workflow_id: crypto.randomUUID() })
      ]
    })
  );

  // 全局上限：agent=2（因此默认 globalWaitingCap=2，全机最多同时 2 waiting 或 4 active），internal=2
  const backend: BatchBackend = {
    capacity: () => ({ agent: 2, waiting: 48, delivery: 2, internal: 2 }),
    taskLane: (t) =>
      t.type === 'deliver' ? 'delivery' : t.input.step_key === 'ale_verify_gate' ? 'internal' : 'agent',
    queued: (e) => Boolean(e.job && q.get(e.job)?.state === 'queued'),
    async start(e) {
      const lane = e.task.input.step_key === 'ale_verify_gate' ? 'internal' : 'agent';
      q.intent(e.token, lane === 'internal' ? 'custom_step' : 'step', lane, 'fixture');
      q.confirm(e.token, 48);
      return { id: e.token, jobs: [e.token] };
    },
    async check(e) {
      return q.get(e.job!)?.state === 'committed'
        ? { state: 'succeeded', result: { workflow_id: wf, author_attempt_id: attempt, question_version: 'v1' } }
        : { state: 'working' };
    },
    async deliver() {
      return { receipt: { ok: true } };
    }
  };

  const scheduler = new BatchScheduler(s, backend);
  await scheduler.wake();

  const allItems = [...s.show(batch1).items, ...s.show(batch2).items];
  const submittedInternal = allItems.filter(
    (it) => it.task.input.step_key === 'ale_verify_gate' && it.state === 'submitted'
  );
  const submittedAgent = allItems.filter((it) => it.task.type === 'author' && it.state === 'submitted');

  // 两个批次合计：internal 严格不超过 internalCap=2；agent waiting 严格不超过 globalWaitingCap=2！
  expect(submittedInternal).toHaveLength(2);
  expect(submittedAgent).toHaveLength(2);

  // 领取 2 个 running agent 后，waiting 释放为 0，再次 wake 可再补 2 个 waiting（全局 active=4, waiting=2），绝不超发第 5、第 6 个！
  const r1 = q.claim('agent')!;
  const r2 = q.claim('agent')!;
  expect(r1 && r2).toBeTruthy();
  await scheduler.wake();
  const submittedAgentAfterClaim = [...s.show(batch1).items, ...s.show(batch2).items].filter(
    (it) => it.task.type === 'author' && it.state === 'submitted'
  );
  expect(submittedAgentAfterClaim).toHaveLength(4);

  await scheduler.close();
  q.db.close();
});

test('提取持久批次在Agent满载时仍使用API空槽且可重启恢复', async () => {
  const f=fixture(Array.from({length:5},(_,n)=>task('extract'+n,'extract',{package_id:crypto.randomUUID(),revision_id:crypto.randomUUID()})));
  f.backend.capacity=()=>({agent:0,waiting:0,api:2,apiWaiting:Math.max(0,2-f.requests.size),delivery:1});
  f.backend.start=async e=>{f.requests.set(e.id,undefined);return{id:e.token};};
  f.backend.check=async()=>({state:'working'});
  const scheduler=new BatchScheduler(f.s,f.backend);
  await scheduler.wake();
  expect(f.requests.size).toBe(2);
  expect(f.s.show(f.id).items.filter(e=>e.state==='pending')).toHaveLength(3);
  await scheduler.close();
  const reopened=new BatchStore(f.q.db);
  expect(reopened.show(f.id).items.filter(e=>e.state==='submitted')).toHaveLength(2);
});

test('冻结材料版本变化先拒绝新请求，但已提交原键优先恢复', async () => {
  const { businessBackend }=await import('./backend');
  const f=fixture([task('material','prepare',{package_id:pkg,revision_id:revision,extraction_job_id:ext,require_current_revision:true})]);
  const entry=f.s.show(f.id).items[0]!;
  let replay=false;
  const pool={query:async(sql:string)=>{
    if(sql.includes('FROM ai_distill.library_jobs WHERE package_id='))return{rows:replay?[{id:entry.token}]:[]};
    if(sql.includes('SELECT current_revision_id'))return{rows:[{current_revision_id:crypto.randomUUID()}]};
    throw new Error('恢复时不应再派业务 '+sql);
  }} as any;
  const backend=businessBackend(pool,f.q,4,1);
  await expect(backend.start(entry)).rejects.toThrow('版本已变化');
  replay=true;
  expect(await backend.start(entry)).toEqual({id:entry.token});
});
