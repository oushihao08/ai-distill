/**
 * 职责：百度一言标注平台 ID 10566（`ALE-多行业工作流项目` / `交付｜【ALE】项目`）项目笼的数据契约、12×41 官方领域枚举、确定性外壳校验器、公开输入指纹计算器与同源渲染器。
 * 主要公开入口：
 * - `BAIDU_ALE_TASK_TREE` & `BAIDU_ALE_L2_PRIORITY`：100% 对齐线上模板 `tpl_id: 23307` 的 12 个 L1 × 41 个 L2 目录树及官方优先级（`P0`/`P1`/`P2`/`P2部分收集`/`暂不收集`）。
 * - `extractBaiduAlePackage()`：从步骤 4 出题结果 `answer_approach` 提取 `<<<BAIDU_ALE_PACKAGE_JSON ... BAIDU_ALE_PACKAGE_JSON>>>` 定界 JSON。
 * - `validateBaiduAlePackageShell()`：100% 确定性物理与算术校验（枚举合法、标题 `<=20` 字符、rubrics `>=10` 条且权重为 `2..10` 整数总和 `===100`、核心项 `<=5`、安全路径与有效 Base64），零语义/字频/正则内容判断。
 * - `computePublicInputDigest()`：仅对公开输入（Prompt + 软件环境 + 输出契约 + 输入文件 SHA-256）计算摘要，物理隔离参考解与考点。
 * - `buildRubricChecklistXlsx()` / `renderInputManifestMd()` / `renderSoftwareEnvMd()` / `renderOutputContractMd()` / `renderPlatformCardMd()`：同源生成交付组件文件。
 * 边界：纯内存确定性转换与校验，不调用模型，不连接数据库。
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { buildXlsx, type WorkbookSheet } from '../../../server/document-generation/xlsx';
import { extractDelimitedPackageJson } from '../../../server/project-cage/staged-lifecycle';
import { canonicalJson } from '../../../shared/workflow-config';

export const BAIDU_ALE_PROJECT_KEY = '百度ALE多行业';
export const BAIDU_ALE_PACKAGE_TAG = 'BAIDU_ALE_PACKAGE_JSON';

export const BAIDU_ALE_FORBIDDEN_FILENAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
  '__MACOSX',
]);

export const BAIDU_ALE_PLAIN_TEXT_EXTS = new Set([
  '.txt',
  '.md',
  '.text',
  '.log',
]);

export type BaiduAleL2Priority = 'P0' | 'P1' | 'P2' | 'P2部分收集' | '暂不收集';

/**
 * 100% 逐字对齐线上模板 `tpl_id: 23307` 组件 1 `TASK_TREE`（12 L1 × 41 L2）
 */
export const BAIDU_ALE_TASK_TREE: Readonly<Record<string, readonly string[]>> = {
  工程与建筑: [
    '制造与工业系统',
    '航空航天与机械工程',
    '土木/建筑与地理空间工程',
    '机器人与自主系统',
    '半导体与微电子设计',
    '电子工程',
    '化学与过程工程',
    '采矿/石油与地质工程',
    '城市与空间规划',
    '能源/电力与核工程',
  ],
  视觉与媒体艺术: [
    '3D、动画与交互',
    '音频、音乐与后期制作',
    '平面、视觉与产品',
  ],
  商业与金融: [
    '会计与金融',
    '企业分析与规划',
    '销售与营销',
    '精算与风险建模',
    '合规与监管',
    '人力资源与项目管理',
    '量化金融与交易',
    '供应链与物流',
  ],
  健康与医学: [
    '临床诊断与影像',
    '临床信息学与护理',
    '治疗学与肿瘤学',
    '公共卫生与流行病学',
    '临床研究与试验运营',
  ],
  物理科学: [
    '化学与材料计算',
    '物理',
  ],
  交通与安全: [
    '消防科学与公共安全',
    '航空与空域运营',
    '海事与港口运营',
  ],
  教育与信息: [
    '教育技术',
    '图书馆与信息科学',
    '翻译与本地化',
  ],
  心理学与神经科学: [
    '实验心理学与神经影像',
    '计算神经科学',
  ],
  社会科学: [
    '经济学与定量社会研究',
  ],
  农业与环境: [
    '环境建模与水资源',
  ],
  法律: [
    '诉讼支持与证据开示',
    '法理学/法律研究',
  ],
  其他: [
    '体育',
  ],
};

