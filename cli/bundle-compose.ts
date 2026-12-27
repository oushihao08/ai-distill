/**
 * 职责：将 Agent 审阅过的组合方案落为私有清单及本地材料副本或库内创建请求。
 * 入口：library bundle inspect / compose / create。只读检视原文，生成候选或校验创建请求，不派模型。
 */
import {randomUUID} from 'node:crypto';
import {mkdir, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {validateMaterialBundleBlueprint} from '../shared/material-bundle';
import {copyBundleFiles} from './bundle-local';
import {type ApiClient, CliError} from './client';
import {assertUuid, mapWithConcurrency, readJsonObjectFile, writeExclusiveJson} from './shared';

interface ComposeOptions {
  file: string;
  outDir: string;
  sourceDir?: string;
  project?: string;
  sourceMode?: string;
}

type Fields = Record<string, unknown>;

function fields(value: unknown, keys: string[], label: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliError(`${label} 须为对象`);
  }
  if (Object.keys(value).some(key => !keys.includes(key))) {
    throw new CliError(`${label} 含未知字段或混用了本地与库内来源`);
  }
  return value as Fields;
}

function requiredText(value: unknown, field: string, max?: number): string {
  if (typeof value !== 'string' || !value.trim() || (max && value.trim().length > max)) {
    throw new CliError(`${field} 须为非空文本${max ? '，最多 ' + max + ' 字' : ''}`);
  }
  return value.trim();
}

const sourceIds = ['package_id', 'revision_id', 'extraction_job_id'];

function sourceIdentity(item: Fields) {
  return {
    package_id: assertUuid(item.package_id, 'package_id').toLowerCase(),
    revision_id: assertUuid(item.revision_id, 'revision_id').toLowerCase(),
    extraction_job_id: assertUuid(item.extraction_job_id, 'extraction_job_id').toLowerCase(),
  };
}

/** 手写的创建请求与 compose 导出的请求使用同一原文身份约束。 */
export function bundleCreateRequest(payload: Fields) {
  if (payload.material_mode !== undefined && payload.material_mode !== 'original') {
    throw new CliError('组包只接受未脱敏原文');
  }
  if (payload.original_first !== undefined && payload.original_first !== true) throw new CliError('组包必须先冻结原文');
  fields(payload, ['original_first','name','request_key','description','tags','material_mode','template_key','blueprint','members'], '组合创建请求');
  const name = requiredText(payload.name, 'name', 180);
  if (!Array.isArray(payload.members) || payload.members.length < 2 || payload.members.length > 12) {
    throw new CliError('每组须有 2 至 12 个成员');
  }
  const members = payload.members.map(raw => {
    const item = fields(raw, [...sourceIds, 'member_label', 'member_role'], '原文成员');
    return {...item, ...sourceIdentity(item)};
  });
  return {...payload, name, members, original_first: true, material_mode: 'original'};
}

function memberPlan(raw: unknown, local: boolean) {
  const sourceKeys = local ? ['files'] : sourceIds;
  const item = fields(raw, ['member_label','member_role','evidence',...sourceKeys], '成员');
  const common = {
    member_label: requiredText(item.member_label, 'member_label', 200),
    member_role: requiredText(item.member_role, 'member_role', 1000),
    evidence: requiredText(item.evidence, 'evidence'),
  };
  if (local) {
    if (!Array.isArray(item.files) || !item.files.length ||
        item.files.some(file => typeof file !== 'string' || !file.trim())) {
      throw new CliError('本地成员 files 须为非空相对路径列表');
    }
    return {...common, files: item.files as string[]};
  }
  return {...common, ...sourceIdentity(item)};
}

function bundlePlan(raw: unknown, local: boolean) {
  const item = fields(raw, ['name','target_level','level_basis','template_key','blueprint','members'], '组合');
  const target = requiredText(item.target_level, 'target_level').toUpperCase();
  if (!['L3','L4','L4+','L4-C+','L5'].includes(target)) {
    throw new CliError('target_level 须为 L3、L4、L4+、L4-C+ 或 L5');
  }
  if (!Array.isArray(item.members) || item.members.length < 2 || item.members.length > 12) {
    throw new CliError('每组须有 2 至 12 个成员');
  }
  const members = item.members.map(member => memberPlan(member, local));
  const keys = ['unifying_role','business_scenario','shared_constraint','cross_pack_coupling'];
  const blueprint = fields(item.blueprint, keys, 'blueprint');
  for (const key of keys) requiredText(blueprint[key], 'blueprint.' + key);
  const name = requiredText(item.name, 'name', 180);
  const level_basis = requiredText(item.level_basis, 'level_basis');
  const template_key = item.template_key === undefined ? 'custom' : requiredText(item.template_key, 'template_key', 80);
  try {
    return {
      name, target_level: target, level_basis, template_key, members,
      blueprint: validateMaterialBundleBlueprint({...blueprint, target_level: target}),
    };
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : '组合蓝图无效');
  }
}

type Plan = ReturnType<typeof bundlePlan>;

