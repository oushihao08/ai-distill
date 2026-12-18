/**
 * 职责：ALE 专家出题（`ALE专家出题`）三阶段平台仿真运行器（`platform-runner.ts`）：
 *   1) `executeStage1DeepReviewAndRefCheck()`：阶段一「官方红黄牌深度审核 + 参考结果 100/100 独立逐项二元校验」（支持 `legacy_combined` 单槽与 `redteam_spec_symmetry`［物理不挂 `参考结果/`］、`redteam_dossier_facts`、`redteam_contract_dynamics`、`buyer_checklist_precheck` 多视角并附带 `office_lint_probe.json`）；
 *   2) `executeStage2BlindModelAndGrade()`：阶段二「异构前沿模型盲测作答 + 独立二元逐项盲评」（盲测工作区**仅挂载**公开 `instruction.md`、`输入材料/` 与可选 `原始项目文件/`，物理隔离 `隐藏难点与考点`、`参考结果/` 与 `如何验证成功.md`；支持自动命中 `blind-cache/` 秒级复评及 `--regrade-only`）。
 * 边界：通过 `server/agent/runAgent()` 统一调度（支持测试注入 `agentRunner`），不直连业务数据库，所有分值汇总均在 TypeScript 侧按二元规则确定性精确加总。
 */
import { existsSync } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import {
  copyRegularFilesRecursive,
  runAgent,
  type AgentMountSpec,
  type ArtifactsOutputPayload,
} from '../../../server/agent';
import { resolveMacPythonRuntimeDirs } from '../../../server/codex/trajectory';
import { ALE_EXPERT_FORBIDDEN_FILENAMES, runSubprocessCmd, sha256Hex, stripLeadingOutputDir } from './contracts';
import { trustedOfficePath } from './office-tool';

export type AgentRunnerFn = typeof runAgent;

export type Stage1RedTeamAngle =
  | 'legacy_combined'
  | 'redteam_spec_symmetry'
  | 'redteam_dossier_facts'
  | 'redteam_contract_dynamics'
  | 'buyer_checklist_precheck';

export interface Stage1ReviewOutcome {
  office_tool_version?: 'v2';
  passed: boolean;
  stage1_passed: boolean;
  sub_run_key: string;
  role: 'stage1_review';
  stage1_angle?: Stage1RedTeamAngle;
  reviewer_model: string;
  deep_review_verdict: 'Accept' | 'Revise';
  red_card_hits: string[];
  yellow_card_hits: string[];
  defect_details: string[];
  reference_score_100: number;
  failed_reference_items: Array<{
    id: string;
    score: number;
    evidence: string;
  }>;
  duration_ms: number;
}

export interface Stage2BlindEvalOutcome {
  office_tool_version?: 'v2';
  passed: boolean;
  sub_run_key: string;
  role: 'stage2_blind_eval';
  solver_provider: string;
  solver_model: string;
  solver_effort: string;
  grader_model: string;
  cache_hit: boolean;
  regraded: boolean;
  missing_saved_artifacts?: boolean;
  exec_status: string;
  collected_artifacts: string[];
  collected_artifacts_count: number;
  score_100: number;
  awarded_items_count: number;
  total_items_count: number;
  model_turns: number;
  tool_calls: number;
  solver_duration_minutes: number;
  /** 已由独立裁判实际判通过的原项，仅供作者回溯本轮证据。旧运行或未取得答卷时缺省。 */
  passed_items?: Array<{ criterion_id: string; target: string; score: number; observed: string; rationale: string }>;
  failed_items: Array<{
    criterion_id: string;
    score: number;
    observed: string;
    deduction_reason: string;
  }>;
}

const STAGE1_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['deep_review', 'reference_items'],
  properties: {
    deep_review: {
      type: 'object',
      additionalProperties: false,
      required: ['verdict', 'red_card_hits', 'yellow_card_hits', 'defect_details'],
      properties: {
        verdict: { type: 'string', enum: ['Accept', 'Revise'] },
        red_card_hits: { type: 'array', items: { type: 'string' } },
        yellow_card_hits: { type: 'array', items: { type: 'string' } },
        defect_details: { type: 'array', items: { type: 'string' } },
      },
    },
    reference_items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'passed', 'evidence'],
        properties: {
          id: { type: 'string' },
          passed: { type: 'boolean' },
          evidence: { type: 'string' },
        },
      },
    },
  },
};

const STAGE2_GRADER_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'passed', 'observed', 'rationale'],
        properties: {
          id: { type: 'string' },
          passed: { type: 'boolean' },
          observed: { type: 'string' },
          rationale: { type: 'string' },
        },
      },
    },
  },
};

async function listRelativeFilesRecursive(rootDir: string): Promise<string[]> {
  if (!existsSync(rootDir)) return [];
  const out: string[] = [];
  const walk = async (cur: string): Promise<void> => {
    for (const ent of await readdir(cur, { withFileTypes: true })) {
      if (ALE_EXPERT_FORBIDDEN_FILENAMES.has(ent.name) || ent.name.startsWith('._')) continue;
      const abs = join(cur, ent.name);
      const st = await lstat(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(abs);
      } else if (st.isFile()) {
        out.push(relative(rootDir, abs).split('\\').join('/'));
      }
    }
  };
  await walk(rootDir);
  return out.sort((a, b) => a.localeCompare(b, 'en'));
}