/**
 * 对齐官方 PDF P3–P5 / `std_03..05.png` 优先级状态（其中 2 项标「暂不收集」）
 */
export const BAIDU_ALE_L2_PRIORITY: Readonly<Record<string, Readonly<Record<string, BaiduAleL2Priority>>>> = {
  工程与建筑: {
    制造与工业系统: 'P0',
    航空航天与机械工程: 'P1',
    '土木/建筑与地理空间工程': 'P0',
    机器人与自主系统: 'P1',
    半导体与微电子设计: 'P1',
    电子工程: 'P1',
    化学与过程工程: 'P0',
    '采矿/石油与地质工程': 'P0',
    城市与空间规划: 'P2',
    '能源/电力与核工程': 'P1',
  },
  视觉与媒体艺术: {
    '3D、动画与交互': 'P0',
    '音频、音乐与后期制作': 'P0',
    '平面、视觉与产品': 'P0',
  },
  商业与金融: {
    会计与金融: 'P1',
    企业分析与规划: 'P1',
    销售与营销: 'P1',
    精算与风险建模: 'P1',
    合规与监管: 'P1',
    人力资源与项目管理: 'P1',
    量化金融与交易: 'P2',
    供应链与物流: 'P1',
  },
  健康与医学: {
    临床诊断与影像: 'P0',
    临床信息学与护理: 'P1',
    治疗学与肿瘤学: 'P1',
    公共卫生与流行病学: '暂不收集',
    临床研究与试验运营: 'P0',
  },
  物理科学: {
    化学与材料计算: 'P2部分收集',
    物理: 'P2部分收集',
  },
  交通与安全: {
    消防科学与公共安全: '暂不收集',
    航空与空域运营: 'P1',
    海事与港口运营: 'P1',
  },
  教育与信息: {
    教育技术: 'P0',
    图书馆与信息科学: 'P0',
    翻译与本地化: 'P0',
  },
  心理学与神经科学: {
    实验心理学与神经影像: 'P1',
    计算神经科学: 'P2',
  },
  社会科学: {
    经济学与定量社会研究: 'P0',
  },
  农业与环境: {
    环境建模与水资源: 'P2部分收集',
  },
  法律: {
    诉讼支持与证据开示: 'P0',
    '法理学/法律研究': 'P0',
  },
  其他: {
    体育: 'P0',
  },
};

export interface BaiduAleBasicInfo {
  l1: string;
  l2: string;
  title: string;
}

export interface BaiduAleInputManifestItem {
  filename: string;
  sha256?: string;
  summary: string;
}

export interface BaiduAleSoftwareEnv {
  os: string;
  software_version: string;
  license: string;
  entry_point: string;
  compute: string;
  time_limit: string;
}

export interface BaiduAleFileSpec {
  path: string;
  sha256?: string;
  content_base64: string;
}

export interface BaiduAleOutputContract {
  text?: string;
  files?: BaiduAleFileSpec[];
}

export interface BaiduAleNegFixture {
  description: string;
  expected_score_range?: string;
  files: BaiduAleFileSpec[];
}

export interface BaiduAleRubricItem {
  id?: string;
  desc: string;
  weight: number;
  is_core?: boolean;
  tolerance?: string;
  source_anchor?: string;
}

export interface BaiduAlePackageV1 {
  schema_version: 'baidu_ale_10566_v1';
  task_id?: string;
  basic_info: BaiduAleBasicInfo;
  prompt: string;
  input_manifest: BaiduAleInputManifestItem[];
  input_material_source_note?: string;
  software_env: BaiduAleSoftwareEnv;
  output_contract: BaiduAleOutputContract;
  reference_files: BaiduAleFileSpec[];
  neg_fixture: BaiduAleNegFixture;
  rubrics: BaiduAleRubricItem[];
}

export const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

export function isSafeRelativePath(rel: string): boolean {
  if (!rel || isAbsolute(rel) || rel.includes('\\') || /[\x00-\x1f\x7f]/.test(rel)) return false;
  const parts = rel.split('/');
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..');
}

