/**
 * 职责：批次清单（Manifest v1）契约校验器，支持 `redact`、`prepare`、`author`（数据库包或 `source_dir` 本地路径 + `skill_path` 多垂类）、`custom_step`（单槽子任务事务组）与 `deliver`（本机 `archive` 归档或飞书 `draft`/`archived` 同步）。
 * 主要公开入口：`validateManifest()`、`validateLimits()`、`dependency()`、`channel()`；供 CLI 与工作台批次接口启动前检查任务身份、无环依赖与来源归属。
 */
import { HTTPException } from 'hono/http-exception';
import { validateFeishuTarget } from '../publishing/feishu-targets';
export const stages = ['intake', 'extract', 'redact', 'prepare', 'author', 'custom_step', 'deliver'] as const;
export type Stage = (typeof stages)[number];
export type Channel = 'agent' | 'api' | 'internal' | 'delivery';
export type TaskLane = Channel;
export type Task = {
  id: string;
  type: Stage;
  weight: number;
  expected_minutes: number;
  owner?: string;
  input: {
    project_id?: string;
    package_id?: string;
    revision_id?: string;
    extraction_job_id?: string;
    redaction_id?: string;
    redaction_from?: string;
    material_from?: string;
    author_from?: string;
    step_from?: string;
    workflow_id?: string;
    author_attempt_id?: string;
    load_package_id?: string;
    load_bundle_id?: string;
    bundle_link_id?: string;
    source_dir?: string;
    skill_path?: string;
    select_source?: boolean;
    target_level?: string;
    link_id?: string;
    link_version?: number;
    title?: string;
    direction?: string;
    original_workflow_id?: string;
    previous_job_id?: string;
    force?: boolean;
    provider?: string;
    model?: string;
    reasoning_effort?: string;
    timeout_ms?: number | null;
    no_timeout?: boolean;
    skip_repair_evaluation?: boolean;
    skip_existing_success?: boolean;
    require_current_revision?: boolean;
    extraction_lane?: 'api' | 'internal';
    expected_material_mode?: 'original' | 'aliases';
    step_key?: string;
    preset?: string;
    max_parallel_subruns?: number;
    options?: Record<string, unknown>;
    mode?: 'draft' | 'archived' | 'archive';
    pilot_skip_optional?: boolean;
    base_token?: string;
    table_id?: string;
    record_id?: string;
    attachment_format?: 'docx' | 'pdf';
  };
};
export type Manifest = {
  version: 1;
  id: string;
  limits: { agent?: number; waiting?: number; delivery: number };
  tasks: Task[];
};
export function invalid(message: string): never {
  throw new HTTPException(400, { message });
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function object(v: unknown, keys: string[], label: string): Record<string, any> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) invalid(label + ' 应为对象');
  for (const k of Object.keys(v)) if (!keys.includes(k)) invalid(label + ' 包含未知字段 ' + k);
  return v as Record<string, any>;
}
function bounded(v: unknown, max: number, label: string, integer = false) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > max || (integer && !Number.isInteger(v)))
    invalid(label + ' 数值无效');
  return v;
}
const fields: Record<Stage, string[]> = {
  intake: ['package_id', 'revision_id', 'require_current_revision'],
  extract: ['extraction_lane', 'package_id', 'revision_id', 'require_current_revision', 'timeout_ms', 'no_timeout'],
  redact: [
    'require_current_revision', 'expected_material_mode',
    'package_id',
    'revision_id',
    'extraction_job_id',
    'previous_job_id',
    'model',
    'reasoning_effort',
    'timeout_ms',
    'no_timeout'
  ],
  prepare: [
    'require_current_revision', 'expected_material_mode',
    'package_id',
    'revision_id',
    'extraction_job_id',
    'redaction_id',
    'redaction_from',
    'force',
    'model',
    'reasoning_effort',
    'timeout_ms',
    'no_timeout'
  ],
  author: [
    'load_package_id',
    'load_bundle_id',
    'bundle_link_id',
    'source_dir',
    'skill_path',
    'select_source',
    'target_level',
    'workflow_id',
    'material_from',
    'link_id',
    'link_version',
    'title',
    'direction',
    'original_workflow_id',
    'redaction_id',
    'revision_id',
    'provider',
    'model',
    'reasoning_effort',
    'timeout_ms',
    'no_timeout',
    'skip_repair_evaluation',
    'skip_existing_success'
  ],
  custom_step: [
    'workflow_id',
    'author_from',
    'step_from',
    'step_key',
    'preset',
    'max_parallel_subruns',
    'timeout_ms',
    'no_timeout',
    'options'
  ],
  deliver: [
    'author_from',
    'step_from',
    'workflow_id',
    'author_attempt_id',
    'mode',
    'pilot_skip_optional',
    'base_token',
    'table_id',
    'record_id',
    'attachment_format'
  ]
};
export function dependency(t: Task) {
  return t.input.redaction_from ?? t.input.material_from ?? t.input.step_from ?? t.input.author_from;
}
export function channel(t: Task): Channel {
  return t.type === 'deliver' ? 'delivery' : t.type === 'intake' ? 'internal' : t.type === 'extract' ? t.input.extraction_lane ?? 'api' : 'agent';
}
export function validateLimits(raw: unknown): Manifest['limits'] {
  const limits = object(raw, ['agent', 'waiting', 'delivery'], 'limits');
  for (const [k, v] of Object.entries(limits)) bounded(v, 32, 'limits.' + k, true);
  return { ...limits, delivery: limits.delivery ?? 4 };
}
export function validateManifest(raw: unknown): Manifest {
  const m = object(raw, ['version', 'id', 'limits', 'tasks'], '批次');
  if (m.version !== 1 || typeof m.id !== 'string' || !uuid.test(m.id)) invalid('需要 version=1 和批次 UUID');
  const limits = validateLimits(m.limits ?? {});
  if (!Array.isArray(m.tasks) || !m.tasks.length || m.tasks.length > 10000) invalid('清单应含 1 至 10000 项');
  const ids = new Map<string, Task>(),
    targets = new Set<string>();
  for (const item of m.tasks) {
    const t = object(item, ['id', 'type', 'owner', 'input', 'weight', 'expected_minutes'], '任务');
    if (typeof t.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(t.id) || ids.has(t.id))
      invalid('任务 ID 无效或重复');
    if (!stages.includes(t.type)) invalid(t.id + ' 不支持此步骤');
    if (t.owner !== undefined && (typeof t.owner !== 'string' || !t.owner.trim() || t.owner.length > 200))
      invalid('owner 无效');
    const type = t.type as Stage,
      i = object(t.input, ['project_id', ...fields[type]], t.id);
    const need = (keys: string[]) => {
      for (const k of keys) if (i[k] === undefined) invalid(t.id + ' 缺少 ' + k);
    };
    if (['author', 'custom_step', 'deliver'].includes(type)) need(['project_id']);
    for (const [k, v] of Object.entries(i)) {
      if (k.endsWith('_id') && k !== 'table_id' && k !== 'record_id') {
        if (typeof v !== 'string' || !uuid.test(v)) invalid(t.id + ' ' + k + ' 应为 UUID');
        i[k] = v.toLowerCase();
      } else if (
        k === 'force' ||
        k === 'select_source' ||
        k === 'pilot_skip_optional' ||
        k === 'no_timeout' ||
        k === 'skip_repair_evaluation' || k === 'skip_existing_success' || k === 'require_current_revision'
      ) {
        if (typeof v !== 'boolean') invalid(k + ' 应为布尔值');
      } else if (k === 'timeout_ms') {
        if (v !== null && v !== 0 && (!Number.isSafeInteger(v) || v < 1000 || v > 2147483647))
          invalid(t.id + ' timeout_ms 应为 0/null（不超时）或 1000 至 2147483647 毫秒');
      } else if (k === 'link_version') bounded(v, Number.MAX_SAFE_INTEGER, k, true);
      else if (k === 'max_parallel_subruns') bounded(v, 12, k, true);
      else if (k === 'options') {
        if (!v || typeof v !== 'object' || Array.isArray(v) || JSON.stringify(v).length > 20000)
          invalid(t.id + ' options 应为合法配置对象');
      } else if (typeof v !== 'string' || !v.trim() || v.length > 10000) invalid(t.id + ' ' + k + ' 文本无效');
    }
    if ((i.model === undefined) !== (i.reasoning_effort === undefined))
      invalid(t.id + ' 模型与推理强度须成对指定');
    if (i.target_level && !['L2', 'L3', 'L4', 'L5'].includes(i.target_level)) invalid('target_level 无效');
    if (i.extraction_lane && !['api', 'internal'].includes(i.extraction_lane)) invalid('提取通道无效');
    if (i.expected_material_mode && !['original', 'aliases'].includes(i.expected_material_mode)) invalid('材料模式无效');
    if (type === 'intake' || type === 'extract') need(['package_id', 'revision_id']);
    if (type === 'redact') need(['package_id', 'revision_id', 'extraction_job_id']);
    if (type === 'prepare') {
      need(['package_id', 'revision_id']);
      if ([i.redaction_from, i.redaction_id, i.extraction_job_id].filter(Boolean).length !== 1)
        invalid(t.id + ' 必须指定唯一整理来源');
    }
    if (type === 'author') {
      if ([i.workflow_id, i.link_id, i.load_package_id, i.load_bundle_id, i.bundle_link_id, i.source_dir].filter(Boolean).length !== 1)
        invalid(t.id + ' 选择现有题、加载关系、显式加载包、材料包组合或本地目录建题');
      if (i.link_id) need(['link_version', 'title']);
      else if (i.bundle_link_id) {
        need(['link_version', 'title']);
        if (i.select_source || i.original_workflow_id || i.material_from || i.redaction_id || i.revision_id)
          invalid(t.id + ' 已加载组合包建题不能混用单包版本或选源参数');
      } else if (i.load_bundle_id) {
        need(['title']);
        if (i.link_version || i.select_source || i.original_workflow_id || i.material_from || i.redaction_id || i.revision_id)
          invalid(t.id + ' 加载组合包建题不能指定加载关系版本或单包参数');
      } else if (i.load_package_id) {
        need(['title']);
        if (i.link_version || i.select_source) invalid('加载新包不能指定加载关系版本');
        if (i.original_workflow_id && !i.direction) invalid('跨期加载须指定新方向');
      } else if (i.source_dir) {
        need(['title']);
        if (
          i.link_version ||
          i.select_source ||
          i.original_workflow_id ||
          i.material_from ||
          i.redaction_id ||
          i.revision_id
        )
          invalid(t.id + ' 本地目录建题不能混用材料库版本或加载参数');
      } else if (i.link_version || i.title || i.direction || i.select_source || i.target_level)
        invalid(t.id + ' 新建题参数不能用于现有题');
      if (
        [i.material_from, i.redaction_id, i.revision_id].filter(Boolean).length > 1 ||
        ((i.link_id || i.load_package_id) && !i.material_from && !i.redaction_id && !i.revision_id)
      )
        invalid(t.id + ' 出题材料来源冲突或缺失');
      if (i.provider && !['codex', 'agy'].includes(i.provider)) invalid(t.id + ' 仅支持本机 Agent');
    }
    if (type === 'custom_step') {
      need(['step_key']);
      if ([i.workflow_id, i.author_from, i.step_from].filter(Boolean).length !== 1)
        invalid(t.id + ' 定制步骤须指定唯一题目或上游来源');
    }
    if (type === 'deliver') {
      need(['mode']);
      if (i.mode === 'archive') {
        if (i.base_token || i.table_id || i.record_id || i.attachment_format)
          invalid(t.id + ' 本地归档交付不能携带飞书参数');
        if ([i.author_from, i.step_from, i.workflow_id].filter(Boolean).length !== 1)
          invalid(t.id + ' 本地归档须指定唯一题目或上游来源');
        if ((i.author_from || i.step_from) && i.author_attempt_id)
          invalid(t.id + ' 重复指定交付来源');
      } else {
        need(['base_token', 'table_id']);
        validateFeishuTarget({ base_token: i.base_token, table_id: i.table_id });
        if (i.pilot_skip_optional !== undefined)
          invalid(t.id + ' pilot_skip_optional 仅用于 mode=archive 本地归档');
        if (
          !['draft', 'archived'].includes(i.mode) ||
          (i.record_id && (i.mode !== 'draft' || !/^rec[a-zA-Z0-9]+$/.test(i.record_id)))
        )
          invalid(t.id + ' 交付模式或目标行无效');
        if (i.attachment_format && !['docx', 'pdf'].includes(i.attachment_format)) invalid(t.id + ' 附件格式无效');
        if (i.author_from && i.step_from) invalid(t.id + ' 重复指定交付来源');
        if (i.author_from || i.step_from) {
          if (i.mode === 'archived') invalid(t.id + ' 归档交付须指定已归档题的出题尝试');
          if (i.workflow_id || i.author_attempt_id) invalid(t.id + ' 重复指定交付来源');
        } else need(['workflow_id', 'author_attempt_id']);
      }
    }
    const unique =
      ['intake', 'extract', 'redact'].includes(type)
        ? i.revision_id
        : type === 'prepare'
          ? [i.project_id, i.revision_id, i.redaction_from ?? i.redaction_id ?? i.extraction_job_id]
          : type === 'author'
            ? (i.workflow_id ?? (i.source_dir ? [i.project_id, i.source_dir, i.title] : undefined))
            : type === 'custom_step'
              ? [i.workflow_id ?? i.step_from ?? i.author_from, i.step_key]
              : i.mode === 'archive'
                ? ['archive', i.workflow_id ?? i.step_from ?? i.author_from]
                : [i.base_token, i.table_id, i.record_id ?? i.workflow_id ?? i.step_from ?? i.author_from];
    if (unique) {
      const key = JSON.stringify([type, unique]);
      if (targets.has(key)) invalid(t.id + ' 重复业务目标');
      targets.add(key);
    }
    ids.set(t.id, {
      ...t,
      type,
      input: { ...i },
      weight: bounded(t.weight ?? 1, 1000, 'weight'),
      expected_minutes: bounded(
        t.expected_minutes ?? { intake: 1, extract: 10, redact: 16, prepare: 6, author: 17, custom_step: 25, deliver: 1 }[type],
        1440,
        'expected_minutes'
      )
    } as Task);
  }
  for (const t of ids.values()) {
    const dep = dependency(t);
    if (!dep) continue;
    const upstream = ids.get(dep);
    if (!upstream || upstream.input.project_id !== t.input.project_id) invalid(t.id + ' 上游不存在或期次不同');
    const seen = new Set<string>([t.id]);
    let walk: Task | undefined = upstream;
    while (walk) {
      if (seen.has(walk.id)) invalid(t.id + ' 依赖关系存在环');
      seen.add(walk.id);
      const nextDep = dependency(walk);
      walk = nextDep ? ids.get(nextDep) : undefined;
    }
    const allowed: Stage[] =
      t.type === 'prepare'
        ? ['redact']
        : t.type === 'author'
          ? ['redact', 'prepare']
          : t.input.step_from
            ? ['custom_step']
            : ['author'];
    if (!allowed.includes(upstream.type)) invalid(t.id + ' 上游类型无效');
    if (t.type === 'deliver' && t.input.record_id) {
      let cursor: Task | undefined = upstream;
      while (cursor && !cursor.input.workflow_id && dependency(cursor)) {
        cursor = ids.get(dependency(cursor)!);
      }
      if (!cursor?.input.workflow_id) invalid(t.id + ' 新建题无法替换另一题的飞书记录');
    }
    if (t.type === 'author' && t.input.load_package_id && upstream.input.package_id !== t.input.load_package_id)
      invalid(t.id + ' 加载包与上游包不同');
    if (
      t.type === 'prepare' &&
      (t.input.package_id !== upstream.input.package_id || t.input.revision_id !== upstream.input.revision_id)
    )
      invalid(t.id + ' 整理与脱敏包版本不一致');
  }
  return { version: 1, id: m.id.toLowerCase(), limits, tasks: [...ids.values()] };
}