export async function executeStage1DeepReviewAndRefCheck(params: {
  stagedTaskDir: string;
  subRunKey: string;
  angle?: Stage1RedTeamAngle;
  reviewerProvider?: string;
  reviewerModel?: string;
  reviewerEffort?: string;
  timeoutMinutes?: number;
  buyerChecklist?: ReadonlyArray<string>;
  consensusZeroOnly?: boolean;
  consensusZeroItems?: ReadonlyArray<{
    criterion_id: string;
    score: number;
    evidence: ReadonlyArray<{ sub_run_key: string; observed: string; deduction_reason: string }>;
  }>;
  signal?: AbortSignal;
  agentRunner?: AgentRunnerFn;
}): Promise<Stage1ReviewOutcome> {
  const runner = params.agentRunner ?? runAgent;
  const taskDir = resolve(params.stagedTaskDir);
  const submissionMeta = JSON.parse(await readFile(join(taskDir, 'task_submission.json'), 'utf8'));
  const rubricItems: Array<{ id: string; score: number }> = Array.isArray(submissionMeta.rubric_items)
    ? submissionMeta.rubric_items
    : [];

  const angle: Stage1RedTeamAngle = params.consensusZeroOnly ? 'legacy_combined' : (params.angle ?? 'legacy_combined');
  const rawReviewerModel = (params.reviewerModel || 'agy:gemini-4-neon').trim();
  const inferredReviewerAgy =
    rawReviewerModel.startsWith('agy:') ||
    /^(?:gemini-|claude-|gpt-oss-120b)/i.test(rawReviewerModel);
  const reviewerProvider = params.reviewerProvider || (inferredReviewerAgy ? 'agy' : 'codex');
  const reviewerModel = rawReviewerModel.startsWith('agy:') ? rawReviewerModel.slice(4) : rawReviewerModel;
  const reviewerEffort = params.reviewerEffort || 'high';
  const domainL1 = String(submissionMeta.domain_l1 ?? '').trim();
  const isLegalDomain = domainL1 === '法律';
  const isLifeScienceDomain = domainL1 === 'Biology' || domainL1 === 'Life';
  const timeoutMs =
    params.timeoutMinutes === 0 ? 0 : Math.max(1, params.timeoutMinutes ?? 35) * 60_000;

  const workRoot = await mkdtemp(join(tmpdir(), `ale-exp-stage1-${params.subRunKey}-`));
  const diagDir = join(workRoot, 'diag');
  await mkdir(diagDir, { recursive: true });
  const pyRuntime = resolveMacPythonRuntimeDirs();
  const officeLintHostPath = await trustedOfficePath(submissionMeta.office_tool_version);

  const mounts: AgentMountSpec[] = [
    { source: join(taskDir, '平台填报字段卡.md'), target: '平台填报字段卡.md', mode: 'copy_ro' },
    { source: join(taskDir, '如何验证成功.md'), target: '如何验证成功.md', mode: 'copy_ro' },
    { source: join(taskDir, '输入材料'), target: '输入材料', mode: 'copy_ro' },
  ];
  if (angle !== 'redteam_spec_symmetry') {
    mounts.push({ source: join(taskDir, '参考结果'), target: '参考结果', mode: 'copy_ro' });
  }
  if (existsSync(join(taskDir, '输入材料.zip'))) {
    mounts.push({ source: join(taskDir, '输入材料.zip'), target: '输入材料.zip', mode: 'copy_ro' });
  }
  if (existsSync(join(taskDir, '评分细则核对表.xlsx'))) {
    mounts.push({ source: join(taskDir, '评分细则核对表.xlsx'), target: '评分细则核对表.xlsx', mode: 'copy_ro' });
  }
  if (existsSync(join(taskDir, '原始项目文件'))) {
    mounts.push({ source: join(taskDir, '原始项目文件'), target: '原始项目文件', mode: 'copy_ro' });
  }
  mounts.push({ source: officeLintHostPath, target: 'office_lint.py', mode: 'copy_ro' });

  const extraInputFiles: Array<{ name: string; text: string; readonly?: boolean }> = [];
  if (angle === 'redteam_dossier_facts' || angle === 'redteam_contract_dynamics') {
    const refDir = join(taskDir, '参考结果');
    if (existsSync(refDir)) {
      try {
        const probeRes = await runSubprocessCmd(
          'python3',
          ['-B', officeLintHostPath, '--audit-inputs', '--verify-cn-codes', '--json', refDir],
          { timeoutMs: 25_000 },
        );
        const probeText = (probeRes.stdout || '').trim() || JSON.stringify({ exit_code: probeRes.status, stderr: probeRes.stderr });
        extraInputFiles.push({ name: 'office_lint_probe.json', text: probeText, readonly: true });
      } catch (err) {
        extraInputFiles.push({
          name: 'office_lint_probe.json',
          text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
          readonly: true,
        });
      }
    }
  }

  const consensusOnlyPrompt = [
    '你是 ALE 专家出题平台「阶段 2.5：双盲共同 0 分项反暗桩与合规仲裁官」。',
    '当前干净工作区已只读挂载本题提交件（`平台填报字段卡.md`、`如何验证成功.md`、`评分细则核对表.xlsx`、`输入材料/`、`参考结果/`）。',
    '核心原则：合规高于压分。禁止为了把盲测均分压低而保留以下任一类暗桩——① 公开题面漏约定或自相矛盾（`Instruction: 含糊`）；② 细则引错现行有效法条/科学原理（如民诉法错用 214/212 而非第 216 条、公司法残留“故意”、误把拟任监事写进不兼任监事承诺）；③ 超出转写件/原始档案物理证据上限（如强制把掩码重号判实冻、把未知权属写成已查实未过户、把缺身份映射对照写成已证空载体）；④ 多测试/多实体复合捆绑（`错一全零`）或同一错误重复连坐扣分。',
    '',
    ...(params.consensusZeroItems && params.consensusZeroItems.length > 0
      ? [
          `### 必须逐项实读核验的阶段二双盲共同 0 分项（共 ${params.consensusZeroItems.length} 项）`,
          '请逐项打开 `平台填报字段卡.md`、`输入材料/` 与 `如何验证成功.md`，核对两路前沿模型在独立盲答中为什么均得 0 分：凡因上述四类暗桩造成公平判分受损的，**必须逐项填入 `yellow_card_hits`（如属语言或根本性合规硬伤则入 `red_card_hits`）及 `defect_details` 并判 `verdict: "Revise"`**；仅当两路盲测均真实漏读在卷明确证据或错算公认规则且题面与细则本身无懈可击时，方判定 `verdict: "Accept"` 且 `yellow_card_hits: []`：',
          ...params.consensusZeroItems.map(
            (item) => `- \`${item.criterion_id}\`（${item.score} 分）：${JSON.stringify(item.evidence)}`,
          ),
        ]
      : ['- 当前共同 0 分项列表为空，请仅结合下方反馈核验后直接返回。']),
    ...(params.buyerChecklist && params.buyerChecklist.length > 0
      ? [
          '',
          `### 外部平台质检反馈逐条核销（共 ${params.buyerChecklist.length} 项）`,
          ...params.buyerChecklist.map((line, idx) => `${idx + 1}. ${line}`),
        ]
      : []),
    '',
    '- 请将 `reference_items` 设为空数组 `[]`（本轮专注共同 0 分与合规反暗桩仲裁）。',
  ].join('\n');

  const legacyCombinedPrompt = params.consensusZeroOnly
    ? consensusOnlyPrompt
    : [
    '你是 ALE 专家出题平台「阶段一：官方深度审核员 + 参考结果独立核验员」。',
    '当前干净工作区已只读挂载本题提交件：',
    '- `平台填报字段卡.md`（含 13 项平台表单字段、任务说明、具体要求、隐藏难点与考点）',
    '- `如何验证成功.md` 与 `评分细则核对表.xlsx`（逐项 8 字段二元评分细则）',
    '- `输入材料/`（含全部业务材料及《输入材料说明.txt》）与 `输入材料.zip`',
    '- `参考结果/`（专家提交的标准答案二进制成品文件）',
    ...(existsSync(join(taskDir, '原始项目文件')) ? ['- `原始项目文件/`（选交初始材料/附表）'] : []),
    '',
    '请务必使用终端 `python3`（预装 `openpyxl`、`python-docx`、`zipfile`、标准文件/CSV/结构解析库及只读挂载的 `python3 -B office_lint.py --audit-inputs --verify-cn-codes --json`）实际打开检查 `输入材料/`、`平台填报字段卡.md`、`如何验证成功.md` 与 `参考结果/` 中的每一个文件（含 `.xlsx` 工作表公式、`data_only=True` 缓存值、输入格扇出与改参扰动，`.docx` 段落表格与 `docProps` 元数据，以及 `.csv/.tsv/.vcf/.bed/.pdb/.step/.lp/.json/.py` 等领域原生数据或工程文件），完成以下两项严格审查：',
    '',
    '### 任务 A：官方红黄牌与交叉自足性深度审核（`deep_review`）',
    '1. **红牌检查（`red_card_hits`，任一命中必须列明）**：',
    '   - 题面或材料是否属于常识问答/单步提取而非专业多步软件实操任务；',
    '   - 单题语种混杂违规（指南 §3 红牌第 8 条：“若出中文题，题面、评分规则及参考答案须使用规范中文与中文标点”）：中文任务的任务名称、任务说明、具体要求、输入材料说明、如何验证成功、原始项目文件、参考结果表头与正文须全套规范中文与中文全角标点，严禁无故混杂作者自造普通英文词/英文缩写/半角括号或英文判分标签（如 `null`、`vs`、`min_bc`、`Rel_300bp`、`hexamer`、`SPA`、`CPA`、`formula_cells`、`N/A`、`Pass/Fail` 及“对数秩（Log-rank）”式中文名词后冗余英文括注均属违规；**但以下平台契约与行业标准专名及法定符号完全合规，严禁误判红牌**：① 系统按 ALE `15×88` 官方目录渲染于填报卡与评分表头的平台标准枚举代码及英文一级域名 `Biology/Life/Health/Chemistry/Physics/Math/OpenRSI/Robotics/Game` 与 `LEG-01..06/FIN-01..08/BIO-01..06/LIF-01..06/HEA-01..07/...`；② 通用软件、国际通用人名/专名统计检验正名及公式函数名如 `Excel/Word/PDF/Python/R/CAD/WPS/Cox/Kaplan-Meier/Log-rank/Mann-Whitney/Wilcoxon/Spearman/Pearson/Fisher/Welch/Benjamini-Hochberg/Bonferroni/ASINH`［仅单独作为方法正名出现而不作中文词后冗余括注时合规］；③ 国内外法规、临床与工业标准编号如 `LPR/GB/T/ISO/ASME/IATF/IPC/SEMI/ICH/CDISC/SDTM/ADaM/ACMG/CHS-DRG/DIP`；④ 基因与变异标准命名 `HGNC/HGVS/PVS1/PM2/PP3/PS3/VUS`、标准生命科学与组学/实验符号 `DNA/RNA/mRNA/cDNA/rRNA/tRNA/UTR/APA/PAS/MPRA/CRISPR/Cas9/CyTOF/mIF/TMA/IHC/IF/FACS/PCR/qPCR/RT-qPCR/ddPCR/NGS/WGS/WES/ChIP/ATAC/Hi-C/BAM/SAM/CRAM/VCF/BCF/GTF/GFF/BED/FASTA/FASTQ/BGZF/CIGAR/MAPQ/NH/CB/UMI/TE/LINE/SINE/LTR/ORF/CDS/SNP/SNV/Indel/CNV/SV/PWM/PSSM/JASPAR/MEME/RPM/CPM/TPM/FPKM/RPKM/MFI/CV/SD/SEM/IQR/ANOVA/PCA/UMAP/tSNE/KM/BH/FDR/DMSO/PBS/EDTA/BCR/TCR/IgG/IgM/ITP/PI/CRO/GRCh38`、标准医学/给药/体格/药代/影像放疗/统计符号 `USUBJID/CNSR/ADTTE/SAP/TLF/SOP/CoA/SST/BID/QD/TID/QID/PO/IV/IBW/ABW/AjBW/BMI/BSA/AUC/Cmax/Tmax/LLOQ/ULOQ/BLQ/RRF/RECIST/CPS/TPS/SUVbw/DVH/PTV/GTV/OAR/BED/EQD2/CrCl/eGFR/FAS/PPS/HR/OR/CI/SMD/FDR/BLUP/EC50/IC50/NTC/Ct/HPLC/LC-MS/MS/qPCR/WB/IHC/DICOM/NIfTI`、标准制造工程与质量量纲符号 `BOM/ECN/ECO/PCB/PLC/GD&T/MMC/LMC/RFS/CMM/SPC/MSA/FMEA/AP/PPAP/8D/CAPA/OOS/NCR/MRB/SCAR/IQC/OQC/SQE/TUR/AVL/EOL/CDC/PVT/WIP/Cpk/Ppk/GRR/ndc/OEE/RTY/FPY/MTBF/MILP/LP` 及国际法定计量单位 `mm/μm/MPa/kW/mL/min/mg/dL/μmol/L/mmol/L/ng/mL/μg/L/IU/L/Gy/bp/pH/℃`；⑤ 冻结 `输入材料/` 历史扫描原卷、行政归档件及仪器/测序原始导出 `.csv/.tsv/.vcf/.bed/.gtf/.bam/.pdb/.step/.log` 固有的系统空值标记（如 `(null)`）、标准机读字段名或双语表头噪点（语种纯净红牌严格考核作者编写的填报卡、材料说明、评分细则、新增辅助表与 `参考结果/`））；若为全英文任务则须全套规范英文与半角标点；',
    '   - 虚构模拟或未脱敏泄密违规（指南 §3 红牌第 1、2 条）：① 题面/材料/参考答案将任务或业务数据声称为“模拟任务/模拟实验/模拟参数/虚构假定场景”；或 ② 材料残留未脱敏真实个人隐私/受试者真实身份/密码/对照表，或在 `05 任务名称` 标题中直接带 `(****)` 星号串。（**重要合规免误判边界**：① `输入材料/` 采用 **`****` 字符遮蔽**、**全卷一致性拟真化名/样本与组织块编号编码替换**，或生命医疗领域标准 **HIPAA/个保法去标识化处理**——含受试者/样本唯一编码 `USUBJID`、保留真实时间差 `Δt` 的受试者级日期平移、`>89` 岁高龄聚合为 `≥90岁`、DICOM 私有标签擦除，均属指南 §2.2.1 标准合规脱敏形态；② `平台填报字段卡.md` 字段 03 与 `《输入材料说明.txt》` 如实说明上述原始数据脱敏来源处理，完全符合指南 §2.2.1、§2.2.2-04 与 §3 红牌第 2 条要求，**以上两项严禁判为红牌或黄牌**！）；',
    '   - `输入材料/` 或 `原始项目文件/`（含隐藏表/批注/缓存/文档属性）直接泄露最终答案，或《输入材料说明.txt》剧透哪份文件是干扰项/作废件/异常样本（注意：`原始项目文件/` 作为前手经办或合作实验室留下的待勘误半成品初稿或基础参数模板，包含待核销纠偏的历史口径或初稿错误且题面明确要求对照原始记录重新核实重算的，属于指南 §2.2.2-04 标准高仿真交接设计，绝非泄露答案或缺陷）。',
    '2. **黄牌与机标自足性检查（`yellow_card_hits`，严格对齐买方《ALE专家出题指南》§4.2、§2.2.2-05、§2.2.2-06、§2.4、§3.5 及外部平台真实质检尺度）**：',
    '   - **任务名称、环境许可与 `docProps` 元数据时序核验（指南 §2.2.2-02、§2.2.2-05 & §4.2 第 1、7、10 条）**：① 字段 `05 任务名称` 须按指南 §2.2.2-05 以一句话 `8–15` 个字凝练体现`对象+具体动作+成果方向`（严禁超过 15 字写成冗长设题长句、口语反问句、残留脱敏星号串或堆砌 AI 免责套话）；② 软件许可与 `docProps` 元数据必须真实一致：运行 `python3 -B office_lint.py --audit-inputs --verify-cn-codes --json 参考结果/ 平台填报字段卡.md 如何验证成功.md`，核查 `docprops.generator_warnings` 必须为空（禁残留 `openpyxl`、`python-docx`、`2013-12-23T23:15:00Z` 固定模板时间戳或 `Microsoft Macintosh Word` 零字数痕迹），且文档 `modified` 元数据时间戳不得早于文内引用的最终实验/随访截止日期，且当 `software_license` 填 `免费/开源`（如 `LibreOffice 24.8`）时 `.xlsx`/`.docx` 的 `docprops.application` 严禁残留专有商业软件 `WPS Office`；',
    '   - **材料物理可观测性边界与非唯一假设公开化检查（必查！）**：① 参考结果或评分细则不得跨越原始归档文件真实可观测范围进行臆断或要求复现未随附文件（如无 `.fa` 参考基因组却检验未比对区域下游序列、无 `Read2` 与细胞注释却强判具体亚群 APA、无全长序列却还原碱基序列等；物理信息确有缺档时应诚实给出缺失清单与补测验证路径）；② 凡存在多口径的主观裁量或非唯一参数假设未在公开题面明确声明且未在评分标准合理替代中包容的，**必须判黄牌**；',
    '   - **离线沙盒参数完备性、`06 ↔ Rubric` 遮标答对称性与防直接泄底边界（指南 §2.2.1、§2.2.2-06 & §4.1 交叉校验）**：盲测环境全程断网（`network: false`），**请先遮住 `参考结果/` 单独审读 `平台填报字段卡.md`＋`输入材料/`＋`如何验证成功.md`，逐条追问是否犯了 `Instruction: 含糊`**：凡评分细则必查的交付结构规格（如连续互斥页段台账、同页折算页数、治理文书可载禁业/经营范围调整、固定观察期）、抵充与计费规则（如来款抵充顺序、受偿主次、受理费是否直付）、操作性参比约定（如未映射检测对照背景选用规则）、差额方向与单位舍入，**必须在 `06 具体要求` 或 `原始项目文件/` 中对称写清（或已在细则 `acceptable_alternatives` 等价包容）**，严禁题面限制或未言明而细则强考！**重要官方合规边界**：① 现行有效且公开标准的本领域基础规范（如现行法律、司法解释、企业会计准则、生信/分子细胞守恒律、临床 `ICH/CDISC/ACMG`、工业 `GB/T`/`ISO`）属于对应领域执业专家必备常识；② **依据指南 §2.2.2-06 规定，字段 `06 具体要求` 交代交付物范围、结构职责与分析口径属合规说明，但严禁把本应由作答者自主侦破的隐藏数据陷阱与破题配方当成操作指令喂给作答者；同时允许作答者自主组织工作表/章节结构**；',
    '   - **工作簿全参数扰动（含 `0→正数`、`-1`/负值与跨法条日边界）零死格/零撕裂与跨件同源一致性（必跑 `office_lint.py --audit-inputs` 与 `--perturb` 实测！）**：`参考结果/*.xlsx` 严禁含无关 `README/说明/元数据` 工作表或空白 `Sheet1`；**审核员必须对每个 `.xlsx` 运行 `--audit-inputs` 并对全部可调输入参数格（特别是默认为 `0` 的来款/冲抵格测试 `0→正数`、对余额/净额增减格测试 `-1` 边界、对基准日与假设程序发生日测试跨新旧法施行日双侧分离）逐一执行 `--perturb Sheet!Cell=<测试值>` 重算**，核验：① `zero_fanout_styled_inputs` 与 `constant_branch_formulas` 必须为 `0`；② 分段/查找公式须覆盖边界与空集保护，不得出现倒扣历史计息本金、正余额不一致引出负差、或把基准日误当程序发生日选错旧法；③ **“算术试算通过”与“放款/交割先决条件成就”必须物理分层**（未核实送达/弃权/实物签收/银行扣划时严禁直显示“可放款/实放首付”）；④ 台账与文号逐格核对禁相邻列拼字重读（如“之三十三十三”），`.xlsx` 计算基数与各份 `.docx`/`.tsv`/`.csv` 正文数值、小数位与 `1`-起算坐标 100% 自洽；',
    '   - **对抗性反例自构压测（必做；只复跑评分细则预设的改参不算完成，外部平台深评正是用这类反例打回题目）**：审核员须自行构造细则没有预设的反例，用 `--perturb Sheet!Cell=<值>`（可重复传入、同时扰动多格）实跑并逐条阅读文书核对：① **全窗口首次触发**：凡判断是否超预算、逾期或触限的格子，在推演窗口中段加入一笔来款或参数变化使期末值回落到阈值内，核验汇总格是否仍报出此前触发（只看期末值即判黄牌）；② **单格扰动与真独立守恒**：严查是否存在 `未放行余额 = 净池 - 已放行` 再算 `已放行 + 未放行 - 净池` 的恒等假守恒公式！任选只在首批/末批出现的明细格或分期放款格改动一个最小单位，核验核差格/平衡差是否真实跳变（倒算凑零即判黄牌）；③ **逐期前序阻断与前置事件后移**：若合同要求前序条件全部达成，必测“首期条件=0、二期条件=1 且日期到达二期节点”时二期实际放行是否严格归零；并把送达、弃权、收款等前置事件改到晚于交割、付款或计划末日，核验是否自动顺延或阻断（照原日期或跳过首期放行即判黄牌）；④ **未到期款项与退出红线分列**：先决条件全部置为已核实时，当期放行额只能含已到期款项；触及放弃/重谈红线时，核验是否将理论分配额与实际可放行额（归零）分列；⑤ **对价、封顶比例、多事件与尾差一致性**：额外扰动对价与封顶比例，确认公开题面规定的参数定义域、唯一尾差归口项与 Rubric 100% 一致（一边要求归入第三项、一边允许归入任意项即判黄牌），且多笔事件与奇数分尾差下守恒差额严格为 `0.00`；⑥ **原表明细 Python 逐行求和与三栏分列**：凡成品或细则主张原卷报表“漏加某行、勾稽不平、少报或核差”的，审核员**必须用 Python 录入该原始表格全部明细行逐行求和核验**（严防明细已含某行而总计行多出同额却被误判为“漏加”，或拿次年比较栏/设备原值冒充当年票面原值），核实明细实加总、原报合计与待查差额三栏分列且跨页异文逐一对照。每类反例在 `defect_details` 写明改动单元格、输入值与实测输出；被打穿的条目同时检查对应评分项是否把错误结果判为满分。',
    '   - **评分细则违反原子/二元/互斥/权重分层或无标答自足性（指南 §2.2.2-05 & §2.4 & §3.5 & §4.2 第 4、5 条）**：① 单条把多个互不依赖的独立动作/独立数值/独立样本/多组改参场景（包括不可将多组跨情景改参测试硬捆进 `R39` 单条且拿大额容差 `±0.05` 吞掉一分钱越界测试）定性捆绑计分，或含部分分/整题归零；② 同一上游动作或同一实体/指标/日期错漏在多条评分项重复计分（改参项仅考相对基线增量以彻底隔离上游错误），评分项之间严禁交叉引用 `Rxx` 串号；③ 分值权重完全背离难度重要性，或达标标准与零分边界前后矛盾，或暗藏公开题面未声明的用词/私设阈值扣分；④ **第 3/6/7 字段未内嵌自足的具体预期数值、单位与容差边界**；⑤ 全输入数据基础核验不完整或隐藏难点未在评分项中闭环覆盖。',
    ...(isLegalDomain
      ? [
          '   - **法律垂类专项：真人律师质检仿真度、买方 PE 五维合规、精确法条但书与原卷实号硬核查（命中任一处必列入 `yellow_card_hits` 判 `Revise`！）**：① `cn_code_verification.invalid_count` 必须为 `0`；② **证据强度、原表明细 Python 复算与票面原值保全**：用 `pdfimages -list` 核查转写 PDF 上限（转写件不能证明实时冻结状态、签名真伪或最终债务余额，禁据空白栏、单人名或重排页差断定原件漏签/缺印/缺页；共同涉案≠连带责任已确定、同额持股≠同一主体更名、报表未列示≠已证实违规；禁强锁掩码回执必然重复实冻、禁将抵押价值当未偿余额、禁把明细已含项误判为漏加或拿比较栏覆盖票面原值）；③ **2023–2025 现行有效法条但书与原卷章程实号精确核对**：凡引用原卷多份章程/合同条号的须用 Python 逐份核对真实条号（禁不同版本混称同一条号）；2023《公司法》**第 84 条第 3 款**明定“公司章程对股权转让另有规定的，从其规定”，严禁误罚先履行现行章程程序或先有效修章再按新法程序的方案；严格区分**第 86 条（股东名册效力与变更登记）**与**第 87 条（出资证明书注销/签发）**、区分**第 232 条（董事为清算义务人 vs 清算组人选可由章程/股东会另定）**；2023《民事诉讼法》再审申请期及四项特殊起算必须为**第 216 条**（配第 211 条，禁误引 214/212/207 条）；执行受理费直付须依《民诉法解释》第 207 条加注防重复收款前置；第 233 条已删“故意”；强制注销严分第 241 条“不少于 60 日”与总局令第 105 号第 3 条“90 日”公告期；旧《合资法实施条例》严分第 90 条与第 91–92 条；治理文本禁要求拟任监事承诺“不兼任监事”；日期口径须区分模型自然日与依法按送达/休假日顺延的届满日；④ 来款计息按实际来款日分段扣减，程序选法按假设程序发生日，资产负债表改参遵循独立复式平衡且无负盈余公积；⑤ 严禁中文法律文本混入 `{}`/`[]`、反引号 `` ` ``、`output/`、`input/`、`工作区`、`落盘`、`字节数大于0`、`解包`、`无头内核`、`结果缓存`、`硬编码`、`清痕`、`评分占位符`、向律师交付 `.csv`/`.json`、`03` 剧透无红章转写混排、`R01` 机器凑数项或公版五章目录；⑥ **签约时序、条款闸门与证据时点及防重复扣分**：拟签文书的签署日、首期付款日、计息与违约起算点不得早于卷内最晚形成、归档或查询日；协议每项先决条件（含逐期前序阻断、不可豁免条件、全额入金期限及解除后已放款返还安排）须在工作簿放行闸门中有对应核验格，协议义务主体与评分项一致；同一主体姓名/基数错漏全表仅允许扣 1 次，禁将多组独立判断硬捆进单条评分项。',
        ]
      : []),
    ...(isLifeScienceDomain
      ? [
          '   - **生命科学垂类专项：生物科学家质检仿真度、反剧透喂饭、反伪重复、参数网格包容与可识别性边界硬核查（命中任一处必列入 `yellow_card_hits` 判 `Revise`！）**：① **反剧透喂饭核查**：严禁在 `03 任务说明`、`输入材料说明.txt` 及 `06 具体要求` 中将本应由作答者自主侦破的隐藏数据陷阱或破题配方直接喂出（例如：直接指令“严禁跨核心混并像素坐标”“剥离 P63+/CK5+ 良性保留基底腺体”“改按同组 300 bp 工作母本替代 1 kb 全长对照并按单重复总 UMI 做 RPM 归一化”“利用非 B 旁观细胞跨日漂移差减”“利用 Read1 反义 58S 软剪切解析”；公开题面只准陈述研究待决问题、已有实验记录/初报所载基线口径及交付范围，需核查的具体混淆因子与机制须由作答者从原始数据自行穿透发现）；② **反产线黑话与文件原生性**：科研报告 `.docx`、工作簿与 `如何验证成功.md` 中严禁出现 `落盘`、`非空落盘`、`字节数大于0`、`有效缓存值随表落盘`、`无头电子表格内核`、`避免暴露自动化生成工具痕迹`、`完成元数据清痕`、`布尔开关`、`评分占位符`、`盲盒`、`单靶点漏斗`、`严禁外泄本策略`、`案卷`、`委托方`、`原被告`、`呈庭` 等词，`.xlsx` 须含活公式（`formula_cells > 0`）且中间列不预舍入、不把未带并列秩修正的非参数秩和/对数秩检验查表挂入改参链路，纯扁平明细表应为 `.tsv`/`.csv`/`.bed`，严禁 `R01` 设“按路径非空/字节数>0/可正常打开”凑数项；③ **统计自由度、三级证据边界、沙盒诚实度与开放参数网格包容**：`02` 软件环境仅声明沙盒真实可用的 `Python 3.12、LibreOffice 24.8`（用顿号分隔，严禁虚报未安装的 `samtools`/`bedtools`/`bcftools`/`pysam`/`Rscript`）；统计检验自由度必须严格锁定独立生物样本单元（供体/患者/独立转染重复），严禁单细胞或同患者多核心伪重复；序列删除/位置描述须显式按 `1`-起算闭区间统一且与 `.tsv` 完全对齐（有并列最优对齐时须注明对齐规范并包容等价解），无 ChIP-seq 或定点突变证据时仅凭序列基序重合不得越级断言“已确证转录因子功能结合”；公开题面留给作答者自选的次级生信门控/聚类参数，在基线项与 `--perturb` 改参项中均须按参数网格并集包容合理替代，严禁设零容差暗桩；面对批次完全混杂、无参考序列下游或无 `Read2` 细胞注释的边界问题，须实事求是界定不可单独解耦范围并提出可操作湿实验或补测核查方案。',
        ]
      : []),
    ...(params.consensusZeroItems && params.consensusZeroItems.length > 0
      ? [
          '',
          `### 附加核查 C：阶段二异构双盲共同 0 分项反暗桩审查（共 ${params.consensusZeroItems.length} 项）`,
          '以下评分项在两路异构前沿模型独立盲答中均得 0 分，请逐项核对《如何验证成功.md》与两路盲答实测输出：若两路模型基于公开材料与领域公认科学原理/专业规范得出了合理一致的判断，却因公开题面漏给主观假设、强锁私设阈值或未覆盖参数、引页定位错误或复合捆绑压分而双双被判 0 分，**必须列入 `yellow_card_hits` 与 `defect_details` 判 `Revise`**（若确属两模型均漏读在卷明确证据或算错公认科学/专业规则的真专业难点，则无需判黄牌）：',
          ...params.consensusZeroItems.map(
            (item) => `- \`${item.criterion_id}\`（${item.score} 分）：${JSON.stringify(item.evidence)}`,
          ),
        ]
      : []),
    ...(params.buyerChecklist && params.buyerChecklist.length > 0
      ? [
          '',
          `### 附加核查 D：外部平台质检反馈逐条核销（共 ${params.buyerChecklist.length} 项，漏修任一处必判 Revise！）`,
          '请打开实际交付文件逐条核验以下外部质检指出的问题与改进项是否已 100% 彻底解决且未引发新回归；凡任一条未真实落实到对应单元格/段落/评分项的，**必须列入 `yellow_card_hits` 与 `defect_details` 判 `Revise`**：',
          ...params.buyerChecklist.map((line, idx) => `${idx + 1}. ${line}`),
        ]
      : []),
    '3. 若 `red_card_hits` 与 `yellow_card_hits` 均为空且下方 `reference_items` 全部达标，`verdict` 填 `"Accept"`；否则填 `"Revise"` 并在 `defect_details` 给出精确文件/评分项坐标与修复指令。',
    '',
    `### 任务 B：参考结果 100/100 独立逐项二元校验（\`reference_items\`，共 ${rubricItems.length} 项）`,
    `- 必须按编号精确覆盖以下全部评分项 ID：${rubricItems.map((r) => r.id).join(', ')}。`,
    '- 对照 `如何验证成功.md` 每条的「达标标准」「数字与容差」「合理替代或判定边界」，逐项核验 `参考结果/` 实际文件内容是否 100% 满足：满足则 `passed: true`，只要参考结果自身存在数值尾差、缺列、公式缺失或与题面/细则冲突则如实填 `passed: false`，并在 `evidence` 写明实测读取到的单元格/段落值。',
  ].join('\n');

  let systemPrompt = '';
  let prompt = legacyCombinedPrompt;
  if (!params.consensusZeroOnly && angle === 'redteam_spec_symmetry') {
    systemPrompt = [
      '你是 ALE 专家出题平台「零清单遮标答盲审红队（视角 A：公开题面完备性、语言纯洁度与评分细则对称性）」。',
      '铁律：① 本工作区物理未挂载 `参考结果/`，严禁臆测标答，仅以离线做题人与挑剔买方质检官视角独立穿透题面与评分细则；② 合规高于压分：凡评分细则隐含要求的结构规格、抵充顺序、计算口径或非唯一商业假设未在 `06 具体要求` 或 `原始项目文件/` 对称公开（`Instruction: 含糊`），必须判黄牌 `Revise`；③ 严格按买方指南核查 `05 任务名称` 8–15 字、语种纯洁度（禁普通英文散词/冗余英文括注/反引号/JSON 符/程序员沙盒词如 `output/`/`落盘`/`字节数`/`清痕`/向律师交付 `.csv/.json`）、转写无红章剧透、脱敏红牌及细则原子二元互斥与自足性（含 `acceptable_alternatives`、`failure_candidates` 与禁止复合捆绑/重复扣分）。',
    ].join('\n');
    prompt = [
      '当前干净工作区仅挂载了 `平台填报字段卡.md`、`如何验证成功.md`、`输入材料/`、可选 `输入材料.zip` / `评分细则核对表.xlsx` / `原始项目文件/` 与 `office_lint.py`（刻意不挂载 `参考结果/`，杜绝看标答脑补“题面已经写清”）。',
      '请先站在断网（`network: false`）接案专家立场完整通读题面与材料，再对照 `如何验证成功.md` 与 `评分细则核对表.xlsx` 执行红黄牌深度挑刺：',
      '1. 检查所有红牌条件：非专业常识问答、语种混杂（中文题出现无故英文散词或冗余英文括注、沙盒/代码黑话、法律题提供 `.csv/.json`）、`03` 上帝视角剧透无红章混排、虚构“模拟/假定场景”、未脱敏隐私或标题带 `****`。',
      '2. 逐条核查 `06 ↔ Rubric` 双向对称性：每条评分项考查的交付结构、抵充顺位、观测窗口、参比基准、核差方向与测算口径是否在公开题面写清或已等价包容；是否存在 `R01` 机器凑数项、复合捆绑（错一全零）、同一错误连坐重扣、私有工作表名/反例值泄底或与现行法规矛盾。',
      ...(isLegalDomain ? ['3. 按法律垂类专项复核：公司法/民诉法/合资条例精确引条、拟任监事不兼任承诺边界、公版五章目录/空洞过渡词与保密隔离合理性。'] : []),
      ...(isLifeScienceDomain ? ['3. 按生命科学垂类专项复核：反剧透喂饭、反伪重复自由度、三级证据边界、开放参数网格包容及 `02` 软件环境仅声明真实可用组件。'] : []),
      '- 本视角不核对参考结果，请将 `reference_items` 设为空数组 `[]`；凡命中任一红牌入 `red_card_hits`，黄牌入 `yellow_card_hits`，精确坐标与修复要求写入 `defect_details` 并判 `verdict: "Revise"`；全部过关方判 `"Accept"`。',
    ].join('\n');
  } else if (!params.consensusZeroOnly && angle === 'redteam_dossier_facts') {
    systemPrompt = [
      '你是 ALE 专家出题平台「零清单案卷与物理证据红队（视角 B：档案证据上限、法条精确性、票面原值与 OOXML 物理核查）」。',
      '铁律：① 必须先读取已挂载的确定性探针报告 `office_lint_probe.json`，任何 `strict_xml_dom_errors`、`docprops.generator_warnings`（及 `modified` 早于文内最晚日期/许可与 `Application` 冲突）、`cn_code_verification.invalid_count > 0` 必须逐格核实并命中即判 `Revise`；② 自行打开 `.xlsx` 各工作表与公式，核查派生计算列是否存在漏设公式/静态手填数字或伪造恒平借贷差；③ 严格核对转写卷/扫描卷物理上限（用 `pdfimages -list`、严禁据空白栏/单人名/重排页差断定原件漏签缺页或强锁掩码重号实冻），核实原卷票面值、勾稽推算值与调节额是否三栏分列且跨页异文逐一对照、无相邻列拼字重读（如“之三十三十三”），以及现行有效 2023–2025 法条精确性（民诉法第 216/211 条、公司法第 233/241 条与 105 号令 90 日、民诉法解释第 207 条等）与责任/清算注销全节点闭环。',
    ].join('\n');
    prompt = [
      '当前干净工作区已挂载完整交付件、`office_lint.py` 及预设物理探针结果 `office_lint_probe.json`。',
      '请先阅读 `office_lint_probe.json`，再逐件打开 `输入材料/`、`平台填报字段卡.md`、`如何验证成功.md` 与 `参考结果/` 完成档案与合规深审：',
      '1. 对照 `office_lint_probe.json` 中的 `strict_xml_dom_errors`、`docprops`、`cn_code_verification`，并用 `python3` 实查工作簿各单元格与 `.docx` 全文，确认派生计算列全由活公式驱动（无静态手填替代公式）、无伪造恒平借贷差、无元数据/时间线倒挂。',
      '2. 逐页核查 `输入材料/` 与 `参考结果/` 台账：是否连续互斥无重叠/漏页、票面原值是否保全未倒挤篡改、票面值/推算值/调节额是否分列、全卷查询日是否被冒充基准日、重大资产与多期报表是否全覆盖、法条引用是否现行精确且区分责任类型与程序节点。',
      '- 本视角专注档案证据与物理一致性核查，请将 `reference_items` 设为空数组 `[]`；命中问题按红黄牌分类填入 `red_card_hits` / `yellow_card_hits` / `defect_details` 并判 `"Revise"`，零缺陷方判 `"Accept"`。',
    ].join('\n');
  } else if (!params.consensusZeroOnly && angle === 'redteam_contract_dynamics') {
    systemPrompt = [
      '你是 ALE 专家出题平台「零清单契约状态机、对抗改参压测与参考结果 100/100 审计官（视角 C）」。',
      '铁律：① 必须读取 `office_lint_probe.json` 中的 `zero_fanout_styled_inputs` 与 `constant_branch_formulas`，并用 `python3` 实查 `.xlsx` 全部日期查表支撑区间 `[min, max]` 与参数日期边界、确认基准日／假定程序交割日／实际送达弃权付款日分格独立；② 逐条对照协议先决条件与工作簿放行闸门及分期付款四列状态机（理论到期／先决条件／当期可放行／累计与未到期余额），并独立构造至少 6 类细则未预设的反例用 `python3 -B office_lint.py --perturb` 实跑攻防（全窗口首次触发与中途回落、单格扰动防倒算假零差、前置事件后移顺延阻断、未到期 tail 禁放行、多事件非本金抵充与奇数分尾差 0.00、假定/实际日分离与跨表同源一致）；③ 逐条二元核验全部 `reference_items` 是否 100/100 精确满足 `如何验证成功.md`。',
    ].join('\n');
    prompt = [
      '当前干净工作区已挂载完整交付件、`office_lint.py` 及确定性探针报告 `office_lint_probe.json`。请完成以下两项硬核验：',
      '### 任务 A：日期支撑区间、合同放行闸门与六类对抗 `--perturb` 压测（`deep_review`）',
      '1. 先检查 `office_lint_probe.json`（`zero_fanout_styled_inputs` 与 `constant_branch_formulas` 均须为空），并实查 `.xlsx` 确认所有日期参数落于查表 `[min, max]` 支撑区间内且无假定日/实际日混格；核实签约日、首期付款日、计息与违约起算点不早于卷内最晚日期（已过历史节点须与生效后履约方案分层）。',
      '2. 逐条比对签署协议/决议正文中的付款与交割先决条件、义务主体、放款闸门及分期付款四列状态机，并用 `python3 -B office_lint.py --perturb` 至少实跑 6 组对抗反例（含全窗口首次触发+中途回落、单格微调查假零差、前置事件后移至交割后、全闸门核实下未到期尾款防提前放行、多事件+奇数分尾差、多处跨页/跨件数值回读对齐），在 `defect_details` 记下任何被打穿的单元格、输入值与实测输出。',
      '',
      `### 任务 B：参考结果 100/100 独立逐项二元校验（\`reference_items\`，共 ${rubricItems.length} 项）`,
      `- 必须按编号精确覆盖以下全部评分项 ID：${rubricItems.map((r) => r.id).join(', ')}。`,
      '- 对照 `如何验证成功.md` 每条的「达标标准」「数字与容差」「合理替代或判定边界」，实读 `参考结果/` 核验是否 100% 满足；只要任一项或工作簿公式/正文存在缺漏或不一致，`verdict` 必判 `"Revise"`。',
    ].join('\n');
  } else if (!params.consensusZeroOnly && angle === 'buyer_checklist_precheck') {
    systemPrompt = [
      '你是 ALE 专家出题平台「外部平台质检反馈清单逐条核销专员」。',
      '职责：仅围绕给定 `buyerChecklist` 逐条实读当前交付件（`平台填报字段卡.md`、`如何验证成功.md`、`输入材料/`、`参考结果/`）核验是否已 100% 彻底落实且未引入新回归；与清单无关项由其他零清单红队视角独立审查。',
    ].join('\n');
    const items = params.buyerChecklist ?? [];
    prompt = [
      `### 外部平台质检反馈逐条核销（共 ${items.length} 项，漏修任一处必判 Revise！）`,
      ...(items.length > 0
        ? items.map((line, idx) => `${idx + 1}. ${line}`)
        : ['（清单为空，请确认交付件基础可读后返回 Accept）']),
      '- 请将 `reference_items` 设为空数组 `[]`；凡任一条未真实落实到对应单元格、段落或评分项的，填入 `yellow_card_hits`（属语种/脱敏/模拟硬伤则入 `red_card_hits`）与 `defect_details` 并判 `verdict: "Revise"`；全部核销完成判 `"Accept"`。',
    ].join('\n');
  }

  const startedMs = Date.now();
  try {
    const res = await runner<{
      deep_review: {
        verdict: 'Accept' | 'Revise';
        red_card_hits: string[];
        yellow_card_hits: string[];
        defect_details: string[];
      };
      reference_items: Array<{ id: string; passed: boolean; evidence: string }>;
    }>({
      task_type: 'ale_expert_stage1_review',
      directory: diagDir,
      workspace_mode: 'cleanroom',
      system_prompt: systemPrompt,
      prompt,
      provider: reviewerProvider,
      model: reviewerModel,
      reasoning_effort: reviewerEffort,
      output_format: 'json',
      schema: STAGE1_JSON_SCHEMA,
      ...(extraInputFiles.length > 0 ? { input_files: extraInputFiles } : {}),
      mounts,
      capabilities: {
        shell: true,
        network: false,
        web_search: 'disabled',
        load_project_docs: false,
        skills_mode: 'none',
        runtime_read_dirs: pyRuntime.dirs,
      },
      validate: (val: any) => {
        if (!val || typeof val !== 'object' || !val.deep_review || !Array.isArray(val.reference_items)) {
          throw new Error('Stage 1 返回 JSON 缺少 deep_review 或 reference_items');
        }
        return val;
      },
      timeout_ms: timeoutMs,
      signal: params.signal,
    });

    const itemMap = new Map<string, { passed: boolean; evidence: string }>();
    for (const ri of res.result.reference_items) {
      if (typeof ri?.id === 'string') {
        itemMap.set(ri.id.trim(), {
          passed: ri.passed === true,
          evidence: String(ri.evidence ?? ''),
        });
      }
    }

    let refTenths = 0;
    const failedRefItems: Array<{ id: string; score: number; evidence: string }> = [];
    const skipRefCheck =
      Boolean(params.consensusZeroOnly) ||
      angle === 'redteam_spec_symmetry' ||
      angle === 'redteam_dossier_facts' ||
      angle === 'buyer_checklist_precheck';
    if (skipRefCheck) {
      refTenths = 1000;
    } else {
      for (const expected of rubricItems) {
        const id = expected.id.trim();
        const hit = itemMap.get(id);
        if (hit?.passed) {
          refTenths += Math.round(Number(expected.score) * 10);
        } else {
          failedRefItems.push({
            id,
            score: Number(expected.score),
            evidence: hit ? hit.evidence : '审核员未返回该评分项核验记录',
          });
        }
      }
    }

    const refScore100 = Number((refTenths / 10).toFixed(1));
    const redHits = (res.result.deep_review.red_card_hits ?? []).map(String).filter((s) => s.trim().length > 0);
    const yellowHits = (res.result.deep_review.yellow_card_hits ?? []).map(String).filter((s) => s.trim().length > 0);
    const defects = (res.result.deep_review.defect_details ?? []).map(String).filter((s) => s.trim().length > 0);
    const effectiveVerdict: 'Accept' | 'Revise' =
      res.result.deep_review.verdict === 'Accept' &&
      redHits.length === 0 &&
      yellowHits.length === 0 &&
      refTenths === 1000 &&
      failedRefItems.length === 0
        ? 'Accept'
        : 'Revise';

    // 注意：观测单元正常跑完即返回 passed: true（由 planAleExpertEvalSubRuns 在全员屏障统一裁决 Stage1 + Stage2 是否达标），避免被 jobs.ts 当作进程崩溃强杀在途盲测槽位
    const outcome: Stage1ReviewOutcome = {
      ...(submissionMeta.office_tool_version === 'v2' ? { office_tool_version: 'v2' } : {}),
      passed: true,
      stage1_passed: effectiveVerdict === 'Accept',
      sub_run_key: params.subRunKey,
      role: 'stage1_review',
      ...(angle !== 'legacy_combined' ? { stage1_angle: angle } : {}),
      reviewer_model: reviewerModel,
      deep_review_verdict: effectiveVerdict,
      red_card_hits: redHits,
      yellow_card_hits: yellowHits,
      defect_details: defects,
      reference_score_100: refScore100,
      failed_reference_items: failedRefItems,
      duration_ms: Date.now() - startedMs,
    };

    const stage1Dir = join(taskDir, 'runs', params.subRunKey);
    await mkdir(stage1Dir, { recursive: true, mode: 0o700 });
    await writeFile(join(stage1Dir, 'stage1_report.json'), `${JSON.stringify(outcome, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    return outcome;
  } finally {
    await rm(workRoot, { recursive: true, force: true }).catch(() => {});
  }
}

interface CachedBlindSolverMeta {
  schema_version: 'ale_expert.blind_cache.v1';
  public_input_digest: string;
  solver_provider: string;
  solver_model: string;
  solver_effort: string;
  exec_status: string;
  model_turns: number;
  tool_calls: number;
  solver_duration_minutes: number;
  collected_artifacts: Array<{ path: string; sha256: string; bytes: number }>;
  cached_at: string;
}

async function tryRestoreFromBlindCache(
  cacheDir: string,
  expectedDigest: string,
  expectedProvider: string,
  expectedModel: string,
  expectedEffort: string,
  targetArtifactsDir: string,
): Promise<CachedBlindSolverMeta | null> {
  const metaPath = join(cacheDir, 'solver_meta.json');
  const cacheArtDir = join(cacheDir, 'artifacts');
  if (!existsSync(metaPath) || !existsSync(cacheArtDir)) return null;
  try {
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as CachedBlindSolverMeta;
    if (
      meta?.schema_version !== 'ale_expert.blind_cache.v1' ||
      meta.public_input_digest !== expectedDigest ||
      meta.solver_provider !== expectedProvider ||
      meta.solver_model !== expectedModel ||
      meta.solver_effort !== expectedEffort ||
      meta.exec_status !== 'completed' ||
      !Array.isArray(meta.collected_artifacts) ||
      meta.collected_artifacts.length === 0
    ) {
      return null;
    }
    for (const item of meta.collected_artifacts) {
      const fPath = join(cacheArtDir, item.path);
      if (!existsSync(fPath)) return null;
      const bytes = new Uint8Array(await readFile(fPath));
      if (sha256Hex(bytes) !== item.sha256) return null;
    }
    await rm(targetArtifactsDir, { recursive: true, force: true });
    await mkdir(targetArtifactsDir, { recursive: true, mode: 0o700 });
    await copyRegularFilesRecursive(cacheArtDir, targetArtifactsDir);
    return meta;
  } catch {
    return null;
  }
}

export async function executeStage2BlindModelAndGrade(params: {
  stagedTaskDir: string;
  reportBinding?: { workflow_id: string; source_digest: string; question_version: unknown };
  projectWorkflowDir: string;
  subRunKey: string;
  solverProvider?: string;
  solverModel: string;
  solverEffort?: string;
  graderProvider?: string;
  graderModel?: string;
  graderEffort?: string;
  regradeOnly?: boolean;
  forceFreshBlind?: boolean;
  timeoutMinutes?: number;
  signal?: AbortSignal;
  agentRunner?: AgentRunnerFn;
}): Promise<Stage2BlindEvalOutcome> {
  const runner = params.agentRunner ?? runAgent;
  const taskDir = resolve(params.stagedTaskDir);
  const submissionMeta = JSON.parse(await readFile(join(taskDir, 'task_submission.json'), 'utf8'));
  const publicInputDigest = String(submissionMeta.public_input_digest || '');
  const rubricItems: Array<{ id: string; score: number; target_and_points: string }> = Array.isArray(submissionMeta.rubric_items)
    ? submissionMeta.rubric_items
    : [];
  const declaredRefPaths: string[] = Array.isArray(submissionMeta.reference_files)
    ? submissionMeta.reference_files.map((r: any) => String(r.rel_in_ref_dir || stripLeadingOutputDir(String(r.declared_output_path || ''))))
    : [];

  const rawModel = params.solverModel.trim();
  const inferredAgy = rawModel.startsWith('agy:');
  let solverProvider = params.solverProvider || (inferredAgy ? 'agy' : 'codex');
  let solverModel = inferredAgy ? rawModel.slice(4) : rawModel;
  let solverEffort = params.solverEffort || 'high';
  const rawGraderModel = (params.graderModel || 'agy:gemini-4-neon').trim();
  const inferredGraderAgy =
    rawGraderModel.startsWith('agy:') ||
    /^(?:gemini-|claude-|gpt-oss-120b)/i.test(rawGraderModel);
  const graderProvider = params.graderProvider || (inferredGraderAgy ? 'agy' : 'codex');
  const graderModel = rawGraderModel.startsWith('agy:') ? rawGraderModel.slice(4) : rawGraderModel;
  const graderEffort = params.graderEffort || 'high';
  const timeoutMs =
    params.timeoutMinutes === 0 ? 0 : Math.max(1, params.timeoutMinutes ?? 50) * 60_000;

  const runDir = join(taskDir, 'runs', params.subRunKey);
  const runArtifactsDir = join(runDir, 'artifacts');
  await mkdir(runDir, { recursive: true, mode: 0o700 });

  const safeCacheSlot = `${solverProvider}__${solverModel.replace(/[^A-Za-z0-9._-]+/g, '_')}__${solverEffort}`;
  const blindCacheDir = join(params.projectWorkflowDir, 'blind-cache', publicInputDigest, safeCacheSlot);

  let cacheHit = false;
  let regraded = Boolean(params.regradeOnly);
  let execStatus = 'completed';
  let modelTurns = 0;
  let toolCalls = 0;
  let solverDurationMinutes = 0;

  if (params.regradeOnly) {
    const existingFiles = await listRelativeFilesRecursive(runArtifactsDir);
    if (existingFiles.length === 0) {
      const restored = await tryRestoreFromBlindCache(
        blindCacheDir,
        publicInputDigest,
        solverProvider,
        solverModel,
        solverEffort,
        runArtifactsDir,
      );
      if (!restored) {
        return {
          passed: false,
          sub_run_key: params.subRunKey,
          role: 'stage2_blind_eval',
          solver_provider: solverProvider,
          solver_model: solverModel,
          solver_effort: solverEffort,
          grader_model: graderModel,
          cache_hit: false,
          regraded: true,
          missing_saved_artifacts: true,
          exec_status: 'missing',
          collected_artifacts: [],
          collected_artifacts_count: 0,
          score_100: 0,
          awarded_items_count: 0,
          total_items_count: rubricItems.length,
          model_turns: 0,
          tool_calls: 0,
          solver_duration_minutes: 0,
          failed_items: [],
        };
      }
      cacheHit = true;
      execStatus = restored.exec_status;
      modelTurns = restored.model_turns;
      toolCalls = restored.tool_calls;
      solverDurationMinutes = restored.solver_duration_minutes;
    } else if (existsSync(join(runDir, 'run.json'))) {
      try {
        const prevRun = JSON.parse(await readFile(join(runDir, 'run.json'), 'utf8'));
        // 仅重评已交答卷时沿用原作答身份，不能把旧模型标成本轮默认值。
        if (prevRun.solver_provider === 'agy' || prevRun.solver_provider === 'codex') {
          solverProvider = prevRun.solver_provider;
        }
        if (typeof prevRun.solver_model === 'string' && prevRun.solver_model) solverModel = prevRun.solver_model;
        if (typeof prevRun.solver_effort === 'string' && prevRun.solver_effort) solverEffort = prevRun.solver_effort;
        execStatus = String(prevRun.exec_status || 'completed');
        modelTurns = Number(prevRun.model_turns ?? 0);
        toolCalls = Number(prevRun.tool_calls ?? 0);
        solverDurationMinutes = Number(prevRun.solver_duration_minutes ?? 0);
      } catch {
        // ignore
      }
    }
  } else {
    const cached =
      params.forceFreshBlind === true
        ? null
        : await tryRestoreFromBlindCache(
            blindCacheDir,
            publicInputDigest,
            solverProvider,
            solverModel,
            solverEffort,
            runArtifactsDir,
          );

    if (cached) {
      cacheHit = true;
      execStatus = cached.exec_status;
      modelTurns = cached.model_turns;
      toolCalls = cached.tool_calls;
      solverDurationMinutes = cached.solver_duration_minutes;
    } else {
      // 执行真实零剧透盲测作答（物理隔离参考结果、评分细则与隐藏难点）
      const workRoot = await mkdtemp(join(tmpdir(), `ale-exp-blind-${params.subRunKey}-`));
      const workspaceDir = join(workRoot, 'workspace');
      const inputDst = join(workspaceDir, '输入材料');
      const outputDst = join(workspaceDir, 'output');
      const scratchDst = join(workRoot, 'scratch');
      const diagDir = join(workRoot, 'diag');
      await mkdir(inputDst, { recursive: true });
      await mkdir(outputDst, { recursive: true });
      await mkdir(scratchDst, { recursive: true });
      await mkdir(diagDir, { recursive: true });

      const pyRuntime = resolveMacPythonRuntimeDirs();
      const instructionText = await readFile(join(taskDir, 'instruction.md'), 'utf8');
      const solverStartedMs = Date.now();

      try {
        await cp(join(taskDir, '输入材料'), inputDst, { recursive: true, dereference: false });
        for (const fn of await readdir(inputDst)) {
          const p = join(inputDst, fn);
          const st = await lstat(p);
          if (st.isFile()) await chmod(p, 0o444);
        }

        const mounts: AgentMountSpec[] = [{ source: inputDst, mode: 'direct_ro' }];
        const starterSrc = join(taskDir, '原始项目文件');
        if (existsSync(starterSrc)) {
          const starterDst = join(workspaceDir, '原始项目文件');
          await cp(starterSrc, starterDst, { recursive: true, dereference: false });
          for (const rel of await listRelativeFilesRecursive(starterDst)) {
            await chmod(join(starterDst, rel), 0o444).catch(() => {});
          }
          mounts.push({ source: starterDst, mode: 'direct_ro' });
        }

        const preRunSnapshot = new Map<string, string>();
        for (const rel of await listRelativeFilesRecursive(workspaceDir)) {
          if (rel.startsWith('输入材料/') || rel.startsWith('原始项目文件/')) continue;
          const b = new Uint8Array(await readFile(join(workspaceDir, rel)));
          preRunSnapshot.set(rel, sha256Hex(b));
        }

        const agentRes = await runner<ArtifactsOutputPayload>({
          task_type: 'ale_expert_blind_rollout',
          directory: diagDir,
          working_directory: workspaceDir,
          output_directory: outputDst,
          scratch_directory: scratchDst,
          workspace_mode: 'direct',
          system_prompt: '',
          prompt: instructionText,
          provider: solverProvider,
          model: solverModel,
          reasoning_effort: solverEffort,
          output_format: 'artifacts',
          settle_mode: 'observe',
          mounts,
          capabilities: {
            shell: true,
            network: false,
            web_search: 'disabled',
            load_project_docs: false,
            skills_mode: 'none',
            runtime_read_dirs: pyRuntime.dirs,
          },
          codex_options: {
            session_mode: 'isolated_home',
            scrub_work_root: workRoot,
          },
          validate: (v: any) => v as ArtifactsOutputPayload,
          timeout_ms: timeoutMs,
          signal: params.signal,
        });

        solverDurationMinutes = Number(((Date.now() - solverStartedMs) / 60_000).toFixed(2));
        const term = agentRes.telemetry?.termination_status;
        execStatus =
          term === 'timeout'
            ? 'timeout'
            : term === 'process_failed' || term === 'cancelled'
              ? 'agent_error'
              : 'completed';
        modelTurns = Number(agentRes.telemetry?.model_turns ?? 0);
        toolCalls = Number(agentRes.telemetry?.tool_calls ?? 0);

        // 1) 优先收集 output/ 正式输出目录（最高优先级，绝不被后续工作区文件覆盖）
        await rm(runArtifactsDir, { recursive: true, force: true });
        await mkdir(runArtifactsDir, { recursive: true, mode: 0o700 });
        await copyRegularFilesRecursive(outputDst, runArtifactsDir);

        // 2) 若模型将声明交付物直接写在 workspace 其它位置（兼容未来声明 .py/.sh 等交付物），在过滤临时脚本前优先兜底补齐
        const rescuedWsRelPaths = new Set<string>();
        for (const relRef of declaredRefPaths) {
          const inCollected = join(runArtifactsDir, relRef);
          const inWsRoot = join(workspaceDir, relRef);
          if (!existsSync(inCollected) && existsSync(inWsRoot)) {
            const st = await lstat(inWsRoot).catch(() => null);
            if (st?.isFile() && !st.isSymbolicLink()) {
              await mkdir(dirname(inCollected), { recursive: true, mode: 0o700 });
              await copyFile(inWsRoot, inCollected);
              rescuedWsRelPaths.add(relRef);
            }
          }
        }

        // 3) 增量采集工作区其余新增/修改的可观察中间业务产物进 _workspace_extra/（排除只读挂载、底座文件、锁文件与临时脚本）
        for (const rel of await listRelativeFilesRecursive(workspaceDir)) {
          if (
            rel.startsWith('输入材料/') ||
            rel.startsWith('原始项目文件/') ||
            rel.startsWith('output/') ||
            rescuedWsRelPaths.has(rel)
          ) {
            continue;
          }
          const segments = rel.split('/');
          const fileName = segments.at(-1) || '';
          if (
            rel === 'AGENTS.md' ||
            segments.some((seg) => seg.startsWith('.') || seg === '__pycache__') ||
            fileName.startsWith('.~lock') ||
            fileName.startsWith('~$') ||
            /\.(pyc|pyo|tmp|log|py|sh)$/i.test(fileName)
          ) {
            continue;
          }
          const absWsFile = join(workspaceDir, rel);
          const curBytes = new Uint8Array(await readFile(absWsFile));
          if (preRunSnapshot.get(rel) === sha256Hex(curBytes)) continue;
          const extraTarget = join(runArtifactsDir, '_workspace_extra', rel);
          await mkdir(dirname(extraTarget), { recursive: true, mode: 0o700 });
          await writeFile(extraTarget, curBytes, { mode: 0o600 });
        }

        if (agentRes.telemetry?.normalized_trajectory_jsonl) {
          await writeFile(
            join(runDir, 'trajectory.jsonl'),
            agentRes.telemetry.normalized_trajectory_jsonl,
            { encoding: 'utf8', mode: 0o600 },
          );
        }

        // 只要盲测正常完赛且产出了非空交付文件，立即持久化进 blind-cache 供后续调 Rubric 秒级复用
        const savedList = await listRelativeFilesRecursive(runArtifactsDir);
        if (execStatus === 'completed' && savedList.length > 0 && publicInputDigest) {
          const cacheArtDir = join(blindCacheDir, 'artifacts');
          await rm(blindCacheDir, { recursive: true, force: true }).catch(() => {});
          await mkdir(cacheArtDir, { recursive: true, mode: 0o700 });
          await copyRegularFilesRecursive(runArtifactsDir, cacheArtDir);
          const artRecords: Array<{ path: string; sha256: string; bytes: number }> = [];
          for (const rel of savedList) {
            const b = new Uint8Array(await readFile(join(cacheArtDir, rel)));
            artRecords.push({ path: rel, sha256: sha256Hex(b), bytes: b.byteLength });
          }
          const cacheMeta: CachedBlindSolverMeta = {
            schema_version: 'ale_expert.blind_cache.v1',
            public_input_digest: publicInputDigest,
            solver_provider: solverProvider,
            solver_model: solverModel,
            solver_effort: solverEffort,
            exec_status: execStatus,
            model_turns: modelTurns,
            tool_calls: toolCalls,
            solver_duration_minutes: solverDurationMinutes,
            collected_artifacts: artRecords,
            cached_at: new Date().toISOString(),
          };
          await writeFile(join(blindCacheDir, 'solver_meta.json'), `${JSON.stringify(cacheMeta, null, 2)}\n`, {
            encoding: 'utf8',
            mode: 0o600,
          });
        }
      } finally {
        await rm(workRoot, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  const collectedArtifacts = await listRelativeFilesRecursive(runArtifactsDir);
  if (execStatus !== 'completed' || collectedArtifacts.length === 0) {
    const failNote =
      execStatus !== 'completed'
        ? `盲测模型执行未正常完赛（exec_status=${execStatus}），跳过裁判评分`
        : '盲测模型 output/ 目录为空';
    const emptyOutcome: Stage2BlindEvalOutcome = {
      passed: execStatus !== 'agent_error',
      sub_run_key: params.subRunKey,
      role: 'stage2_blind_eval',
      solver_provider: solverProvider,
      solver_model: solverModel,
      solver_effort: solverEffort,
      grader_model: graderModel,
      cache_hit: cacheHit,
      regraded,
      exec_status: execStatus,
      collected_artifacts: collectedArtifacts,
      collected_artifacts_count: collectedArtifacts.length,
      score_100: 0,
      awarded_items_count: 0,
      total_items_count: rubricItems.length,
      model_turns: modelTurns,
      tool_calls: toolCalls,
      solver_duration_minutes: solverDurationMinutes,
      failed_items: rubricItems.map((r) => ({
        criterion_id: r.id,
        score: Number(r.score),
        observed: execStatus !== 'completed' ? `执行状态异常: ${execStatus}` : '未产出任何交付文件',
        deduction_reason: failNote,
      })),
    };
    await writeFile(join(runDir, 'run.json'), `${JSON.stringify(emptyOutcome, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    return emptyOutcome;
  }

  // 无标答独立逐项二元盲评（cleanroom 沙盒，不挂载参考结果，真实模拟平台基于《如何验证成功.md》自足机标）
  const gradeRoot = await mkdtemp(join(tmpdir(), `ale-exp-grade-${params.subRunKey}-`));
  const gradeDiagDir = join(gradeRoot, 'diag');
  await mkdir(gradeDiagDir, { recursive: true });
  const pyRuntime = resolveMacPythonRuntimeDirs();

  try {
    const hasStarterProjectFiles = existsSync(join(taskDir, '原始项目文件'));
    const gradeMounts: AgentMountSpec[] = [
      { source: join(taskDir, 'instruction.md'), target: 'instruction.md', mode: 'copy_ro' },
      { source: join(taskDir, '如何验证成功.md'), target: '如何验证成功.md', mode: 'copy_ro' },
      { source: join(taskDir, '输入材料'), target: '输入材料', mode: 'copy_ro' },
      ...(hasStarterProjectFiles
        ? [{ source: join(taskDir, '原始项目文件'), target: '原始项目文件', mode: 'copy_ro' as const }]
        : []),
      { source: runArtifactsDir, target: '候选模型交付物', mode: 'copy_ro' },
      { source: await trustedOfficePath(submissionMeta.office_tool_version), target: 'office_lint.py', mode: 'copy_ro' },
    ];

    const gradePrompt = [
      '你是 ALE 专家出题平台「阶段二：无标答自足二元逐项盲评裁判（Grader）」。',
      '当前干净工作区已只读挂载（注意：**不提供专家参考结果**，完全依据《如何验证成功.md》内嵌客观标准独立裁决）：',
      '- `instruction.md`（盲测模型收到的公开题面）',
      '- `如何验证成功.md`（8 要素自足原子二元评分细则；其中第 5 字段提及的 `参考结果/` 坐标仅供阶段一核对，本次判分直接核验 `候选模型交付物/`）',
      '- `输入材料/`（原始输入材料）',
      ...(hasStarterProjectFiles ? ['- `原始项目文件/`（任务起始态工程文件，供比对候选模型修改增量）'] : []),
      '- `候选模型交付物/`（本次被测模型实际产出的正式文件及 `_workspace_extra/` 可观察中间产物）',
      '',
      '评分铁律：',
      '1. 必须使用 `python3`（推荐先运行 `python3 -B office_lint.py --json 候选模型交付物/` 求值全部 `.xlsx` 公式，并结合 `openpyxl`、`python-docx` 与结构化文件解析库）实际读取 `候选模型交付物/` 中的工作表公式与求值结果、文档正文附表及 `.csv/.tsv/.vcf/.bed/.pdb/.step/.lp/.json/.py` 等领域原生交付物，严禁凭文件名猜测内容！（**无头沙盒防误判最高优先红线**：盲测无头沙盒未安装桌面 Excel/LibreOffice，候选模型用 `openpyxl` / `python-docx` 生成的文件可能未附带 XML `<v>` 缓存值或带有库默认 `docProps`——**本条无头环境物理豁免优先级高于单条评分项 `failure_candidates` 的字面空缓存/`docProps` 描述**：凡候选单元格包含正确 Excel 公式且经 `office_lint.py` 实算数值达标的，严禁因缺少 `<v>` 缓存或库默认 `docProps` 误判为 0 分！）',
      `2. 必须对以下全部 ${rubricItems.length} 个评分项逐一给出客观二元判定（ID 列表：${rubricItems.map((r) => r.id).join(', ')}）：`,
      '   - 严格对照每条评分项的「达标标准」「数字与容差」「合理替代或判定边界」以及「核心失败候选及原因」；',
      '   - 实务结论、数值或联动项按实际重算的业务结果判断。若失败候选将空缓存或办公库默认作者属性当作错误的代理证据，先说明实际重算结果及公开交付用途；只有这些环境痕迹时不能据此否定正确业务结果。题目明确要求可直接消费的缓存、指定签署主体或对外脱敏时，另按冻结条件核实该项功能或真实披露，不豁免。单条冻结要求若与平台规则本身冲突，在 rationale 记明冲突与判据，不自行改分值、追改历史或用材料替候选补答。',
      '   - 若候选模型交付物满足达标标准或落入合理替代边界（例如合法的不同工作表行序、等价公式写法、注明单位的等值折算），判定 `passed: true`；',
      '   - 若未满足核心标准、超出数值容差、缺项或命中失败候选，判定 `passed: false`（绝不给同情分，也绝不因题面未强制锁死的排版细节误杀正确业务结果）；',
      '   - 在 `observed` 如实填写从候选交付物实读到的具体数值/公式/结论，在 `rationale` 简述判定依据。',
    ].join('\n');

    const gradeRes = await runner<{
      items: Array<{ id: string; passed: boolean; observed: string; rationale: string }>;
    }>({
      task_type: 'ale_expert_stage2_grade',
      directory: gradeDiagDir,
      workspace_mode: 'cleanroom',
      system_prompt: '',
      prompt: gradePrompt,
      provider: graderProvider,
      model: graderModel,
      reasoning_effort: graderEffort,
      output_format: 'json',
      schema: STAGE2_GRADER_JSON_SCHEMA,
      mounts: gradeMounts,
      capabilities: {
        shell: true,
        network: false,
        web_search: 'disabled',
        load_project_docs: false,
        skills_mode: 'none',
        runtime_read_dirs: pyRuntime.dirs,
      },
      validate: (val: any) => {
        if (!val || typeof val !== 'object' || !Array.isArray(val.items)) {
          throw new Error('Grader 返回 JSON 缺少 items 数组');
        }
        return val;
      },
      timeout_ms: params.timeoutMinutes === 0 ? 0 : 25 * 60_000,
      signal: params.signal,
    });

    const byId = new Map<string, { passed: boolean; observed: string; rationale: string }>();
    for (const it of gradeRes.result.items) {
      if (typeof it?.id === 'string') {
        byId.set(it.id.trim(), {
          passed: it.passed === true,
          observed: String(it.observed ?? ''),
          rationale: String(it.rationale ?? ''),
        });
      }
    }

    let awardedTenths = 0;
    let awardedCount = 0;
    const passedItems: NonNullable<Stage2BlindEvalOutcome['passed_items']> = [];
    const failedItems: Stage2BlindEvalOutcome['failed_items'] = [];
    const detailedItems: Array<Record<string, unknown>> = [];

    for (const r of rubricItems) {
      const id = r.id.trim();
      const sc = Number(r.score);
      const hit = byId.get(id);
      const itemPassed = hit?.passed === true;
      if (itemPassed) {
        awardedTenths += Math.round(sc * 10);
        awardedCount += 1;
        passedItems.push({ criterion_id: id, target: r.target_and_points, score: sc, observed: hit.observed, rationale: hit.rationale });
      } else {
        failedItems.push({
          criterion_id: id,
          score: sc,
          observed: hit?.observed || '缺失对应结果',
          deduction_reason: hit?.rationale || '未满足达标标准',
        });
      }
      detailedItems.push({
        id,
        max_score: sc,
        awarded_score: itemPassed ? sc : 0,
        passed: itemPassed,
        observed: hit?.observed ?? '',
        rationale: hit?.rationale ?? '',
      });
    }

    const score100 = Number((awardedTenths / 10).toFixed(1));
    await writeFile(
      join(runDir, 'grade_report.json'),
      `${JSON.stringify(
        {
          ...params.reportBinding,
          ...(submissionMeta.office_tool_version === 'v2' ? { office_tool_version: 'v2' } : {}),
          sub_run_key: params.subRunKey,
          solver_model: solverModel,
          grader_model: graderModel,
          score_100: score100,
          awarded_items_count: awardedCount,
          total_items_count: rubricItems.length,
          items: detailedItems,
          graded_at: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );

    const outcome: Stage2BlindEvalOutcome = {
      ...(submissionMeta.office_tool_version === 'v2' ? { office_tool_version: 'v2' } : {}),
      passed: true,
      sub_run_key: params.subRunKey,
      role: 'stage2_blind_eval',
      solver_provider: solverProvider,
      solver_model: solverModel,
      solver_effort: solverEffort,
      grader_model: graderModel,
      cache_hit: cacheHit,
      regraded,
      exec_status: execStatus,
      collected_artifacts: collectedArtifacts,
      collected_artifacts_count: collectedArtifacts.length,
      score_100: score100,
      awarded_items_count: awardedCount,
      total_items_count: rubricItems.length,
      model_turns: modelTurns,
      tool_calls: toolCalls,
      solver_duration_minutes: solverDurationMinutes,
      passed_items: passedItems,
      failed_items: failedItems,
    };

    await writeFile(join(runDir, 'run.json'), `${JSON.stringify(outcome, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    return outcome;
  } finally {
    await rm(gradeRoot, { recursive: true, force: true }).catch(() => {});
  }
}

export async function collectConsensusZeroFromStagedRuns(stagedTaskDir: string): Promise<
  Array<{
    criterion_id: string;
    score: number;
    evidence: Array<{ sub_run_key: string; observed: string; deduction_reason: string }>;
  }>
> {
  const runsDir = join(resolve(stagedTaskDir), 'runs');
  if (!existsSync(runsDir)) return [];
  const blindRuns: Stage2BlindEvalOutcome[] = [];
  for (const name of ['stage2_blind_model_1', 'stage2_blind_model_2']) {
    const p = join(runsDir, name, 'run.json');
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(await readFile(p, 'utf8')) as Stage2BlindEvalOutcome;
      if (parsed?.role === 'stage2_blind_eval' && Array.isArray(parsed.failed_items)) {
        blindRuns.push(parsed);
      }
    } catch {
      // ignore malformed run receipt
    }
  }
  if (blindRuns.length < 2) return [];
  const [first, second] = blindRuns as [Stage2BlindEvalOutcome, Stage2BlindEvalOutcome];
  const other = new Map(second.failed_items.map((f) => [f.criterion_id, f]));
  return first.failed_items.flatMap((item) => {
    const peer = other.get(item.criterion_id);
    if (!peer) return [];
    return [
      {
        criterion_id: item.criterion_id,
        score: item.score,
        evidence: [
          { sub_run_key: first.sub_run_key, observed: item.observed, deduction_reason: item.deduction_reason },
          { sub_run_key: second.sub_run_key, observed: peer.observed, deduction_reason: peer.deduction_reason },
        ],
      },
    ];
  });
}

if (import.meta.main) {
  (async () => {
    const args = process.argv.slice(2);
    const getOpt = (flag: string): string | undefined => {
      const idx = args.indexOf(flag);
      return idx >= 0 ? args[idx + 1] : undefined;
    };
    const stage1Dir = getOpt('--stage1-dir');
    if (!stage1Dir) {
      throw new Error(
        '用法: bun projects/ALE专家出题/scripts/platform-runner.ts --stage1-dir <stagedTaskDir> [--sub-run-key <key>] [--buyer-checklist-file <json>] [--consensus-zero-from-runs] [--model <model>] [--effort <effort>]',
      );
    }
    const subRunKey = getOpt('--sub-run-key') || 'stage1_fresh_disk_verify';
    const checklistFile = getOpt('--buyer-checklist-file');
    const buyerChecklist = checklistFile
      ? (JSON.parse(await readFile(resolve(checklistFile), 'utf8')) as string[])
      : undefined;
    const consensusZeroItems = args.includes('--consensus-zero-from-runs')
      ? await collectConsensusZeroFromStagedRuns(stage1Dir)
      : undefined;
    const res = await executeStage1DeepReviewAndRefCheck({
      stagedTaskDir: resolve(stage1Dir),
      subRunKey,
      reviewerModel: getOpt('--model') || 'agy:gemini-4-neon',
      reviewerEffort: getOpt('--effort') || 'high',
      ...(buyerChecklist ? { buyerChecklist } : {}),
      ...(consensusZeroItems && consensusZeroItems.length > 0 ? { consensusZeroItems } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.stage1_passed ? 0 : 2);
  })().catch((err) => {
    console.error(`[ale-expert-platform-runner] 失败: ${(err as Error).message}`);
    process.exit(1);
  });
}