export function stripLeadingKnownPrefix(relPath: string, prefixes: string[]): string {
  let clean = relPath.replaceAll('\\', '/').replace(/^\/+/, '');
  for (const prefix of prefixes) {
    if (clean.startsWith(prefix) && clean.length > prefix.length) {
      clean = clean.slice(prefix.length);
      break;
    }
  }
  return clean;
}

export function decodeBase64Strict(b64: string, label: string): Buffer {
  const cleaned = String(b64 ?? '').replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new Error(`${label} 不是合法的 Base64 编码字符串`);
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.byteLength === 0) {
    throw new Error(`${label} 解码后为空文件（0 字节）`);
  }
  return buf;
}

export function isValidBaiduAleDomain(l1: string, l2: string): { ok: boolean; priority?: BaiduAleL2Priority; reason?: string } {
  const cleanL1 = l1.trim();
  const cleanL2 = l2.trim();
  const children = BAIDU_ALE_TASK_TREE[cleanL1];
  if (!children) {
    return { ok: false, reason: `basic_info.l1 "${cleanL1}" 不属于官方 12 个一级分类` };
  }
  if (!children.includes(cleanL2)) {
    return { ok: false, reason: `basic_info.l2 "${cleanL2}" 不属于一级分类 "${cleanL1}" 的官方子目录` };
  }
  const priority = BAIDU_ALE_L2_PRIORITY[cleanL1]?.[cleanL2];
  if (priority === '暂不收集') {
    return { ok: false, priority, reason: `"${cleanL1} -> ${cleanL2}" 在官方规范中标为「暂不收集」，禁止申报` };
  }
  return { ok: true, priority };
}

export function normalizeSafeTaskId(rawId: unknown, workflowId?: string): string {
  const trimmed = String(rawId ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (trimmed && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed)) {
    return trimmed;
  }
  if (workflowId && /^[0-9a-f-]{8,36}$/i.test(workflowId)) {
    return `BAIDU-10566-${workflowId.slice(0, 8)}`;
  }
  return 'BAIDU-10566-TASK';
}

export function extractBaiduAlePackage(draft: any, workflowId?: string): { taskId: string; pkg: BaiduAlePackageV1 } {
  let parsed: any = null;
  if (draft && draft.schema_version === 'baidu_ale_10566_v1') {
    parsed = draft;
  } else if (draft?.baidu_ale_package && draft.baidu_ale_package.schema_version === 'baidu_ale_10566_v1') {
    parsed = draft.baidu_ale_package;
  } else {
    const approach = String(draft?.answer_approach ?? '');
    parsed = extractDelimitedPackageJson<BaiduAlePackageV1>(approach, BAIDU_ALE_PACKAGE_TAG);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`未在 answer_approach 末尾找到有效的 <<<${BAIDU_ALE_PACKAGE_TAG} ... ${BAIDU_ALE_PACKAGE_TAG}>>> 封装 JSON`);
  }
  if (parsed.schema_version !== 'baidu_ale_10566_v1') {
    throw new Error(`baidu_ale_package.schema_version 必须为 "baidu_ale_10566_v1"，实际为 "${String(parsed.schema_version ?? '')}"`);
  }
  const taskId = normalizeSafeTaskId(parsed.task_id, workflowId);
  return {
    taskId,
    pkg: {
      ...parsed,
      task_id: taskId,
    } as BaiduAlePackageV1,
  };
}

export interface BaiduAleShellValidation {
  passed: boolean;
  issues: string[];
  rubric_count: number;
  rubric_total_weight: number;
  core_count: number;
  title_char_len: number;
  domain_priority?: BaiduAleL2Priority;
}

/**
 * 100% 确定性结构、枚举、字符数与整数算术校验（零语义/字频/正则内容判断）
 */
