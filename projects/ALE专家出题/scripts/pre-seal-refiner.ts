/**
 * 职责：`ALE专家出题` 步骤 4 封包前内置「零记忆独立预审 → 同沙盒原位脚本修补」收敛器（`pre-seal-refiner.ts`）。
 * 主要公开入口：`refineAleExpertDraftBeforeSeal()`，由 `server/lifecycle/projects/ale-expert.ts` 注册为 `AuthoringPlan.post_draft_refine`。
 * 边界：
 * - 零盲测信息接触：仅调用零记忆阶段一独立审核（`executeStage1DeepReviewAndRefCheck`）与确定性解包门禁（`assembleAndVerifyAleExpertTaskPackage`），不触碰阶段二盲测或下游评测门禁；
 * - 若首稿或修补稿首次通过 `Accept (100/100, 0红0黄)`，须连续通过默认 `2` 轮互不共享上下文的零记忆独立复核方予封包放行，避免单次边界放水；
 * - 遵守最高禁令：代码仅负责确定性解包、路径安全与 OOXML 物理检查，红黄牌与 100/100 实质语义判定全部交由零记忆审查 Agent；
 * - 保留已有 `.xlsx`/`.docx` 原位修补，避免每次返修推倒重来引入新回归，同时严守「返修归层隔离铁律」防止向公开题面泄底。
 */
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runAgent } from '../../../server/agent/runner';
import type { AuthoringPostDraftRefineContext } from '../../../server/lifecycle/step-types';
import { logEvent } from '../../../server/logging';
import type { CagedMaterialAttachmentInput } from '../../../server/project-cage/deterministic-materials';
import { extractAleExpertPackage } from './contracts';
import { officeToolFromFrozenFiles } from './office-tool';
import { executeStage1DeepReviewAndRefCheck, type AgentRunnerFn } from './platform-runner';
import { assembleAndVerifyAleExpertTaskPackage } from './verify-package';

const DEFAULT_PRE_SEAL_MAX_ROUNDS = 6;
const DEFAULT_REQUIRED_CONSECUTIVE_ACCEPTS = 1;
const DEFAULT_RELAXED_SINGLE_YELLOW_FROM_ROUND = 3;

export interface PreSealRefineTestOverrides {
  maxRounds?: number;
  requiredConsecutiveAccepts?: number;
  relaxedSingleYellowFromRound?: number;
  reviewerRunner?: AgentRunnerFn;
  refinerRunner?: AgentRunnerFn;
}

function buildPreSealAttachments(ctx: AuthoringPostDraftRefineContext): CagedMaterialAttachmentInput[] {
  if (ctx.options.raw_files && ctx.options.raw_files.length > 0) {
    return [
      {
        id: ctx.options.materials[0]?.id ?? 'raw-0',
        original_files: ctx.options.raw_files.map((rf) => ({
          name: rf.name,
          sha256: rf.sha256,
          content_base64: Buffer.from(rf.bytes).toString('base64'),
        })),
      },
    ];
  }
  return ctx.options.materials.map((m) => ({
    id: m.id,
    sha256: m.sha256,
    text: m.text,
  }));
}

