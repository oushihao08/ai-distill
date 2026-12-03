// Worker 内的批次调度循环。持久状态决定后继，通知仅用于缩短等待。
import { HTTPException } from 'hono/http-exception';
import { isTransientCommitFailure } from '../execution-queue/runtime';
import { channel, dependency, type Task, type TaskLane } from './manifest';
import { BatchStore, type Entry, type Result } from './store';
export class DeliveryReceiptError extends Error {
  constructor(
    message: string,
    readonly state: 'failed' | 'unknown',
    readonly result: Result
  ) {
    super(message);
  }
}
export interface BatchBackend {
  capacity(): { agent: number; waiting: number; delivery: number; internal?: number; api?: number; apiWaiting?: number };
  start(e: Entry, parent?: Result): Promise<{ id: string; jobs?: string[] }>;
  check(
    e: Entry
  ): Promise<{ state: 'working' | 'succeeded' | 'failed' | 'unknown'; result?: Result; error?: string }>;
  deliver(e: Entry, parent?: Result): Promise<Result>;
  queued(e: Entry): boolean;
  taskLane?(t: Task): TaskLane;
  activeUnits?(e: Entry): number;
  waitingUnits?(e: Entry): number;
}
type Batch = ReturnType<BatchStore['show']>;
function expectedTaskUnits(t: Task): number {
  return t.type === 'custom_step' ? Math.max(1, t.input.max_parallel_subruns ?? 1) : 1;
}
function score(
  e: Entry,
  b: Batch,
  byId: ReadonlyMap<string, Entry>,
  now: number,
  slots: number,
  resolveLane: (t: Task) => TaskLane,
  unitOf: (r: Entry) => number
) {
  const targetLane = resolveLane(e.task);
  const loads = new Map<string, number>();
  let total = 0,
    occupied = 0;
  for (const r of b.items) {
    if (
      resolveLane(r.task) !== targetLane ||
      !['pending', 'dispatching', 'submitted', 'delivering'].includes(r.state)
    )
      continue;
    if (r.state === 'pending') {
      const dep = dependency(r.task);
      if (dep && byId.get(dep)?.state !== 'succeeded') continue;
    }
    const runStart = r.task.type === 'deliver' ? r.started : r.running_at;
    const elapsed = runStart ? Math.max(0, now - runStart) / 60000 : 0;
    const units =
      r.task.type === 'custom_step'
        ? Math.max(expectedTaskUnits(r.task), r.state === 'pending' ? 1 : unitOf(r))
        : 1;
    const work = r.task.weight * units * Math.max(r.task.expected_minutes * 0.05, r.task.expected_minutes - elapsed);
    total += work;
    loads.set(r.task.type, (loads.get(r.task.type) ?? 0) + work);
    if (r.task.type === e.task.type && r.state !== 'pending') occupied += unitOf(r);
  }
  return (slots * (loads.get(e.task.type) ?? 0)) / (total || 1) - occupied;
}
const failed = new Set(['blocked', 'failed', 'unknown', 'stopped']);
export class BatchScheduler {
  private deliveries = new Map<string, Promise<void>>();
  private retryAfter = new Map<string, number>();
  private owner = crypto.randomUUID();
  private busy?: Promise<void>;
  private dirty = false;
  constructor(
    readonly store: BatchStore,
    readonly backend: BatchBackend,
    readonly wakeWorkers: () => void = () => {},
    readonly signal?: AbortSignal
  ) {}
  wake() {
    this.dirty = true;
    if (!this.busy)
      this.busy = Promise.resolve()
        .then(async () => {
          while (this.dirty) {
            this.dirty = false;
            await this.tick();
          }
        })
        .finally(() => {
          this.busy = undefined;
        });
    return this.busy;
  }
  async close() {
    await this.busy;
    await Promise.allSettled(this.deliveries.values());
    await this.busy;
    this.store.db.query('DELETE FROM dispatch_leader WHERE token=?').run(this.owner);
  }
  private async tick() {
    if (this.signal?.aborted) return;
    const batches = this.store.list(true);
    if (!batches.length || !this.store.elect(this.owner)) return;
    // 一次循环只核实本机尚待确认的业务回执；运行中的执行不搬运结果。
    for (const b of batches) {
      for (const e of this.store.show(b.id).items) {
        if (e.state === 'delivering' && !this.deliveries.has(e.token)) {
          this.store.update(e, 'unknown', { error: '交付进程已中断，须按原目标回读核对' });
          continue;
        }
        if (e.state === 'dispatching') {
          if (!this.signal?.aborted && (this.retryAfter.get(e.token) ?? 0) <= Date.now())
            await this.submit(e, this.parent(e));
          continue;
        }
        if (e.state !== 'submitted') continue;
        const s = await this.backend.check(e);
        if (s.state !== 'working') this.store.update(e, s.state, { result: s.result, error: s.error });
      }
    }
    const fullLanes = new Set<TaskLane>();
    while (!this.signal?.aborted) {
      const capacity = this.backend.capacity(),
        internalCap = capacity.internal ?? 4,
        candidate: { e: Entry; b: Batch; byId: Map<string, Entry>; lane: TaskLane; deficit: number; parent?: Result }[] = [];
      let changed = false,
        globalActiveAgentSlots = 0,
        globalWaitingAgentSlots = 0,
        globalActiveInternal = 0, globalActiveApi = 0;
      const snapshots = batches.map(({ id }) => {
        const b = this.store.show(id),
          byId = new Map(b.items.map((t) => [t.id, t])),
          occupied = b.items.filter((r) => ['dispatching', 'submitted', 'delivering'].includes(r.state)),
          activeAgent = occupied.filter((r) => this.resolveLane(r.task) === 'agent'),
          activeInternal = occupied.filter((r) => this.resolveLane(r.task) === 'internal'),
          activeDelivery = occupied.filter((r) => this.resolveLane(r.task) === 'delivery'),
          activeAgentSlots = activeAgent.reduce((sum, r) => sum + this.taskUnits(r).active, 0),
          waitingAgentSlots = activeAgent.reduce((sum, r) => sum + this.taskUnits(r).waiting, 0);
        globalActiveAgentSlots += activeAgentSlots;
        globalWaitingAgentSlots += waitingAgentSlots;
        globalActiveInternal += activeInternal.length;
        globalActiveApi += occupied.filter(r => this.resolveLane(r.task) === 'api').length;
        return { b, byId, activeInternal, activeDelivery, activeAgentSlots, waitingAgentSlots };
      });
      const globalWaitingCap = Math.max(
        capacity.agent,
        ...snapshots
          .filter((s) => s.b.state === 'active')
          .map((s) => s.b.limits.waiting ?? Math.min(capacity.agent, s.b.limits.agent ?? capacity.agent))
      );
      for (const { b, byId, activeDelivery, activeAgentSlots, waitingAgentSlots } of snapshots) {
        const newlyReady: Entry[] = [];
        for (const e of b.items) {
          if (e.state !== 'pending') continue;
          const dep = dependency(e.task),
            parent = dep ? byId.get(dep) : undefined;
          if (parent && failed.has(parent.state)) {
            changed = this.store.update(e, 'blocked', { error: '上游 ' + dep + ' ' + parent.state }) || changed;
            continue;
          }
          if (parent && parent.state !== 'succeeded') continue;
          if (e.ready === null) {
            e.ready = Date.now();
            newlyReady.push(e);
          }
          if (b.state !== 'active') continue;
          const lane = this.resolveLane(e.task);
          if (fullLanes.has(lane)) continue;
          const customGroup = e.task.type === 'custom_step',
            slots =
              lane === 'delivery'
                ? Math.min(capacity.delivery, b.limits.delivery)
                : lane === 'api'
                  ? capacity.api ?? 0
                : lane === 'internal'
                  ? internalCap
                  : Math.min(capacity.agent, b.limits.agent ?? capacity.agent);
          const waiting = b.limits.waiting ?? slots;
          const globalAgentFull = customGroup
            ? globalActiveAgentSlots >= capacity.agent + globalWaitingCap ||
              globalWaitingAgentSlots >= Math.max(globalWaitingCap, 1)
            : capacity.waiting <= 0 ||
              globalActiveAgentSlots >= capacity.agent + globalWaitingCap ||
              globalWaitingAgentSlots >= globalWaitingCap;
          if (
            lane === 'delivery'
              ? this.deliveries.size >= capacity.delivery || activeDelivery.length >= slots
              : lane === 'api'
                ? globalActiveApi >= (capacity.api ?? 0) * 2 || (capacity.apiWaiting ?? 0) <= 0
              : lane === 'internal'
                ? globalActiveInternal >= internalCap
                : customGroup
                  ? globalAgentFull || activeAgentSlots >= slots + waiting || waitingAgentSlots >= Math.max(waiting, 1)
                  : globalAgentFull || activeAgentSlots >= slots + waiting || waitingAgentSlots >= waiting
          )
            continue;
          candidate.push({ e, b, byId, lane, deficit: 0, parent: parent?.result ?? undefined });
        }
        if (newlyReady.length) {
          this.store.db
            .transaction(() => {
              const mark = this.store.db.query(
                "UPDATE dispatch_tasks SET ready=? WHERE token=? AND ready IS NULL AND state='pending'"
              );
              for (const e of newlyReady) mark.run(e.ready, e.token);
            })
            .immediate();
        }
      }
      // 同一通道与阶段的缺口只计算一次；0 槽 internal 硬筛优先于 Agent，阶段内先取权重高与先就绪项。
      const scores = new Map<string, number>();
      for (const c of candidate) {
        const key = c.b.id + ':' + c.lane + ':' + c.e.task.type;
        if (!scores.has(key))
          scores.set(
            key,
            score(
              c.e,
              c.b,
              c.byId,
              Date.now(),
              c.lane === 'agent'
                ? Math.min(capacity.agent, c.b.limits.agent ?? capacity.agent)
                : c.lane === 'api'
                  ? capacity.api ?? 0
                : c.lane === 'internal'
                  ? internalCap
                  : Math.min(capacity.delivery, c.b.limits.delivery),
              (t) => this.resolveLane(t),
              (r) => this.taskUnits(r).active
            )
          );
        c.deficit = scores.get(key)!;
      }
      candidate.sort(
        (a, b) =>
          (b.lane === 'internal' ? 1 : 0) - (a.lane === 'internal' ? 1 : 0) ||
          b.deficit - a.deficit ||
          b.e.task.weight - a.e.task.weight ||
          a.e.ready! - b.e.ready!
      );
      const next = candidate[0];
      if (!next) {
        if (changed) continue;
        break;
      }
      const { e, lane, parent } = next;
      if (e.task.type === 'deliver') {
        if (!this.store.update(e, 'delivering')) continue;
        const row = { ...e, state: 'delivering' as const };
        const work = Promise.resolve()
          .then(() => this.backend.deliver(row, parent))
          .then(
            (result) => {
              this.store.update(row, 'succeeded', { result });
            },
            (err) => {
              this.store.update(
                row,
                err instanceof DeliveryReceiptError
                  ? err.state
                  : err instanceof HTTPException && err.status < 500
                    ? 'failed'
                    : 'unknown',
                {
                  error:
                    err instanceof HTTPException || err instanceof DeliveryReceiptError
                      ? err.message
                      : '交付未取得可核对成功回执，须核对原目标',
                  result: err instanceof DeliveryReceiptError ? err.result : undefined
                }
              );
            }
          )
          .finally(() => {
            this.deliveries.delete(e.token);
            this.wakeWorkers();
          });
        this.deliveries.set(e.token, work);
      } else {
        if (!this.store.update(e, 'dispatching', { job: e.token })) continue;
        if (!(await this.submit({ ...e, state: 'dispatching', job: e.token }, parent))) {
          fullLanes.add(lane);
          continue;
        }
      }
    }
    for (const b of batches) this.store.settle(b.id);
  }
  private resolveLane(t: Task): TaskLane {
    return this.backend.taskLane ? this.backend.taskLane(t) : channel(t);
  }
  private taskUnits(e: Entry): { active: number; waiting: number } {
    if (this.backend.activeUnits || this.backend.waitingUnits) {
      return {
        active: this.backend.activeUnits ? this.backend.activeUnits(e) : 1,
        waiting: this.backend.waitingUnits ? this.backend.waitingUnits(e) : this.backend.queued(e) ? 1 : 0
      };
    }
    const rows = this.store.db
      .query(
        'SELECT j.state, j.cancel_requested FROM dispatch_task_jobs dtj JOIN jobs j ON j.id=dtj.job WHERE dtj.batch=? AND dtj.task=?'
      )
      .all(e.batch, e.id) as { state: string; cancel_requested: number }[];
    if (!rows.length) return { active: 1, waiting: this.backend.queued(e) ? 1 : 0 };
    const active = rows.filter(
      (r) =>
        r.state === 'running' ||
        (!r.cancel_requested && ['queued', 'pending_registration', 'result_pending_commit'].includes(r.state))
    ).length;
    const waiting = rows.filter(
      (r) => !r.cancel_requested && ['queued', 'pending_registration'].includes(r.state)
    ).length;
    return { active: Math.max(1, active), waiting };
  }
  private parent(e: Entry) {
    const id = dependency(e.task);
    return id ? (this.store.show(e.batch).items.find((x) => x.id === id)?.result ?? undefined) : undefined;
  }
  private async submit(e: Entry, parent?: Result) {
    try {
      const job = await this.backend.start(e, parent);
      this.retryAfter.delete(e.token);
      if (job.jobs?.length) this.store.bindJobs(e.batch, e.id, job.jobs);
      this.store.update(e, 'submitted', { job: job.id });
      this.wakeWorkers();
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === 'local_queue_full') {
        const stopped = this.store.db
          .query("SELECT 1 FROM dispatch_batches WHERE id=? AND state='stopping'")
          .get(e.batch);
        this.store.update(e, stopped ? 'stopped' : 'pending');
        return false;
      }
      if (error instanceof HTTPException && error.status < 500)
        this.store.update(e, 'failed', { error: error.message });
      else if (isTransientCommitFailure(error)) {
        // 原幂等键恢复，不让单项的数据库断连阻塞其他分支。
        this.retryAfter.set(e.token, Date.now() + 5000);
      } else this.store.update(e, 'unknown', { error: '业务派发回执待核实，请按本项请求 ID 核对' });

      return true;
    }
  }
}