export function validateBaiduAlePackageShell(pkg: BaiduAlePackageV1): BaiduAleShellValidation {
  const issues: string[] = [];

  const basic = pkg.basic_info;
  if (!basic || typeof basic !== 'object') {
    issues.push('缺少 basic_info');
  }
  const l1 = String(basic?.l1 ?? '').trim();
  const l2 = String(basic?.l2 ?? '').trim();
  const domainCheck = isValidBaiduAleDomain(l1, l2);
  if (!domainCheck.ok) {
    issues.push(domainCheck.reason!);
  }

  const title = String(basic?.title ?? '').trim();
  const titleCharLen = Array.from(title).length;
  if (!title) {
    issues.push('basic_info.title 不能为空');
  } else if (titleCharLen > 20) {
    issues.push(`basic_info.title 长度超出平台上限 20 字（当前 ${titleCharLen} 字）`);
  }

  if (!String(pkg.prompt ?? '').trim()) {
    issues.push('组件 2 prompt 不能为空');
  }

  if (!Array.isArray(pkg.input_manifest) || pkg.input_manifest.length === 0) {
    issues.push('组件 3 input_manifest 不能为空');
  } else {
    for (const [idx, item] of pkg.input_manifest.entries()) {
      const fn = String(item?.filename ?? '').trim();
      if (!fn || !isSafeRelativePath(fn)) {
        issues.push(`input_manifest[${idx}].filename 无效或路径不安全: "${fn}"`);
      }
      if (!String(item?.summary ?? '').trim()) {
        issues.push(`input_manifest[${idx}].summary 不能为空`);
      }
    }
  }

  const sw = pkg.software_env;
  if (!sw || typeof sw !== 'object') {
    issues.push('缺少组件 4 software_env');
  } else {
    for (const key of ['os', 'software_version', 'license', 'entry_point', 'compute', 'time_limit'] as const) {
      if (!String(sw[key] ?? '').trim()) {
        issues.push(`组件 4 software_env.${key} 不能为空`);
      }
    }
  }

  const oc = pkg.output_contract;
  const hasOcText = Boolean(oc && String(oc.text ?? '').trim());
  const hasOcFiles = Boolean(oc && Array.isArray(oc.files) && oc.files.length > 0);
  if (!hasOcText && !hasOcFiles) {
    issues.push('组件 5 output_contract 必须至少包含非空 text 或 files');
  }
  if (oc?.files) {
    for (const [idx, f] of oc.files.entries()) {
      const rel = stripLeadingKnownPrefix(String(f?.path ?? '').trim(), ['input/constraint/', 'output_contract/']);
      if (!rel || !isSafeRelativePath(rel)) {
        issues.push(`output_contract.files[${idx}].path 不安全: "${String(f?.path ?? '')}"`);
      }
      try {
        const buf = decodeBase64Strict(f?.content_base64 ?? '', `output_contract.files[${idx}]`);
        if (f?.sha256 && /^[a-f0-9]{64}$/i.test(f.sha256.trim()) && f.sha256.trim().toLowerCase() !== sha256Hex(buf)) {
          issues.push(`output_contract.files[${idx}] SHA-256 与 Base64 字节不符`);
        }
      } catch (err) {
        issues.push((err as Error).message);
      }
    }
  }

  if (!Array.isArray(pkg.reference_files) || pkg.reference_files.length === 0) {
    issues.push('组件 6 reference_files 不能为空');
  } else {
    for (const [idx, rf] of pkg.reference_files.entries()) {
      const rel = stripLeadingKnownPrefix(String(rf?.path ?? '').trim(), ['output/', 'reference/']);
      if (!rel || !isSafeRelativePath(rel)) {
        issues.push(`reference_files[${idx}].path 不安全: "${String(rf?.path ?? '')}"`);
      }
      try {
        const buf = decodeBase64Strict(rf?.content_base64 ?? '', `reference_files[${idx}]`);
        if (rf?.sha256 && /^[a-f0-9]{64}$/i.test(rf.sha256.trim()) && rf.sha256.trim().toLowerCase() !== sha256Hex(buf)) {
          issues.push(`reference_files[${idx}] SHA-256 与 Base64 字节不符`);
        }
      } catch (err) {
        issues.push((err as Error).message);
      }
    }
  }

  const nf = pkg.neg_fixture;
  if (!nf || typeof nf !== 'object') {
    issues.push('缺少组件 7 neg_fixture');
  } else {
    if (!String(nf.description ?? '').trim()) {
      issues.push('组件 7 neg_fixture.description 不能为空');
    }
    if (!Array.isArray(nf.files) || nf.files.length === 0) {
      issues.push('组件 7 neg_fixture.files 不能为空');
    } else {
      for (const [idx, f] of nf.files.entries()) {
        const rel = stripLeadingKnownPrefix(String(f?.path ?? '').trim(), ['output/', 'neg_fixture/']);
        if (!rel || !isSafeRelativePath(rel)) {
          issues.push(`neg_fixture.files[${idx}].path 不安全: "${String(f?.path ?? '')}"`);
        }
        try {
          const buf = decodeBase64Strict(f?.content_base64 ?? '', `neg_fixture.files[${idx}]`);
          if (f?.sha256 && /^[a-f0-9]{64}$/i.test(f.sha256.trim()) && f.sha256.trim().toLowerCase() !== sha256Hex(buf)) {
            issues.push(`neg_fixture.files[${idx}] SHA-256 与 Base64 字节不符`);
          }
        } catch (err) {
          issues.push((err as Error).message);
        }
      }
    }
  }

  const rubrics = Array.isArray(pkg.rubrics) ? pkg.rubrics : [];
  if (rubrics.length < 10) {
    issues.push(`组件 8 rubrics 至少需要 10 条考点，当前仅 ${rubrics.length} 条`);
  }
  let totalWeight = 0;
  let coreCount = 0;
  for (const [idx, item] of rubrics.entries()) {
    if (!String(item?.desc ?? '').trim()) {
      issues.push(`rubrics[${idx}].desc 不能为空`);
    }
    const w = Number(item?.weight);
    if (!Number.isInteger(w) || w < 2 || w > 10) {
      issues.push(`rubrics[${idx}].weight 须为 2..10 的整数，实际为 ${String(item?.weight)}`);
    } else {
      totalWeight += w;
    }
    if (item?.is_core === true) {
      coreCount += 1;
    }
  }
  if (rubrics.length > 0 && totalWeight !== 100) {
    issues.push(`rubrics 权重合计须精确等于 100，实际为 ${totalWeight}`);
  }
  if (coreCount > 5) {
    issues.push(`rubrics 核心项（is_core=true）不得超过 5 项，实际为 ${coreCount} 项`);
  }

  return {
    passed: issues.length === 0,
    issues,
    rubric_count: rubrics.length,
    rubric_total_weight: totalWeight,
    core_count: coreCount,
    title_char_len: titleCharLen,
    domain_priority: domainCheck.priority,
  };
}