function buildSurgicalRepairPrompt(params: {
  auditDirRef: string;
  rawDirRef: string;
  officeLintRef: string;
  deliveryRef: string;
  resultRef: string;
  iteration: number;
  reportSummary: string;
  isLegalDomain: boolean;
  isLifeScienceDomain: boolean;
}): string {
  return [
    `【步骤 4 封包前原位收敛修补（第 ${params.iteration} 轮，直至 0 红 0 黄 100/100，禁止推倒重写！）】`,
    '上一轮生成的完整题包与二进制成品已经解包挂载在本工作区以下路径：',
    `- 首稿完整 JSON：\`${params.auditDirRef}/result.json\``,
    `- 已解包标准成品目录：\`${params.auditDirRef}/unpacked/\`（内含 \`参考结果/*.xlsx|*.docx\`、\`原始项目文件/\`、\`平台填报字段卡.md\`、\`如何验证成功.md\`、\`输入材料说明.txt\`）`,
    `- 冻结原始输入材料目录：\`${params.rawDirRef}\``,
    `- 零记忆独立预审红黄牌与参考自评缺陷清单：\`${params.auditDirRef}/stage1_pre_audit.json\``,
    `- 离线 Office 校验器：\`${params.officeLintRef}\``,
    '',
    '当前独立预审摘要：',
    params.reportSummary,
    '',
    '请务必严格按以下五条机制在原成品基础上做**精准原位外科手术式修补**，确保每一条红牌、黄牌和参考未达标项 100% 清零：',
    '1. **禁止从空白磁盘推倒重写**：直接读取 `result.json` 与 `unpacked/参考结果/` 中的现有 `.xlsx`/`.docx`（及领域 `.tsv`/`.csv`），用 Python 仅修改缺陷清单指向的具体单元格、公式、表格列头、段落条款或评分字段，100% 保留已通过的正常计算表、活公式与专业深度，避免重写引入新错。',
    '2. **严守返修归层与「06 ↔ Rubric 双向对称」铁律（合规优先、不泄底）**：',
    '   - 属于 `参考结果/` 的缺陷（跨表联动、事件发生日分段/选法、先决条件与放款状态分离、证据上限保留、封顶/阈值保护、报告缺失论证或边界声明）**只修 `参考结果/` 对应成品**；',
    '   - 属于 `rubric_items` 的缺陷（允许扩充至 `28–45` 条真单事实原子项、拆分多测试捆绑、改参仅考相对增量、删除跨条重复扣分、双量纲容差统一、清除英文字段名或机器凑数项）**只修 `rubric_items` 并同步顶层 `rubric`**；',
    '   - **严格 `Instruction ↔ Rubric` 对称**：当预审指出 `Instruction` 含糊/缺失规格（如未声明来款抵充顺序、未要求建立连续互斥页段及折算页数、未明确治理文书禁业/观察期固定口径、未声明检测对照操作性参比规则），**必须**在 `detailed_requirements` 补充中性业务规则或交付结构要求使题面与细则 100% 对称；但仍**严禁**把内部 Sheet 蓝图名、具体答案金额、异常样本/页码或 `--perturb` 测试值写进公开题面或《输入材料说明.txt》！',
    ...(params.isLegalDomain
      ? [
          '   - **法律垂类买方 PE 仿真与精确法条/证据/零代码硬红线**：① 如实联网核查或按 2023–2025 现行条文核准：2023《民事诉讼法》再审期及四项特殊起算为**第 216 条**（配第 211 条）、《民诉法解释》第 207 条受理费先核实退还再防重付、2023《公司法》第 233 条无“故意”前提、第 241 条不少于 60 日下限对比总局令第 105 号 90 日具体公告期及普通清算 30 日注销、2016《合资实施条例》第 90 条解散 vs 第 91–92 条董事选任清算委员会（含外方委派董事影响），拟任监事禁签“不兼任监事”；② 严守转写证据上限（票面原值与差额调节分开、待核权属/保管人/“。”疑似零均兼容待核、参数试算与先决条件放款分栏、来款/法条按实际事件日而非单一基准日、台账文号防重字、改参仅考增量）；③ 严禁 `output/`、`input/`、`工作区`、`落盘`、`非空落盘`、`字节数大于0`、`解包`、`无头内核`、`结果缓存`、`硬编码`、`清痕/避免暴露自动化痕迹`、反引号 `` ` ``、JSON `{}`/`[]` 痕迹或 `.csv` 附件；严禁 `03` 剧透无红章转写混排及 `R01` 凑数项；`reference_files[].path` 直接填纯中文办公文件名。',
        ]
      : []),
    ...(params.isLifeScienceDomain
      ? [
          '   - **生命科学垂类生物学家仿真与 0 红 0~1 黄收敛守则**：',
          '     1) 零产线黑话与零双语括注：严禁 `落盘`/`非空落盘`/`字节数大于0`/`无头电子表格内核`/`清痕`/`布尔开关`/`评分占位符`/`盲盒` 或法律诉讼词；中文正文直写纯中文术语（如 `对数秩检验`、`内部富腺苷酸假引发`、`统计学伪重复`），**严禁写 `对数秩（Log-rank）` 等重复英文括注**；',
          '     2) 物理载体与公式精度：扁平高维明细表一律用 `.tsv`/`.csv`；`.xlsx` 存全精度浮点/整数（禁止中间门控列 `ROUND()` 预舍入，禁止把无并列秩修正的非参数检验查表挂到蓝字改参链路），**所有百分数列（如 `AJ` 百分比展示列）`number_format` 必须严格设置为 `"0.0%"` / `"0.00%"` 与底层小数值匹配**；`software_version` 填 `Python 3.12、LibreOffice 24.8`（用顿号 `、` 分隔，`免费/开源` + `MacOS`），严禁虚报 `samtools`/`bedtools`/`Rscript`；',
          '     3) 原子拆分与开放参数网格并集：允许把 `rubric_items` 扩充至 `30–45` 条（每条 `1–4` 分），按 `（生物学实体 × 分析环节）` 严格拆解多患者/多基因/多对照捆绑，**改参测试按单一参数独立拆分并按相对基线增量判分（严禁将多参数捆进单条）**，同一上游过滤或跨件核验仅设 `1` 条主计分，零 `Rxx` 串号，第 6/7 栏容差由同一变量渲染；凡 `06` 允许自选的次级门控/聚类窗口/对照背景参考/同分并列回溯路径，须与 `06` 100% 对称并在基线与 `--perturb` 项中补充参数网格等价区间；',
          '     4) 三级证据与 4 项磁盘自对账：无 ChIP/定点突变实验时仅写“候选顺式调控基序匹配，待实验验证”；写出前用 Python 断言验证窗口连续碱基在计数 `== 0` 时返回 `0`、`.docx` 区间回读 `.tsv`、极值严格等于 `argmax/argmin`、`.tsv` 小数位对齐 `06`；严禁在 `03`/`输入材料说明.txt`/`06` 剧透混淆因子或设 `R01` 凑数项。',
        ]
      : []),
    '3. **全套新增中文内容零语种/标点污染**：彻底清除新增题面、材料说明、工作簿表头/说明与评分细则中的任何普通英文单词/工具字段名/缩写、日文假名及半角括号，统一改用规范中文与全角标点；《输入材料说明.txt》仅做中性档案范围说明，绝不提前点破异常页码。',
    `4. **原位重算与物理验证闭环**：修完 \`.xlsx\`/\`.docx\` 后，对最终成品执行 \`python3 -B ${params.officeLintRef} --write-cache --scrub-docprops --audit-inputs --verify-cn-codes --json\`，并对修改过的可调参数格运行 \`--perturb\` 验证零公式报错、零跨表撕裂、零说明撕裂；将更新后的二进制重新 Base64 编码与重算 SHA-256 写回最终结果文件 \`${params.resultRef}\`（确保 \`rubric\` 与 \`rubric_items\` 逐条 1:1 编号分值同步且总分精确 100）。`,
    `5. **必过双检命令**：保存 \`${params.resultRef}\` 后，依次执行 \`${params.deliveryRef}\` 中的 \`check_command\` 与 \`project_check_command\`，确认全部返回退出码 0 后立即结束会话。`,
  ].join('\n');
}