/** 期次的加载策略不改变选材来源。拒绝旧服务按期次返回的化名候选。 */
export async function inspectOriginalBundles(
  api: ApiClient, ids: string[], options: Pick<ComposeOptions, 'project' | 'sourceMode'>, signal?: AbortSignal,
) {
  if (options.sourceMode !== undefined && options.sourceMode !== 'original') {
    throw new CliError('组包只接受未脱敏原文，--source-mode 仅支持 original');
  }
  const result = await api.json('/api/material-library/bundles/inspect-candidates', 'POST', {
    package_ids: ids, material_mode: 'original',
    ...(options.project ? {project_id: options.project} : {}),
  }, signal);
  if (result?.material_mode !== 'original' || !Array.isArray(result.candidates) ||
      result.candidates.length !== ids.length || !Array.isArray(result.cross_package_collisions) ||
      result.candidates.some((row: {resolved_source?: Fields}) => !row?.resolved_source ||
        row.resolved_source.redaction_id != null || row.resolved_source.current_stage === 'redacted')) {
    throw new CliError('检视响应未确认基础包原文，请核对服务版本和来源');
  }
  return result;
}

async function inspectForCreate(api: ApiClient, plan: Plan, options: ComposeOptions, signal?: AbortSignal) {
  const members = plan.members.map(member => {
    if (!('package_id' in member)) throw new CliError('缺少库内成员身份');
    return member;
  });
  const ids = members.map(member => member.package_id);
  if (new Set(ids).size !== members.length) throw new CliError('同一组合内不能重复使用同一材料包');
  const result = await inspectOriginalBundles(api, ids, options, signal);
  const policy = result.project_load_policy;
  if (options.project && policy?.allow_bundle !== true) {
    throw new CliError('目标期次未确认允许材料包组合');
  }

  // 按身份回查，保持计划中的附件顺序。私有证据、选档依据和检视记录不传给作者。
  const createMembers = members.map(member => {
    const row = result.candidates.find((candidate: Fields) => candidate?.package_id === member.package_id);
    const source = row?.resolved_source;
    if (source?.revision_id !== member.revision_id || source.extraction_job_id !== member.extraction_job_id) {
      throw new CliError(`成员 ${member.package_id} 原文版本或提取任务不一致，请重新检视`);
    }
    if (options.project && row.used_in_project_group !== false) {
      throw new CliError(`成员 ${member.package_id} 已占用或未能核实使用状态`);
    }
    const {package_id, revision_id, extraction_job_id, member_label, member_role} = member;
    return {package_id, revision_id, extraction_job_id, member_label, member_role};
  });
  const request = {
    request_key: randomUUID(), name: plan.name, original_first: true, material_mode: 'original',
    description: '材料目标 ' + plan.target_level, tags: [plan.target_level],
    template_key: plan.template_key, blueprint: plan.blueprint,
    members: createMembers,
  };
  return {
    request,
    inspection: {
      project_id: options.project ?? null, material_mode: 'original', project_load_policy: policy,
      cross_package_collisions: result.cross_package_collisions,
    },
  };
}

async function writeCandidate(api: ApiClient, plan: Plan, options: ComposeOptions, dir: string, signal?: AbortSignal) {
  await mkdir(dir, {mode: 0o700});
  const manifest = join(dir, 'manifest.json');
  const summary = {name: plan.name, target_level: plan.target_level, manifest};
  const base = {version: 1, status: 'candidate', ...plan};
  if (options.sourceDir) {
    const materials = join(dir, 'materials');
    const sources = plan.members.map(member => {
      if (!('files' in member)) throw new CliError('本地成员缺少 files');
      return member.files;
    });
    const copied = await copyBundleFiles(options.sourceDir, materials, sources);
    const members = plan.members.map((member, i) => ({...member, files: copied[i]}));
    await writeExclusiveJson(manifest, {...base, source: 'local', members}, '候选清单写入失败');
    return {...summary, materials};
  }
  const {request, inspection} = await inspectForCreate(api, plan, options, signal);
  const create_file = join(dir, 'create.json');
  await writeExclusiveJson(create_file, request, '组合创建请求写入失败');
  await writeExclusiveJson(manifest, {
    ...base, source: 'library', request_key: request.request_key, inspection,
  }, '候选清单写入失败');
  return {...summary, create_file, request_key: request.request_key, collisions: inspection.cross_package_collisions.length};
}

export async function composeMaterialBundles(api: ApiClient, options: ComposeOptions, signal?: AbortSignal) {
  if (options.sourceDir && (options.project || options.sourceMode)) {
    throw new CliError('本地原件 --source-dir 不能与库内参数 --project、--source-mode 同用');
  }
  const input = fields(await readJsonObjectFile(options.file, '组包方案'), ['bundles'], '组包方案');
  if (!Array.isArray(input.bundles) || !input.bundles.length) throw new CliError('bundles 须为非空数组');
  const plans = input.bundles.map(raw => bundlePlan(raw, Boolean(options.sourceDir)));
  const root = resolve(options.outDir);
  try {
    await mkdir(root, {mode: 0o700});
  } catch {
    throw new CliError('无法独占创建组包目录，须使用已有父目录下的新路径', {kind:'file_error'});
  }
  try {
    // 等全部在途写入结束再清理，仅移除本次独占创建的目录。
    const bundles = await mapWithConcurrency(plans, 4, (plan, i) =>
      writeCandidate(api, plan, options, join(root, String(i + 1).padStart(3, '0')), signal), signal);
    if (signal?.aborted) throw new CliError('组包已中断', {kind:'interrupted'});
    const index = {version: 1, status: 'candidate', bundles};
    await writeExclusiveJson(join(root, 'index.json'), index, '组包索引写入失败');
    return index;
  } catch (error) {
    await rm(root, {recursive:true, force:true});
    if (error instanceof CliError) throw error;
    throw new CliError('组合候选落盘失败，请核对文件与目录权限', {kind:'file_error'});
  }
}