export function compareTopRubric(
  topRubric: unknown,
  pkg: BaiduAlePackageV1,
): { consistent: boolean; count: number; total: number } {
  if (!Array.isArray(topRubric)) {
    return { consistent: false, count: 0, total: 0 };
  }
  const total = topRubric.reduce((s, r) => s + Number((r as any)?.max_score ?? 0), 0);
  if (topRubric.length !== pkg.rubrics.length) {
    return { consistent: false, count: topRubric.length, total };
  }
  for (let i = 0; i < pkg.rubrics.length; i++) {
    const top = topRubric[i] as any;
    const item = pkg.rubrics[i]!;
    if (Number(top?.max_score) !== Number(item.weight)) {
      return { consistent: false, count: topRubric.length, total };
    }
    if (!String(top?.criterion ?? '').trim()) {
      return { consistent: false, count: topRubric.length, total };
    }
  }
  return { consistent: total === 100, count: topRubric.length, total };
}

export function computePublicInputDigest(params: {
  prompt: string;
  softwareEnv: BaiduAleSoftwareEnv;
  outputContractText: string;
  outputContractFiles: Array<{ path: string; sha256: string }>;
  inputFiles: Array<{ name: string; sha256: string }>;
}): string {
  return sha256Hex(
    canonicalJson({
      schema: 'baidu_ale_public_input_v1',
      prompt: params.prompt,
      software_env: params.softwareEnv,
      output_contract_text: params.outputContractText,
      output_contract_files: [...params.outputContractFiles].sort((a, b) => a.path.localeCompare(b.path, 'en')),
      input_files: [...params.inputFiles].sort((a, b) => a.name.localeCompare(b.name, 'en')),
    }),
  );
}