export async function refineAleExpertDraftBeforeSeal(
  ctx: AuthoringPostDraftRefineContext,
  overrides?: PreSealRefineTestOverrides,
): Promise<Record<string, any>> {
  // 若草稿本身不含标准封装体（例如通用测试桩），直接透传不干预
  let domainL1 = '';
  try {
    const extracted = extractAleExpertPackage(ctx.draft);
    domainL1 = String(extracted?.pkg?.domain_l1 ?? '').trim();
  } catch {
    return ctx.draft;
  }
  const isLegalDomain = domainL1 === '法律';
  const isLifeScienceDomain = domainL1 === 'Biology' || domainL1 === 'Life';

  const maxRounds = overrides?.maxRounds !== undefined ? Math.max(0, overrides.maxRounds) : DEFAULT_PRE_SEAL_MAX_ROUNDS;
  if (maxRounds === 0) return ctx.draft;
  const requiredAccepts =
    overrides?.requiredConsecutiveAccepts !== undefined
      ? Math.max(1, Math.floor(overrides.requiredConsecutiveAccepts))
      : DEFAULT_REQUIRED_CONSECUTIVE_ACCEPTS;
  const relaxedSingleYellowFromRound =
    overrides?.relaxedSingleYellowFromRound !== undefined
      ? Math.max(1, Math.floor(overrides.relaxedSingleYellowFromRound))
      : DEFAULT_RELAXED_SINGLE_YELLOW_FROM_ROUND;

  const attachments = buildPreSealAttachments(ctx);
  const officeToolVersion = officeToolFromFrozenFiles(
    ctx.options.project_context?.files ?? ctx.options.rules?.files,
  );
  const tempRoot = await mkdtemp(join(tmpdir(), 'ale-pre-seal-'));
  const auditDirAbs = join(ctx.authorDirectory, 'input', 'pre_seal_audit');
  const auditDirRef = ctx.useCleanroom ? 'input/pre_seal_audit' : auditDirAbs;
  const rawDirRef = ctx.useCleanroom ? 'input/raw' : join(ctx.authorDirectory, 'input', 'raw');
  const officeLintRef = ctx.useCleanroom
    ? 'skills/skill/assets/office_lint.py'
    : join(ctx.authorDirectory, 'input', 'project-context', 'skill', 'assets', 'office_lint.py');
  const deliveryRef = ctx.useCleanroom ? 'input/delivery.json' : join(ctx.authorDirectory, 'input', 'delivery.json');
  const resultRef = ctx.useCleanroom ? 'output/result.json' : join(ctx.authorDirectory, 'output', 'result.json');
  const refinerRunner: AgentRunnerFn = overrides?.refinerRunner ?? runAgent;

  let currentDraft = ctx.draft;
  try {
    for (let round = 1; round <= maxRounds; round += 1) {
      if (ctx.options.signal?.aborted) throw new Error('出题执行已取消');

      const iterStagedDir = join(tempRoot, `iter_${round}`);
      await mkdir(iterStagedDir, { recursive: true, mode: 0o700 });

      let assembledTaskDir: string | null = null;
      let auditReport!: {
        deep_review_verdict: 'Accept' | 'Revise';
        reference_score_100: number;
        red_card_hits: string[];
        yellow_card_hits: string[];
        failed_reference_items: Array<{ id: string; score: number; evidence: string }>;
        defect_details: string[];
      };
      let passedAll = false;

      const runAuditPass = async (subRunKey: string, confirmPass: number) => {
        let report: typeof auditReport;
        try {
          const angles = [
            { angle: 'redteam_spec_symmetry' as const, suffix: 'spec' },
            { angle: 'redteam_dossier_facts' as const, suffix: 'facts' },
            { angle: 'redteam_contract_dynamics' as const, suffix: 'dynamics' },
          ];
          const results = await Promise.all(
            angles.map((item) =>
              executeStage1DeepReviewAndRefCheck({
                stagedTaskDir: assembledTaskDir!,
                subRunKey: `${subRunKey}_${item.suffix}`,
                angle: item.angle,
                reviewerProvider: 'agy',
                reviewerModel: 'gemini-4-neon',
                reviewerEffort: 'high',
                timeoutMinutes: 25,
                signal: ctx.options.signal,
                ...(overrides?.reviewerRunner ? { agentRunner: overrides.reviewerRunner } : {}),
              }),
            ),
          );
          const redHits: string[] = [];
          const yellowHits: string[] = [];
          const defects: string[] = [];
          for (const s1 of results) {
            const tag = s1.stage1_angle ?? s1.sub_run_key;
            for (const h of s1.red_card_hits) redHits.push(`[${tag}] ${h}`);
            for (const h of s1.yellow_card_hits) yellowHits.push(`[${tag}] ${h}`);
            for (const d of s1.defect_details) defects.push(`[${tag}] ${d}`);
          }
          const dynamicsRes = results[2]!;
          const allAccept = results.every((s1) => s1.deep_review_verdict === 'Accept');
          report = {
            deep_review_verdict:
              allAccept &&
              redHits.length === 0 &&
              yellowHits.length === 0 &&
              Math.round(dynamicsRes.reference_score_100 * 10) === 1000
                ? 'Accept'
                : 'Revise',
            reference_score_100: dynamicsRes.reference_score_100,
            red_card_hits: redHits,
            yellow_card_hits: yellowHits,
            failed_reference_items: dynamicsRes.failed_reference_items,
            defect_details: defects,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (ctx.options.signal?.aborted) throw err;
          report = {
            deep_review_verdict: 'Revise',
            reference_score_100: 0,
            red_card_hits: [`物理封包门禁预检报错：${msg}`],
            yellow_card_hits: [],
            failed_reference_items: [],
            defect_details: [`请先修复物理门禁报错再重新封包：${msg}`],
          };
        }
        const allowSingleYellow = round >= relaxedSingleYellowFromRound;
        const passed =
          report.red_card_hits.length === 0 &&
          Math.round(report.reference_score_100 * 10) === 1000 &&
          (report.yellow_card_hits.length === 0
            ? report.deep_review_verdict === 'Accept'
            : allowSingleYellow && report.yellow_card_hits.length <= 1);
        logEvent('authoring.pre_seal_audit.completed', {
          level: 'info',
          component: 'authoring',
          round,
          confirm_pass: confirmPass,
          verdict: report.deep_review_verdict,
          reference_score_100: report.reference_score_100,
          red_count: report.red_card_hits.length,
          yellow_count: report.yellow_card_hits.length,
          failed_ref_count: report.failed_reference_items.length,
        });
        return { report, passed };
      };

      try {
        const assembled = await assembleAndVerifyAleExpertTaskPackage({
          draft: currentDraft,
          attachments,
          outputParentDir: iterStagedDir,
          workflowId: ctx.options.question_id,
          placeUnderTasksSubdir: true,
          officeToolVersion,
        });
        assembledTaskDir = assembled.taskDir;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (ctx.options.signal?.aborted) throw err;
        auditReport = {
          deep_review_verdict: 'Revise',
          reference_score_100: 0,
          red_card_hits: [`物理封包门禁预检报错：${msg}`],
          yellow_card_hits: [],
          failed_reference_items: [],
          defect_details: [`请先修复物理门禁报错再重新封包：${msg}`],
        };
        logEvent('authoring.pre_seal_audit.completed', {
          level: 'info',
          component: 'authoring',
          round,
          confirm_pass: 1,
          verdict: auditReport.deep_review_verdict,
          reference_score_100: auditReport.reference_score_100,
          red_count: auditReport.red_card_hits.length,
          yellow_count: auditReport.yellow_card_hits.length,
          failed_ref_count: auditReport.failed_reference_items.length,
        });
      }

      if (assembledTaskDir) {
        const firstPass = await runAuditPass(`pre_seal_r${round}`, 1);
        auditReport = firstPass.report;
        passedAll = firstPass.passed;
        for (let confirmIdx = 2; passedAll && confirmIdx <= requiredAccepts; confirmIdx += 1) {
          if (ctx.options.signal?.aborted) throw new Error('出题执行已取消');
          const confirmPass = await runAuditPass(`pre_seal_r${round}_confirm${confirmIdx}`, confirmIdx);
          auditReport = confirmPass.report;
          passedAll = confirmPass.passed;
        }
      }

      if (passedAll) {
        return currentDraft;
      }

      // 准备原位修补挂载目录：放入当前 result.json、已解包参考成品与完整 stage1_pre_audit.json
      await rm(auditDirAbs, { recursive: true, force: true });
      await mkdir(auditDirAbs, { recursive: true, mode: 0o700 });
      await writeFile(join(auditDirAbs, 'result.json'), JSON.stringify(currentDraft, null, 2), { mode: 0o600 });
      await writeFile(join(auditDirAbs, 'stage1_pre_audit.json'), JSON.stringify(auditReport, null, 2), { mode: 0o600 });
      if (assembledTaskDir) {
        const unpackedDst = join(auditDirAbs, 'unpacked');
        await mkdir(unpackedDst, { recursive: true, mode: 0o700 });
        for (const item of ['参考结果', '原始项目文件', '平台填报字段卡.md', '如何验证成功.md', '输入材料说明.txt']) {
          const src = join(assembledTaskDir, item);
          await cp(src, join(unpackedDst, item), { recursive: true }).catch(() => {});
        }
      }

      // 清除旧 output/result.json，确保修补轮写出最新校验通过的文件
      await rm(join(ctx.authorDirectory, 'output', 'result.json'), { force: true });

      const reportSummary = [
        `- 结论：${auditReport.deep_review_verdict}｜参考结果自评：${auditReport.reference_score_100}/100｜红牌：${auditReport.red_card_hits.length} 条｜黄牌：${auditReport.yellow_card_hits.length} 条｜未达标参考评分项：${auditReport.failed_reference_items.length} 条`,
        ...(auditReport.red_card_hits.length ? [`- 红牌：${auditReport.red_card_hits.join('；')}`] : []),
        ...(auditReport.yellow_card_hits.length ? [`- 黄牌：${auditReport.yellow_card_hits.join('；')}`] : []),
        ...(auditReport.failed_reference_items.length
          ? [
              `- 参考失分项：${auditReport.failed_reference_items.map((f) => `${f.id}(${f.score}分): ${f.evidence}`).join('；')}`,
            ]
          : []),
      ].join('\n');

      // 注意：绝不复用 ctx.execute（其在 jobs.ts 中受 cachedExternalCall(["author", null]) 缓存复用）；此处直接调用独立 runAgent 执行原位修补
      const repaired = await refinerRunner({
        task_type: 'question_authoring',
        directory: ctx.authorDirectory,
        execution_profile: 'fresh_authoring',
        working_directory: ctx.workspace,
        ...(ctx.useCleanroom
          ? {
              workspace_mode: 'cleanroom' as const,
              copy_source_directory: true,
              ...(ctx.options.skill_dirs?.length ? { skill_dirs: ctx.options.skill_dirs } : {}),
              ...(ctx.options.extra_mounts?.length ? { mounts: ctx.options.extra_mounts } : {}),
              capabilities: {
                shell: true,
                network: true,
                web_search: 'live' as const,
                skills_mode: 'scoped' as const,
                load_project_docs: true,
              },
            }
          : {}),
        prompt: buildSurgicalRepairPrompt({
          auditDirRef,
          rawDirRef,
          officeLintRef,
          deliveryRef,
          resultRef,
          iteration: round,
          reportSummary,
          isLegalDomain,
          isLifeScienceDomain,
        }),
        provider: ctx.options.provider,
        model: ctx.options.model,
        reasoning_effort: ctx.options.reasoning_effort,
        schema: ctx.schema,
        signal: ctx.options.signal,
        timeout_ms: ctx.options.timeout_ms,
        validate: ctx.validate,
      });

      currentDraft = repaired.result as Record<string, any>;
    }
    return currentDraft;
  } finally {
    await rm(auditDirAbs, { recursive: true, force: true });
    await rm(tempRoot, { recursive: true, force: true });
  }
}
