/**
 * 文件职责：定义一等公民【材料包组合】（MaterialBundle）的共享契约、参考组合模板、开放蓝图结构、化名冲突纯函数覆盖及出题端单向可见投影。
 * 关键入口：`MATERIAL_BUNDLE_TEMPLATES`、`validateMaterialBundleBlueprint()`、`validateBundleAliasOverrides()`、`applyBundleAliasOverridesToMember()`、`buildAuthoringMaterialBundleContext()`。
 * 边界：不写死组合生成的 LLM 提示词，保留开放 `blueprint` 供 CLI/桌面端 Agent 自由探索组合逻辑；`applyBundleAliasOverridesToMember()` 同步重算块结构、页文本、分册标题与 `hidden_texts`，严禁向出题输入暴露 `before` 旧名。
 */

import { documentBlocksToText, type DocumentBlock } from './document-structure';
import { documentBlockFields } from './prepared-structure';
import type { MaterialPreparationResult } from './material-preparation-result';
import type { NewMaterialProcessingMode, QuestionMaterialMode } from './material-library';

export interface MaterialBundleTemplate {
  key: string;
  name: string;
  summary: string;
  recommended_member_range: [number, number];
  typical_unifying_roles: string[];
  coupling_mechanism: string;
  pitfalls_to_avoid: string[];
}

/** 供 Agent 与用户参考的组合结构模板（非枚举锁死，template_key 允许传任意自定义标识或 'custom'）。 */
export const MATERIAL_BUNDLE_TEMPLATES: readonly MaterialBundleTemplate[] = [
  {
    key: 'budget_pool_competition',
    name: '共享预算池 / 执行款顺位竞争',
    summary: '多个原本独立的项目、案件或业务申请共同竞争同一笔受限总预算、专项拨款或执行分配款池。',
    recommended_member_range: [2, 5],
    typical_unifying_roles: ['集团法务合规总监', '专项基金投委会风控负责人', '律所管委会高伙', '财务资金统筹总监'],
    coupling_mechanism: '任一子包合规扣减、优先权认定或重算金额变化，都会直接联动改变其余子包可获配额与入选顺位。',
    pitfalls_to_avoid: ['禁止把几个包拆成互不影响的“第1问算A、第2问算B”拼盘题', '禁止捏造与原卷矛盾的跨包亲属或借贷关系'],
  },
  {
    key: 'asset_pack_valuation',
    name: '资产包收购 / 组合尽调估值定价',
    summary: '买方、AMC 或并购方一次性收购或审计包含多笔独立债权、门店、工程合同或专利标的的组合资产包。',
    recommended_member_range: [2, 6],
    typical_unifying_roles: ['AMC不良资产包收购尽调负责人', '并购交易买方财务/法律顾问', '私募投后组合审计经理'],
    coupling_mechanism: '需按统一折现率、诉讼时效/瑕疵剔除口径对各子包逐笔穿透估值，汇总计算整体收购报价上限与风险准备金。',
    pitfalls_to_avoid: ['禁止漏掉某个成员包使其沦为无分值陪衬', '禁止在题面泄露“这是几个材料包拼起来的”'],
  },
  {
    key: 'handover_audit_triage',
    name: '离职交接清查 / 专项内审排雷分级',
    summary: '业务负责人离任交接或监管飞检前夕，对辖下多份散乱历史项目卷宗统一开展红线清查、追偿时效排序与整改台账编制。',
    recommended_member_range: [2, 6],
    typical_unifying_roles: ['新任区域合规内审负责人', '接手历史积案的主办合伙人', '质量与EHS内审组长'],
    coupling_mechanism: '通过统一内控红线矩阵跨卷筛出隐蔽违约、超期失效与账实差错，并在有限整改工时/应急额度内给出优先级排程。',
    pitfalls_to_avoid: ['禁止用空泛主观建议代替逐卷精确条款/金额/日期核验'],
  },
  {
    key: 'vendor_bid_comparison',
    name: '多供应商招采比选 / 平行方案寻优',
    summary: '同一业务需求下对多家候选供应商标书、多家工厂产能报价或多套技术路线测试报告做全生命周期成本与合规寻优。',
    recommended_member_range: [2, 5],
    typical_unifying_roles: ['集团招采评标委员会技术经济专家', '供应链寻源总监', '研发架构选型负责人'],
    coupling_mechanism: '对齐各包异构计价口径（含税/未税、阶梯返利、违约赔付上限、交付周期约束），求解满足硬指标的最优组合分配。',
    pitfalls_to_avoid: ['禁止让单包一眼胜出，须保留真实贸易条件折算与隐性成本权衡'],
  },
  {
    key: 'cross_entity_reconciliation',
    name: '跨主体总分账核销 / 合并口径重编',
    summary: '多分支机构、多子公司或多工段各自独立报送业务台账与凭证，上层需按统一会计/监管口径完成合并抵销与异常差异追踪。',
    recommended_member_range: [2, 6],
    typical_unifying_roles: ['集团合并报表高级经理', '工程总包造价审核总监', '多中心临床数据核查负责人'],
    coupling_mechanism: '统一各子包口径差异（币种、税率、计量单位、截账日），重编合并汇总表并定位超容差异常项。',
    pitfalls_to_avoid: ['禁止直接修改原包底层数字，口径转换规则须来自自然上层管理规范'],
  },
  {
    key: 'custom',
    name: 'Agent 自由探索组合模式',
    summary: '不预设固定套路，由 Agent 依据各候选包真实行业特征自主定义上层统筹视角、跨包约束方程与异构考察点。',
    recommended_member_range: [2, 12],
    typical_unifying_roles: ['按候选材料真实行业自主设定'],
    coupling_mechanism: '由 blueprint 自由声明真实上层业务关联与跨卷耦合机制。',
    pitfalls_to_avoid: ['严守不篡改冻结事实、不出现内部组合黑话、全成员包实质参与计分三条底线'],
  },
] as const;