export function renderInputManifestMd(
  pkg: BaiduAlePackageV1,
  resolvedInputs: Array<{ name: string; bytes: number; sha256: string }>,
): string {
  const byName = new Map(resolvedInputs.map((f) => [f.name, f]));
  const totalBytes = resolvedInputs.reduce((acc, f) => acc + f.bytes, 0);
  const lines: string[] = [
    '# 输入文件清单说明',
    '',
    `- **文件总数**：${resolvedInputs.length} 份（总大小 ${totalBytes} bytes，约 ${(totalBytes / 1024).toFixed(1)} KB）`,
    ...(pkg.input_material_source_note?.trim()
      ? [`- **材料来源与脱敏说明**：${pkg.input_material_source_note.trim()}`]
      : []),
    '',
    '| 序号 | 文件名 | 大小（bytes） | 说明 |',
    '| --- | --- | --- | --- |',
  ];
  pkg.input_manifest.forEach((item, idx) => {
    const cleanName = stripLeadingKnownPrefix(item.filename.trim(), ['input/environment/', '组件3_输入附件/']);
    const hit = byName.get(cleanName);
    const sizeCell = hit ? String(hit.bytes) : '-';
    const descCell = item.summary.replace(/\|/g, '｜').replace(/\r?\n+/g, ' ').trim();
    lines.push(`| ${idx + 1} | \`${cleanName}\` | ${sizeCell} | ${descCell} |`);
  });
  lines.push('');
  return lines.join('\n');
}

export function renderSoftwareEnvMd(pkg: BaiduAlePackageV1): string {
  const sw = pkg.software_env;
  return [
    '# 软件与运行环境说明',
    '',
    `- **操作系统**：${sw.os.trim()}`,
    `- **软件及精确版本**：${sw.software_version.trim()}`,
    `- **授权方式**：${sw.license.trim()}`,
    `- **启动入口**：${sw.entry_point.trim()}`,
    `- **算力需求**：${sw.compute.trim()}`,
    `- **合理时限**：${sw.time_limit.trim()}`,
    '',
  ].join('\n');
}