/** 开放组合蓝图：核心语义字段可选，同时允许 Agent 存入任意自定义扩展键值（不锁死 schema）。 */
export interface MaterialBundleBlueprint {
  unifying_role?: string;
  business_scenario?: string;
  shared_constraint?: string;
  cross_pack_coupling?: string;
  heterogeneous_design?: string;
  ale_software_plan?: string;
  notes?: string;
  [extraKey: string]: unknown;
}

/** 仅针对多包拼合偶发重名/重尾号时的快照级字面微调规则（只改组合题私有快照，绝不改底层单包）。 */
export interface BundleAliasOverride {
  member_position: number;
  before: string;
  after: string;
  reason?: string;
}

export interface MaterialBundleMemberInput {
  package_id: string;
  revision_id: string;
  redaction_id?: string | null;
  preparation_id?: string | null;
  member_label?: string;
  member_role?: string;
}

export interface MaterialBundleMemberSummary {
  position: number;
  package_id: string;
  package_name: string;
  revision_id: string;
  redaction_id: string | null;
  preparation_id: string | null;
  member_label: string;
  member_role: string;
  estimated_page_count: number | null;
}

export interface MaterialBundleSummary {
  id: string;
  name: string;
  description: string;
  tags: string[];
  material_mode: QuestionMaterialMode;
  processing_mode: NewMaterialProcessingMode;
  template_key: string;
  blueprint: MaterialBundleBlueprint;
  alias_overrides: BundleAliasOverride[];
  member_count: number;
  estimated_page_count: number | null;
  bundle_digest: string;
  lock_version: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  members: MaterialBundleMemberSummary[];
}

export interface LoadedMaterialBundle {
  id: string;
  project_id: string;
  bundle_id: string;
  bundle_name: string;
  description: string;
  material_mode: QuestionMaterialMode;
  processing_mode: NewMaterialProcessingMode;
  template_key: string;
  blueprint: MaterialBundleBlueprint;
  member_count: number;
  estimated_page_count: number | null;
  position: number;
  lock_version: number;
  removed_at: string | null;
  policy_usable: boolean;
  policy_block_reason: string | null;
  usage_status: 'in_use' | 'submitted';
  members: Array<MaterialBundleMemberSummary & { material_use_id: string; usage_status: 'in_use' | 'submitted' }>;
  created_at: string;
  updated_at: string;
}

/** 写入 Step 4 作者沙盒 `input/material-bundle.json` 的干净单向视图（已剥离内部 UUID、原文件名与 `before` 旧化名）。 */
export interface AuthoringMaterialBundleContext {
  bundle_name: string;
  template_key: string;
  member_count: number;
  estimated_total_pages: number | null;
  blueprint: MaterialBundleBlueprint;
  attachments: Array<{
    attachment_name: string;
    member_position: number;
    member_label: string;
    member_role: string;
    estimated_pages: number | null;
    document_titles: string[];
  }>;
}

const plainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function validateMaterialBundleBlueprint(raw: unknown): MaterialBundleBlueprint {
  if (raw === undefined || raw === null) return {};
  if (!plainObject(raw)) throw new Error('组合蓝图 blueprint 须为 JSON 对象');
  const encoded = JSON.stringify(raw);
  if (Buffer.byteLength(encoded, 'utf8') > 64 * 1024) {
    throw new Error('组合蓝图 blueprint 体积不能超过 64 KiB');
  }
  return structuredClone(raw) as MaterialBundleBlueprint;
}

export function validateBundleAliasOverrides(raw: unknown, memberCount: number): BundleAliasOverride[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('alias_overrides 须为数组');
  if (raw.length > 200) throw new Error('alias_overrides 最多支持 200 条微调规则');
  const byMember = new Map<number, { befores: Set<string>; afters: Set<string> }>();
  return raw.map((item, idx) => {
    if (!plainObject(item)) throw new Error(`alias_overrides 第 ${idx + 1} 项须为对象`);
    const allowed = ['member_position', 'before', 'after', 'reason'];
    if (Object.keys(item).some((k) => !allowed.includes(k))) {
      throw new Error(`alias_overrides 第 ${idx + 1} 项包含未知字段`);
    }
    const pos = Number(item.member_position);
    if (!Number.isSafeInteger(pos) || pos < 1 || pos > memberCount) {
      throw new Error(`alias_overrides 第 ${idx + 1} 项 member_position 须在 1..${memberCount} 之间`);
    }
    const before = typeof item.before === 'string' ? item.before.trim() : '';
    const after = typeof item.after === 'string' ? item.after.trim() : '';
    if (!before || !after || before.length > 200 || after.length > 200 || /[\r\n\t]/.test(before) || /[\r\n\t]/.test(after)) {
      throw new Error(`alias_overrides 第 ${idx + 1} 项 before/after 须为非空单行字符串`);
    }
    if (before === after) throw new Error(`alias_overrides 第 ${idx + 1} 项 before 与 after 不能相同`);
    const reason = typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim().slice(0, 500) : undefined;
    const state = byMember.get(pos) ?? { befores: new Set<string>(), afters: new Set<string>() };
    if (state.befores.has(before)) throw new Error(`成员 ${pos} 的旧名称 "${before}" 重复定义`);
    if (state.afters.has(after)) throw new Error(`成员 ${pos} 的目标名称 "${after}" 重复碰撞`);
    state.befores.add(before);
    state.afters.add(after);
    byMember.set(pos, state);
    return { member_position: pos, before, after, ...(reason ? { reason } : {}) };
  });
}