export function renderOutputContractMd(pkg: BaiduAlePackageV1): string {
  const text = String(pkg.output_contract?.text ?? '').trim();
  const files = pkg.output_contract?.files ?? [];
  const lines: string[] = ['# 输出契约（input/constraint/）', ''];
  if (text) {
    lines.push(text, '');
  }
  if (files.length > 0) {
    lines.push('## 配套契约附件', '');
    for (const f of files) {
      const rel = stripLeadingKnownPrefix(f.path.trim(), ['input/constraint/', 'output_contract/']);
      lines.push(`- \`input/constraint/${rel}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function buildRubricChecklistXlsx(pkg: BaiduAlePackageV1): Uint8Array {
  const rows: Record<string, unknown>[] = pkg.rubrics.map((r, idx) => ({
    编号: r.id?.trim() || `R${String(idx + 1).padStart(2, '0')}`,
    是否核心项: r.is_core ? '是（核心项）' : '否',
    '权重(%)': Number(r.weight),
    '考点描述（自足二元标准）': r.desc.trim(),
    容差说明: r.tolerance?.trim() || '不涉及',
    依据与核验坐标: r.source_anchor?.trim() || '',
  }));
  const sheet: WorkbookSheet = {
    name: '考点清单核对表',
    columns: ['编号', '是否核心项', '权重(%)', '考点描述（自足二元标准）', '容差说明', '依据与核验坐标'],
    rows,
    columnWidths: {
      编号: 10,
      是否核心项: 14,
      '权重(%)': 12,
      '考点描述（自足二元标准）': 64,
      容差说明: 24,
      依据与核验坐标: 36,
    },
  };
  return buildXlsx([sheet]);
}

export function renderPlatformCardMd(params: {
  taskId: string;
  pkg: BaiduAlePackageV1;
  inputCount: number;
  inputTotalBytes: number;
  refNames: string[];
  negNames: string[];
  hasBlindEval: boolean;
  blindSummaryText?: string;
}): string {
  const { pkg } = params;
  const swText = renderSoftwareEnvMd(pkg);
  return [
    `# 百度一言平台（ID 10566）填报核对卡 · ${params.taskId}`,
    '',
    `## 组件 1：填写题目基本信息（\`codeEditor\`）`,
    `- **L1**：\`${pkg.basic_info.l1}\``,
    `- **L2**：\`${pkg.basic_info.l2}\``,
    `- **任务标题（<=20字）**：\`${pkg.basic_info.title}\`（${Array.from(pkg.basic_info.title).length} 字）`,
    '',
    `## 组件 2：Prompt（题目）`,
    `详见 \`组件2_Prompt题目.md\``,
    '',
    `## 组件 3：输入附件与文件清单说明`,
    `- **文件目录**：\`组件3_输入附件/\`（${params.inputCount} 份业务文件，${params.inputTotalBytes} bytes）`,
    `- **打包上传件**：\`组件3_输入附件包.zip\` + \`输入文件清单说明.md\``,
    '',
    `## 组件 4：软件与运行环境`,
    swText,
    `## 组件 5：输出契约`,
    `详见 \`组件5_输出契约/\``,
    '',
    `## 组件 6：参考产物（满分成品）`,
    ...params.refNames.map((n) => `- \`组件6_参考产物/${n}\``),
    '',
    `## 组件 7：错误产物负样例`,
    ...params.negNames.map((n) => `- \`组件7_错误产物负样例/${n}\``),
    `- **负样例说明**：${pkg.neg_fixture.description.trim()}`,
    '',
    `## 组件 8：考点清单（${pkg.rubrics.length} 条，权重和 100%，核心项 ${pkg.rubrics.filter((r) => r.is_core).length} 条）`,
    `- **平台直导 JSON**：\`组件8_考点清单.json\``,
    `- **人工核对表**：\`考点清单核对表.xlsx\``,
    '',
    `## 组件 9：模型盲测轨迹与跑分结果`,
    params.hasBlindEval
      ? `- 已绑定无容器隔离盲测与双路裁判回执：\`组件9_模型盲测轨迹与跑分包.zip\`\n${params.blindSummaryText ?? ''}`
      : '- 未附带实测轨迹（`package_verified_only`，请先运行 `blind-eval.ts` 补齐真实轨迹后再向平台提交）',
    '',
  ].join('\n');
}

export async function runSubprocessCmd(
  cmd: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const baseEnv = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '/tmp',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    LC_ALL: process.env.LC_ALL ?? 'en_US.UTF-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };

  if (cmd === 'python3') {
    const id = randomUUID();
    const outPath = join(tmpdir(), `baidu-ale-py-out-${id}.txt`);
    const errPath = join(tmpdir(), `baidu-ale-py-err-${id}.txt`);
    const filtered = args.filter((a) => a !== '-B');
    const isDashC = filtered[0] === '-c';
    const argvForScript = isDashC ? ['-c', ...filtered.slice(2)] : filtered;
    const targetCode = isDashC ? (filtered[1] ?? '') : '';
    const bootstrap = [
      'import os, runpy, sys',
      `_ofd = os.open(${JSON.stringify(outPath)}, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)`,
      `_efd = os.open(${JSON.stringify(errPath)}, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)`,
      'os.dup2(_ofd, 1)',
      'os.dup2(_efd, 2)',
      'if _ofd > 2: os.close(_ofd)',
      'if _efd > 2: os.close(_efd)',
      `sys.argv = ${JSON.stringify(argvForScript)}`,
      isDashC
        ? `exec(compile(${JSON.stringify(targetCode)}, '<string>', 'exec'), {'__name__': '__main__'})`
        : "runpy.run_path(sys.argv[0], run_name='__main__')",
    ].join('\n');

    const proc = Bun.spawn(['python3', '-B', '-c', bootstrap], {
      cwd: options.cwd,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      env: baseEnv,
    });

    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              proc.kill(9);
            } catch {}
          }, timeoutMs)
        : null;

    try {
      const status = await proc.exited;
      if (timedOut) {
        throw new Error(`子进程执行超时 (${cmd} ${args.join(' ')})`);
      }
      const [stdout, stderr] = await Promise.all([
        readFile(outPath, 'utf8').catch(() => ''),
        readFile(errPath, 'utf8').catch(() => ''),
      ]);
      return { status, stdout, stderr };
    } finally {
      if (timer) clearTimeout(timer);
      await Promise.all([
        rm(outPath, { force: true }).catch(() => {}),
        rm(errPath, { force: true }).catch(() => {}),
      ]);
    }
  }

  const proc = Bun.spawn([cmd, ...args], {
    cwd: options.cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: baseEnv,
  });

  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try {
            proc.kill(9);
          } catch {}
        }, timeoutMs)
      : null;

  try {
    const [status, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (timedOut) {
      throw new Error(`子进程执行超时 (${cmd} ${args.join(' ')})`);
    }
    return { status, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