/** 单遍最长优先同时替换，防止 A->B 与 B->C 串行二次污染。 */
export function replaceSimultaneousLiterals(
  text: string,
  rules: ReadonlyArray<{ before: string; after: string }>,
): string {
  if (!rules.length || !text) return text;
  const map = new Map(rules.map((r) => [r.before, r.after]));
  const pattern = [...map.keys()]
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  if (!pattern) return text;
  return text.replace(new RegExp(pattern, 'gu'), (matched) => map.get(matched) ?? matched);
}

function replaceBlocksInPlace(blocks: DocumentBlock[], rules: ReadonlyArray<{ before: string; after: string }>) {
  for (const block of blocks) {
    for (const field of documentBlockFields(block)) {
      const next = replaceSimultaneousLiterals(field.text, rules);
      if (next !== field.text) field.set(next);
    }
  }
}

/**
 * 对单个成员包的冻结 `redacted-index-v2` 与可选 `material-preparation-v2` 同步执行化名冲突覆盖，
 * 并由结构块确定性重算页文本、markdown、分册标题及 `hidden_texts`，保证全链路哈希与可见性 100% 自洽。
 */
export function applyBundleAliasOverridesToMember(input: {
  redactedIndex: any;
  preparationResult?: MaterialPreparationResult;
  overrides: ReadonlyArray<{ before: string; after: string }>;
  sha256Hex: (value: string) => string;
}): {
  markdown: string;
  redactedIndex: any;
  preparationResult?: MaterialPreparationResult;
} {
  const index = structuredClone(input.redactedIndex);
  const rules = input.overrides;
  if (!rules.length) {
    const fullMarkdown = Array.isArray(index.materials)
      ? index.materials.map((m: any) => String(m.markdown ?? '')).join('\n\n')
      : '';
    return {
      markdown: fullMarkdown,
      redactedIndex: index,
      ...(input.preparationResult ? { preparationResult: structuredClone(input.preparationResult) } : {}),
    };
  }
  if (index?.format !== 'redacted-index-v2' || !Array.isArray(index.materials)) {
    throw new Error('仅 redacted-index-v2 脱敏结构支持应用组合 alias_overrides');
  }

  const pageTextByKey = new Map<string, string>();
  for (const material of index.materials) {
    if (material?.document?.format === 'redacted-structure-v1' && Array.isArray(material.document.pages)) {
      const pageTexts: string[] = [];
      for (const page of material.document.pages) {
        if (Array.isArray(page.blocks)) {
          replaceBlocksInPlace(page.blocks, rules);
          const projectedPage = documentBlocksToText(page.blocks);
          if (typeof page.text === 'string') page.text = projectedPage;
          pageTexts.push(projectedPage);
          pageTextByKey.set(`${material.material_id}:${page.page}`, projectedPage);
        }
      }
      material.markdown = pageTexts.join('\n\n');
      material.structure_sha256 = input.sha256Hex(JSON.stringify(material.document));
    } else if (typeof material?.markdown === 'string') {
      material.markdown = replaceSimultaneousLiterals(material.markdown, rules);
    }
  }

  if (Array.isArray(index.pages)) {
    for (const p of index.pages) {
      const updated = pageTextByKey.get(`${p.material_id}:${p.page}`);
      if (updated !== undefined && typeof p.text === 'string') p.text = updated;
      else if (typeof p.text === 'string') p.text = replaceSimultaneousLiterals(p.text, rules);
    }
  }

  if (Array.isArray(index.prepared_documents)) {
    for (const doc of index.prepared_documents) {
      if (typeof doc.title === 'string') doc.title = replaceSimultaneousLiterals(doc.title, rules);
      if (doc.document?.format === 'redacted-structure-v1' && Array.isArray(doc.document.pages)) {
        for (const page of doc.document.pages) {
          if (Array.isArray(page.blocks)) replaceBlocksInPlace(page.blocks, rules);
        }
        doc.text = doc.document.pages.map((p: any) => documentBlocksToText(p.blocks)).join('\n\n');
      } else if (typeof doc.text === 'string') {
        doc.text = replaceSimultaneousLiterals(doc.text, rules);
      }
      // 移除因字面长度变化而失效的旧 UTF-16 [start,end) 字符切片坐标，保留文件与页码引用
      if (Array.isArray(doc.segments)) {
        doc.segments = doc.segments.map((seg: any) => ({ file_id: seg.file_id, page: seg.page }));
      }
    }
  }

  const combinedMarkdown = index.materials.map((m: any) => String(m.markdown ?? '')).join('\n\n');
  index.redacted_sha256 = input.sha256Hex(combinedMarkdown);

  let prep: MaterialPreparationResult | undefined;
  if (input.preparationResult) {
    prep = structuredClone(input.preparationResult);
    prep.package_summary = replaceSimultaneousLiterals(prep.package_summary, rules);
    prep.documents = prep.documents.map((doc) => ({
      ...doc,
      title: replaceSimultaneousLiterals(doc.title, rules),
      summary: replaceSimultaneousLiterals(doc.summary, rules),
      notes: replaceSimultaneousLiterals(doc.notes, rules),
      ...(typeof doc.visibility_reason === 'string'
        ? { visibility_reason: replaceSimultaneousLiterals(doc.visibility_reason, rules) }
        : {}),
      ...(Array.isArray(doc.hidden_texts)
        ? {
            hidden_texts: doc.hidden_texts.map((ht) => ({
              ...ht,
              source_text: replaceSimultaneousLiterals(ht.source_text, rules),
              reason: replaceSimultaneousLiterals(ht.reason, rules),
            })),
          }
        : {}),
    }));
    prep.combinations = prep.combinations.map((comb) => ({
      ...comb,
      core_work: replaceSimultaneousLiterals(comb.core_work, rules),
      direction: replaceSimultaneousLiterals(comb.direction, rules),
      party: replaceSimultaneousLiterals(comb.party, rules),
      notes: replaceSimultaneousLiterals(comb.notes, rules),
      deliverables: comb.deliverables.map((d) => replaceSimultaneousLiterals(d, rules)),
      scenes: comb.scenes.map((sc) => ({
        ...sc,
        scene: replaceSimultaneousLiterals(sc.scene, rules),
        as_of: replaceSimultaneousLiterals(sc.as_of, rules),
      })),
    }));
  }

  return { markdown: combinedMarkdown, redactedIndex: index, ...(prep ? { preparationResult: prep } : {}) };
}

/** 构造供 Step 4 出题 Agent 读取的干净组合上下文（剔除内部数据库 UUID 与 `before` 旧名）。 */
export function buildAuthoringMaterialBundleContext(manifestBundle: {
  name: string;
  template_key: string;
  estimated_page_count?: number | null;
  blueprint?: MaterialBundleBlueprint;
  members: Array<{
    position: number;
    member_label?: string;
    member_role?: string;
    estimated_page_count?: number | null;
    document_titles?: string[];
  }>;
}): AuthoringMaterialBundleContext {
  return {
    bundle_name: manifestBundle.name,
    template_key: manifestBundle.template_key || 'custom',
    member_count: manifestBundle.members.length,
    estimated_total_pages: manifestBundle.estimated_page_count ?? null,
    blueprint: manifestBundle.blueprint ?? {},
    attachments: manifestBundle.members.map((m, idx) => ({
      attachment_name: `附件${idx + 1}`,
      member_position: m.position,
      member_label: m.member_label?.trim() || `第${idx + 1}组独立业务案卷`,
      member_role: m.member_role?.trim() || '',
      estimated_pages: m.estimated_page_count ?? null,
      document_titles: Array.isArray(m.document_titles) ? m.document_titles : [],
    })),
  };
}

/** 检查公开题面/任务名是否泄露了内部生产术语（仅对材料包组合题目启用硬拦截）。 */
export const INTERNAL_BUNDLE_JARGON_PATTERN =
  /材料包组合|组合材料包|拼接材料包|合包出题|成员材料包|跨包联动|material[_-]bundle|bundle_id/iu;
