/**
 * 职责：百度一言 ID 10566（`百度ALE多行业`）项目笼全链路确定性单测（`delivery.test.ts`）。
 * 覆盖对象与边界：
 * - `contracts.ts` & `verify-package.ts`：`12×41` 枚举与 `暂不收集` 拦截、标题 `<=20` 字、考点 `>=10` 条整数权重 `2..10` 和 `100` 核心 `<=5`、输入 `>=5` 件/`>=100KB`/非纯文本、1:1 清单对齐、SHA-256 三向零重复、`office_lint.py` 活公式与 `<v>` 缓存门禁；
 * - `blind-eval.ts`（使用受控 mock `AgentAdapter`，不调外网模型）：零剧透输入挂载隔离（绝不泄露参考产物/负样例/考点）、三路裁判算分与准入门槛（盲测 `<60%`、核心未全过且 `>=80%`、负样例 `20%-90%`、参考 `100%`）；
 * - `archive.ts` & `delivery.ts`：版本不一致时的过期 `staged` 自动剔除、有/无盲测时的 `full_with_blind_eval` vs `package_verified_only` 双轨打包与标准 `delivery-package.json` 生成；
 * - `upload-baidu.ts --mode dry-run` & URL/热键保护边界验证。
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter } from '../../../server/agent';
import { prepare, readConfig } from './archive';
import { runBaiduAleBlindEval } from './blind-eval';
import {
  BAIDU_ALE_PACKAGE_TAG,
  BAIDU_ALE_TASK_TREE,
  buildRubricChecklistXlsx,
  runSubprocessCmd,
  sha256Hex,
  type BaiduAlePackageV1,
} from './contracts';
import { deliverFromWorkbench } from './delivery';
import {
  buildBaiduAnswerGuideUrl,
  buildBaiduQuestionDetailUrl,
  runBaiduUploadDryRun,
} from './upload-baidu';
import { assembleAndVerifyBaiduAlePackage, BAIDU_ALE_OFFICE_LINT_PATH } from './verify-package';

interface TestOfficeFixtures {
  inputFiles: Array<{ name: string; bytes: Buffer; sha256: string }>;
  refXlsxB64: string;
  refDocxB64: string;
  negXlsxB64: string;
  noFormulaXlsxB64: string;
  missingCacheXlsxB64: string;
  errorFormulaXlsxB64: string;
  ocXlsxB64: string;
}

let cachedFixtures: TestOfficeFixtures | null = null;

async function buildRealOfficeFixtures(): Promise<TestOfficeFixtures> {
  if (cachedFixtures) return cachedFixtures;
  const workDir = await mkdtemp(join(tmpdir(), 'baidu-ale-test-fixtures-'));
  try {
    const pyScript = `
import json, zipfile, xml.etree.ElementTree as ET
from pathlib import Path
import openpyxl
from docx import Document

out = Path("${workDir.replace(/\\/g, '\\\\')}")

# 1) 输入材料 5 个（含 .docx 与 .xlsx，总大小 > 105KB）
inputs = []
for i in range(1, 5):
    doc = Document()
    doc.add_heading(f"涉案合同与补充协议第{i}册", level=1)
    # 填充真实体积以确保 total >= 100KB
    for j in range(180):
        doc.add_paragraph(f"第{i}-{j}条：双方确认本协议项下设备采购价款为人民币{(i*1000+j)*123}元，逾期交货每日按千分之零点五计付违约金。")
    p = out / f"00{i}-案卷材料{i}.docx"
    doc.save(p)
    inputs.append(p)

wb_in = openpyxl.Workbook()
ws_in = wb_in.active
ws_in.title = "付款流水"
ws_in.append(["期次", "应付金额", "实付金额"])
for r in range(2, 52):
    ws_in.append([f"第{r-1}期", 100000 + r * 500, 95000 + r * 400])
p_in_xlsx = out / "005-付款明细表.xlsx"
wb_in.save(p_in_xlsx)
inputs.append(p_in_xlsx)

# 2) 参考成品 xlsx (含真实 SUM 公式)
def make_xlsx(path, val, use_formula=True, err_formula=False):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "损益测算"
    ws["A1"] = "项目"
    ws["B1"] = "金额"
    ws["A2"] = "本金"
    ws["B2"] = val
    ws["A3"] = "违约金"
    ws["B3"] = 50000
    ws["A4"] = "合计"
    if err_formula:
        ws["B4"] = "=B2/0"
    elif use_formula:
        ws["B4"] = "=SUM(B2:B3)"
    else:
        ws["B4"] = val + 50000
    wb.save(path)

ref_xlsx = out / "ref.xlsx"
make_xlsx(ref_xlsx, 1000000, use_formula=True)

neg_xlsx = out / "neg.xlsx"
make_xlsx(neg_xlsx, 880000, use_formula=True)

no_formula_xlsx = out / "no_formula.xlsx"
make_xlsx(no_formula_xlsx, 1000000, use_formula=False)

missing_cache_xlsx = out / "missing_cache.xlsx"
make_xlsx(missing_cache_xlsx, 999000, use_formula=True)

err_xlsx = out / "err_formula.xlsx"
make_xlsx(err_xlsx, 1000000, use_formula=True, err_formula=True)

oc_xlsx = out / "contract_tpl.xlsx"
make_xlsx(oc_xlsx, 0, use_formula=True)

doc_ref = Document()
doc_ref.add_heading("专项法律核查意见书", level=1)
doc_ref.add_paragraph("本金与违约金核算结论详见测算表。")
ref_docx = out / "ref_memo.docx"
doc_ref.save(ref_docx)
`;
    const pyRes = await runSubprocessCmd('python3', ['-B', '-c', pyScript], { timeoutMs: 60_000 });
    if (pyRes.status !== 0) {
      throw new Error(`构造测试 Office 样本失败: ${pyRes.stderr || pyRes.stdout}`);
    }

    // 用 office_lint.py --write-cache --scrub-docprops 给合法样例写入 <v> 缓存（保留 missing_cache.xlsx 与 err_formula.xlsx 故意不写/保留错态）
    const lintWrite = await runSubprocessCmd(
      'python3',
      [
        '-B',
        BAIDU_ALE_OFFICE_LINT_PATH,
        '--write-cache',
        '--scrub-docprops',
        join(workDir, 'ref.xlsx'),
        join(workDir, 'neg.xlsx'),
        join(workDir, 'contract_tpl.xlsx'),
        join(workDir, 'ref_memo.docx'),
      ],
      { timeoutMs: 60_000 },
    );
    if (lintWrite.status !== 0) {
      throw new Error(`office_lint --write-cache 失败: ${lintWrite.stderr || lintWrite.stdout}`);
    }

    const inputNames = [
      '001-案卷材料1.docx',
      '002-案卷材料2.docx',
      '003-案卷材料3.docx',
      '004-案卷材料4.docx',
      '005-付款明细表.xlsx',
    ];
    const inputFiles = await Promise.all(
      inputNames.map(async (name) => {
        const bytes = await readFile(join(workDir, name));
        return { name, bytes, sha256: sha256Hex(bytes) };
      }),
    );

    const readB64 = async (name: string) => (await readFile(join(workDir, name))).toString('base64');

    cachedFixtures = {
      inputFiles,
      refXlsxB64: await readB64('ref.xlsx'),
      refDocxB64: await readB64('ref_memo.docx'),
      negXlsxB64: await readB64('neg.xlsx'),
      noFormulaXlsxB64: await readB64('no_formula.xlsx'),
      missingCacheXlsxB64: await readB64('missing_cache.xlsx'),
      errorFormulaXlsxB64: await readB64('err_formula.xlsx'),
      ocXlsxB64: await readB64('contract_tpl.xlsx'),
    };
    return cachedFixtures;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function makeValidRubrics(count = 15): Array<{
  id: string;
  desc: string;
  weight: number;
  is_core: boolean;
}> {
  // 生成 count 个权重均在 [2..10] 且总和精确为 100 的考点评判点
  // 15 项：前 5 项为 10 分 (50分，<=5 核心项)，后 10 项为 5 分 (50分) => 合计 100 分
  const items: Array<{ id: string; desc: string; weight: number; is_core: boolean }> = [];
  for (let i = 1; i <= count; i++) {
    const w = count === 15 ? (i <= 5 ? 10 : 5) : 10;
    items.push({
      id: `R${String(i).padStart(2, '0')}`,
      desc: `【核验条款${i}】核查 output/损益测算表.xlsx 与 法律核查意见书.docx 中第 ${i} 项口径符合合同约定；达标则得${w}分，否则0分。`,
      weight: w,
      is_core: i <= 4,
    });
  }
  return items;
}

function makeValidPackageAndDraft(fixtures: TestOfficeFixtures, overrides: Partial<BaiduAlePackageV1> = {}) {
  const basePkg: BaiduAlePackageV1 = {
    schema_version: 'baidu_ale_10566_v1',
    task_id: 'BAIDU-10566-TEST-01',
    basic_info: {
      l1: '法律',
      l2: '诉讼支持与证据开示',
      title: '涉案设备款违约金穿透核查',
    },
    prompt: '请审阅 input/environment/ 内全套合同与付款流水，编制设备款及逾期违约金穿透测算表与专项法律意见书并保存至 output/ 目录。',
    input_manifest: fixtures.inputFiles.map((f, idx) => ({
      filename: f.name,
      sha256: f.sha256,
      summary: `第 ${idx + 1} 份涉案材料（${f.name}）。`,
    })),
    software_env: {
      os: 'Ubuntu 22.04 LTS / macOS ARM64',
      software_version: 'Python 3.11 + openpyxl 3.1 + python-docx 1.1',
      license: 'Open Source MIT/BSD',
      entry_point: '无头工作区目录 input/environment/，交付输出写入 output/',
      compute: 'CPU 4 vCPU, RAM 8 GB, 无需 GPU',
      time_limit: '建议单轮 45 分钟以内完成全部核查与交付',
    },
    output_contract: {
      text: '请在 output/ 下输出 `损益测算表.xlsx` 与 `法律核查意见书.docx` 两份文件。',
      files: [
        {
          path: 'input/constraint/测算表模板.xlsx',
          content_base64: fixtures.ocXlsxB64,
        },
      ],
    },
    reference_files: [
      { path: 'output/损益测算表.xlsx', content_base64: fixtures.refXlsxB64 },
      { path: 'output/法律核查意见书.docx', content_base64: fixtures.refDocxB64 },
    ],
    neg_fixture: {
      description: '负样例错误地扣除了第 3 期未签收货物本金 120,000 元，并沿用公式计算违约金。',
      expected_score_range: '20%–90%',
      files: [{ path: 'output/损益测算表.xlsx', content_base64: fixtures.negXlsxB64 }],
    },
    rubrics: makeValidRubrics(15),
    ...overrides,
  };

  const draft = {
    question_version: 'qv-test-1',
    rubric_version: 'rv-test-1',
    task_name: basePkg.basic_info.title,
    task_type: '法律',
    question: basePkg.prompt,
    rubric: basePkg.rubrics.map((r) => ({
      id: r.id,
      criterion: r.desc,
      max_score: r.weight,
    })),
    answer_approach: [
      '本题通过四维卷宗冲突核查违约金起算日与基数。',
      `<<<${BAIDU_ALE_PACKAGE_TAG}`,
      JSON.stringify(basePkg),
      `${BAIDU_ALE_PACKAGE_TAG}>>>`,
    ].join('\n'),
  };

  const attachments = [
    {
      id: 'att-pack-1',
      name: 'test-materials',
      original_files: fixtures.inputFiles.map((f) => ({
        name: f.name,
        sha256: f.sha256,
        content_base64: f.bytes.toString('base64'),
      })),
    },
  ];

  return { pkg: basePkg, draft, attachments };
}

describe('百度一言 ID 10566（百度ALE多行业）项目笼确定性门禁与端到端流程', () => {
  test('12×41 官方枚举完整性与精确URL/防误触常量校验', async () => {
    const l1Keys = Object.keys(BAIDU_ALE_TASK_TREE);
    const l2Total = l1Keys.reduce((s, k) => s + BAIDU_ALE_TASK_TREE[k].length, 0);
    expect(l1Keys.length).toBe(12);
    expect(l2Total).toBe(41);
    expect(readConfig()).toBeNull();
    const probe = await runSubprocessCmd('python3', ['-B', '-c', 'print(98765)']);
    expect(probe.stdout.trim()).toBe('98765');

    const detailUrl = buildBaiduQuestionDetailUrl({ questionId: '7678301' });
    expect(detailUrl).toBe(
      'https://wenxinexpert.baidu.com/questionDetail?behavior=indicia&type=marked&question_id=7678301&batch_id=22878&flow_id=442846&project_id=10566&task_id=161669&mark_type=1',
    );
    expect(buildBaiduAnswerGuideUrl()).toBe(
      'https://wenxinexpert.baidu.com/mark/answerGuide?question_id=7678301&task_id=161669&flow_id=442846&project_id=10566&batch_id=22878&mark_type=1',
    );

    const mapWorkDir = await mkdtemp(join(tmpdir(), 'baidu-ale-map-names-'));
    try {
      const attMd = join(mapWorkDir, 'attachment-1.md');
      await writeFile(
        attMd,
        [
          '【第 1 页】',
          '强制执行申请书',
          '申请人：甲公司',
          '',
          '---',
          '',
          '# 营业执照',
          '【第 22 页】',
          '统一社会信用代码：91xxx',
          '',
          '---',
          '',
          '【第 24 页】',
          '法定代表人/负责人身份证明书',
          '兹有朱某某...',
        ].join('\n'),
        'utf8',
      );
      const mapScript = join(import.meta.dir, '../skills/legal/assets/map_attachment_names.py');
      const mapRes = await runSubprocessCmd('python3', [
        '-B',
        mapScript,
        '--scope',
        join(mapWorkDir, 'nonexistent-scope.json'),
        attMd,
        '--json',
      ]);
      expect(mapRes.status).toBe(0);
      const parsedMap = JSON.parse(mapRes.stdout);
      expect(parsedMap.files.map((f: any) => f.docx_filename)).toEqual([
        '001-强制执行申请书.docx',
        '002-营业执照.docx',
        '003-法定代表人_负责人身份证明书.docx',
      ]);
    } finally {
      await rm(mapWorkDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test('CHK-01 拦截：暂不收集目录、超20字标题、非2..10整数权重/和!=100/核心>5', async () => {
    const fixtures = await buildRealOfficeFixtures();
    const outDir = await mkdtemp(join(tmpdir(), 'baidu-ale-chk01-'));
    try {
      // 1) 暂不收集目录
      const s1 = makeValidPackageAndDraft(fixtures, {
        basic_info: { l1: '健康与医学', l2: '公共卫生与流行病学', title: '测试标题' },
      });
      await expect(
        assembleAndVerifyBaiduAlePackage({
          draft: s1.draft,
          attachments: s1.attachments,
          outputParentDir: outDir,
        }),
      ).rejects.toThrow('暂不收集');

      // 2) 超 20 字标题
      const s2 = makeValidPackageAndDraft(fixtures, {
        basic_info: {
          l1: '法律',
          l2: '诉讼支持与证据开示',
          title: '这是一个肯定超过二十个汉字上限的超长测试题目名称验证',
        },
      });
      await expect(
        assembleAndVerifyBaiduAlePackage({
          draft: s2.draft,
          attachments: s2.attachments,
          outputParentDir: outDir,
        }),
      ).rejects.toThrow('20 字');

      // 3) 权重超范围 (11分) 或小数 或 和 != 100
      const badRubrics = makeValidRubrics(15);
      badRubrics[0]!.weight = 11;
      badRubrics[1]!.weight = 9;
      const s3 = makeValidPackageAndDraft(fixtures, { rubrics: badRubrics });
      await expect(
        assembleAndVerifyBaiduAlePackage({
          draft: s3.draft,
          attachments: s3.attachments,
          outputParentDir: outDir,
        }),
      ).rejects.toThrow('2..10');

      // 4) 核心项 > 5
      const tooManyCores = makeValidRubrics(15).map((r, i) => ({ ...r, is_core: i < 6 }));
      const s4 = makeValidPackageAndDraft(fixtures, { rubrics: tooManyCores });
      await expect(
        assembleAndVerifyBaiduAlePackage({
          draft: s4.draft,
          attachments: s4.attachments,
          outputParentDir: outDir,
        }),
      ).rejects.toThrow('核心项');
    } finally {
      await rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test('CHK-03 / CHK-05 / CHK-06 物理拦截：<5件/<100KB、SHA-256重复、无公式与缺<v>缓存/.xlsx报错', async () => {
    const fixtures = await buildRealOfficeFixtures();
    const outDir = await mkdtemp(join(tmpdir(), 'baidu-ale-phys-'));
    try {
      // 1) 不足 5 份输入
      const base = makeValidPackageAndDraft(fixtures);
      await expect(
        assembleAndVerifyBaiduAlePackage({
          draft: base.draft,
          attachments: [
            {
              id: 'short',
              name: 'short',
              original_files: base.attachments[0]!.original_files!.slice(0, 4),
            },
          ],
          outputParentDir: outDir,
        }),
      ).rejects.toThrow('不足 5 个');

      // 2) 不足 100KB（即使 5 份纯小 txt，也同时命中 <100KB 与非纯文本门禁）
      const smallFiles = Array.from({ length: 5 }, (_, idx) => {
        const b = Buffer.from(`small text ${idx}`, 'utf8');
        return { name: `doc_${idx}.txt`, sha256: sha256Hex(b), content_base64: b.toString('base64') };
      });
      const smallPkg = makeValidPackageAndDraft(fixtures, {
        input_manifest: smallFiles.map((f) => ({ filename: f.name, sha256: f.sha256, summary: '说明' })),
      });
      await expect(
        assembleAndVerifyBaiduAlePackage({
          draft: smallPkg.draft,
          attachments: [{ id: 'sm', name: 'sm', original_files: smallFiles }],
          outputParentDir: outDir,
        }),
      ).rejects.toThrow('100KB');

      // 3) SHA-256 重复拦截 (neg 与 ref 字节一致)
      const dupPkg = makeValidPackageAndDraft(fixtures, {
        neg_fixture: {
          description: '重复引用相同成品测试',
          files: [{ path: 'output/损益测算表.xlsx', content_base64: fixtures.refXlsxB64 }],
        },
      });
      await expect(
        assembleAndVerifyBaiduAlePackage({
          draft: dupPkg.draft,
          attachments: dupPkg.attachments,
          outputParentDir: outDir,
        }),
      ).rejects.toThrow('SHA-256 重复');

      // 4) 0 活公式拦截
      const noFormulaPkg = makeValidPackageAndDraft(fixtures, {
        reference_files: [{ path: 'output/损益测算表.xlsx', content_base64: fixtures.noFormulaXlsxB64 }],
      });
      await expect(
        assembleAndVerifyBaiduAlePackage({
          draft: noFormulaPkg.draft,
          attachments: noFormulaPkg.attachments,
          outputParentDir: outDir,
        }),
      ).rejects.toThrow('0 formula cells');

      // 5) 缺少 <v> 缓存拦截
      const noCachePkg = makeValidPackageAndDraft(fixtures, {
        reference_files: [{ path: 'output/损益测算表.xlsx', content_base64: fixtures.missingCacheXlsxB64 }],
      });
      await expect(
        assembleAndVerifyBaiduAlePackage({
          draft: noCachePkg.draft,
          attachments: noCachePkg.attachments,
          outputParentDir: outDir,
        }),
      ).rejects.toThrow('<v>');

      // 6) 公式错误 #DIV/0! 拦截
      const errPkg = makeValidPackageAndDraft(fixtures, {
        reference_files: [{ path: 'output/损益测算表.xlsx', content_base64: fixtures.errorFormulaXlsxB64 }],
      });
      await expect(
        assembleAndVerifyBaiduAlePackage({
          draft: errPkg.draft,
          attachments: errPkg.attachments,
          outputParentDir: outDir,
        }),
      ).rejects.toThrow('formula errors');
    } finally {
      await rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test('无盲测交付：deliverFromWorkbench 生成 package_verified_only（不伪造轨迹）并通过 dry-run', async () => {
    const fixtures = await buildRealOfficeFixtures();
    const outDir = await mkdtemp(join(tmpdir(), 'baidu-ale-deliv-only-'));
    try {
      const { draft, attachments } = makeValidPackageAndDraft(fixtures);
      const res = await deliverFromWorkbench(
        {
          workflow_id: '11111111-1111-4111-8111-111111111111',
          project_id: '22222222-2222-4222-8222-222222222222',
          title: '首题测试',
          parent_name: '百度ALE多行业',
          phase_name: '第一期',
          source_key: null,
          question_version: 'qv-test-1',
          rubric_version: 'rv-test-1',
          source_digest: 'digest-1234',
          question: draft,
          attachments,
        },
        outDir,
      );

      expect(res.packageMode).toBe('package_verified_only');
      expect(existsSync(join(res.taskDir, '组件9_盲测状态说明.md'))).toBe(true);
      expect(existsSync(join(res.taskDir, '组件9_模型盲测轨迹与跑分包.zip'))).toBe(false);
      expect(existsSync(join(outDir, 'delivery-package.json'))).toBe(true);
      expect(existsSync(res.zipPath)).toBe(true);

      const dry = await runBaiduUploadDryRun(res.manifestPath);
      expect(dry.verified).toBe(true);
      expect(dry.has_component9_blind_eval).toBe(false);
      expect(dry.input_count).toBe(5);
      expect(dry.input_total_bytes).toBeGreaterThanOrEqual(100 * 1024);
      expect(dry.rubric_count).toBe(15);
      expect(dry.rubric_total_weight).toBe(100);
    } finally {
      await rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test('完整闭环：blind-eval 零剧透隔离 + archive 版本核对 + full_with_blind_eval 交付 + dry-run', async () => {
    const fixtures = await buildRealOfficeFixtures();
    const rootDir = await mkdtemp(join(tmpdir(), 'baidu-ale-e2e-'));
    const pkgOutDir = join(rootDir, 'pkg');
    const storageRoot = join(rootDir, 'storage');
    const archiveParentDir = join(rootDir, 'archive_out');

    try {
      const { draft, attachments } = makeValidPackageAndDraft(fixtures);
      const assembled = await assembleAndVerifyBaiduAlePackage({
        draft,
        attachments,
        outputParentDir: pkgOutDir,
        placeUnderTaskIdSubdir: false,
      });

      const draftPath = join(rootDir, 'draft.json');
      await writeFile(draftPath, JSON.stringify(draft), 'utf8');

      // 受控 Mock AgentAdapter：验证盲测阶段工作区物理屏蔽参考产物/负样例/考点清单，并模拟真实三路裁判分数
      const observedBlindMounts: string[] = [];
      const mockAdapter: AgentAdapter<any> = async (task) => {
        if (task.task_type === 'baidu_ale_blind_rollout') {
          const wsEntries = task.working_directory ? [] : [];
          for (const m of task.mounts ?? []) {
            observedBlindMounts.push(m.source);
          }
          // 确认 outputDst 可写，写入一份盲测交付产物
          const outFile = join(task.output_directory!, '损益测算表.xlsx');
          await writeFile(outFile, Buffer.from(fixtures.negXlsxB64));
          return {
            result: { output_dir: task.output_directory!, last_message: 'completed', files: [] },
            session_id: 'mock-solver-sess',
            usage: {},
            diagnostic_path: task.directory,
            duration_ms: 1200,
            provider: task.provider || 'codex',
            model: task.model,
            telemetry: {
              termination_status: 'completed',
              exit_code: 0,
              timed_out: false,
              model_turns: 4,
              tool_calls: 7,
              input_tokens: 12000,
              cached_input_tokens: 4000,
              uncached_input_tokens: 8000,
              output_tokens: 1500,
              reasoning_output_tokens: 600,
              total_tokens: 13500,
              model_context_window: 200000,
              effective_compaction_window: 180000,
              peak_call_input_tokens: 9000,
              resume_count: 0,
              normalized_trajectory_jsonl: '{"type":"turn","idx":1}\n',
            },
          };
        }

        // 三路独立裁判（根据 role 模拟客观二元判分）
        const rubrics = makeValidRubrics(15);
        const passLimit =
          task.task_type === 'baidu_ale_grade_reference_files'
            ? 15 // 100分
            : task.task_type === 'baidu_ale_grade_neg_fixture'
              ? 8 // R01-R05(50) + R06-R08(15) = 65分 (在 20%..90%)
              : 4; // blind_solver: R01-R04(40分 < 60%，且 4/4 核心虽全过但总分 < 80%)

        return {
          result: {
            items: rubrics.map((r, idx) => ({
              id: r.id,
              passed: idx < passLimit,
              observed: idx < passLimit ? '数值吻合' : '缺少/偏差项',
              rationale: idx < passLimit ? '满足要求' : '未满足条件',
            })),
          },
          session_id: `mock-grade-${task.task_type}`,
          usage: {},
          diagnostic_path: task.directory,
          duration_ms: 300,
          provider: task.provider || 'codex',
          model: task.model,
        };
      };

      const wfId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const evalReport = await runBaiduAleBlindEval({
        fromPackageDir: assembled.taskDir,
        draftPath,
        storageRoot: join(storageRoot, wfId, 'custom-steps', '百度ALE多行业', 'staged'),
        sourceDigest: 'digest-abc',
        agentAdapter: mockAdapter,
      });

      expect(evalReport.passed).toBe(true);
      expect(evalReport.solver).toMatchObject({ model: 'gpt-6.3-astra', effort: 'medium' });
      expect(evalReport.grader).toMatchObject({ model: 'gpt-6.3-astra', effort: 'medium' });
      expect(evalReport.scores.reference_files.score_100).toBe(100);
      expect(evalReport.scores.neg_fixture.score_100).toBe(65);
      expect(evalReport.scores.blind_solver.score_100).toBe(40);
      expect(evalReport.gates.blind_below_60).toBe(true);
      expect(evalReport.gates.blind_not_core_all_pass_ge_80).toBe(true);
      expect(existsSync(evalReport.component9_zip_path)).toBe(true);
      expect(observedBlindMounts.some((m) => m.includes('组件6_参考产物') || m.includes('组件7_错误产物负样例'))).toBe(
        false,
      );

      // 测试 archive.prepare() 在版本号匹配时绑定组件 9，在不匹配时拒绝绑定陈旧盲测
      const matContent = '涉案合同冻结正文快照';
      const matSha = sha256Hex(matContent);
      const matId = '11111111-2222-4333-8444-555555555555';
      const draftWithFrozenAtt = { ...draft, attachment_ids: [matId] };
      const baseInput = {
        workflow_id: wfId,
        project_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        title: draft.task_name,
        parent_name: '百度ALE多行业',
        phase_name: '第一期',
        source_key: null,
        question_version: 'qv-test-1',
        rubric_version: 'rv-test-1',
        source_digest: 'digest-abc',
        question: draftWithFrozenAtt,
        attachments: [],
      };
      const context = {
        pool: {
          query: async (sql: string) => {
            if (sql.includes('FROM ai_distill.artifacts')) {
              return {
                rows: [{ id: matId, storage_path: 'mat1.md', sha256: matSha, content: matContent }],
              };
            }
            return { rows: [] };
          },
        } as any,
        workflowId: wfId,
        storageRoot,
        frozen: {
          materials: [{ id: matId, sha256: matSha }],
        },
      };

      const stalePrepared = await prepare(
        { ...baseInput, question_version: 'qv-newer-2' },
        context,
      );
      expect(stalePrepared.baidu_ale_staged).toBeUndefined();

      const validPrepared = await prepare(baseInput, context);
      expect(baseInput.attachments.length).toBe(1);
      expect(baseInput.baidu_ale_staged?.has_component9_zip).toBe(true);
      expect(validPrepared.attachments.length).toBe(1);
      expect(validPrepared.baidu_ale_staged?.has_component9_zip).toBe(true);
      expect(validPrepared.baidu_ale_staged?.blind_passed).toBe(true);

      const finalDeliv = await deliverFromWorkbench(
        { ...validPrepared, attachments },
        archiveParentDir,
      );
      expect(finalDeliv.packageMode).toBe('full_with_blind_eval');
      expect(existsSync(join(finalDeliv.taskDir, '组件9_模型盲测轨迹与跑分包.zip'))).toBe(true);

      const pkgManifest = JSON.parse(await readFile(join(archiveParentDir, 'delivery-package.json'), 'utf8'));
      expect(pkgManifest.effective_tier).toBe('full_with_blind_eval');

      const dry = await runBaiduUploadDryRun(finalDeliv.manifestPath);
      expect(dry.verified).toBe(true);
      expect(dry.has_component9_blind_eval).toBe(true);

      // 反向门禁验证：盲测 >= 60% 或 全核心通过且>=80% 或 负样例超界 必须 fail
      const failAdapter: AgentAdapter<any> = async (task) => {
        if (task.task_type === 'baidu_ale_blind_rollout') {
          return mockAdapter(task);
        }
        const rubrics = makeValidRubrics(15);
        // blind_solver 得 80 分 (R01..R11 = 80分) 且全核心项通过 -> 触发两条 fail!
        const passLimit =
          task.task_type === 'baidu_ale_grade_reference_files'
            ? 15
            : task.task_type === 'baidu_ale_grade_neg_fixture'
              ? 15 // 100分 > 90% -> 也超负样例上限!
              : 11; // 80分 >= 60% & 全核心通过
        return {
          result: {
            items: rubrics.map((r, idx) => ({
              id: r.id,
              passed: idx < passLimit,
              observed: 'mock',
              rationale: 'mock',
            })),
          },
          session_id: 'mock-fail-sess',
          usage: {},
          diagnostic_path: task.directory,
          duration_ms: 100,
          provider: 'codex',
          model: task.model,
        };
      };

      const failReport = await runBaiduAleBlindEval({
        fromPackageDir: assembled.taskDir,
        draftPath,
        storageRoot: join(rootDir, 'storage_fail', wfId, 'custom-steps', '百度ALE多行业', 'staged'),
        forceFresh: true,
        agentAdapter: failAdapter,
      });
      expect(failReport.passed).toBe(false);
      expect(failReport.gates.blind_below_60).toBe(false);
      expect(failReport.gates.blind_not_core_all_pass_ge_80).toBe(false);
      expect(failReport.gates.neg_in_20_to_90).toBe(false);
    } finally {
      await rm(rootDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test('buildRubricChecklistXlsx 写出按列名映射的非空考点行与权重总和 100', async () => {
    const rubrics = makeValidRubrics(15);
    const pkg = {
      schema_version: 'baidu_ale_package_v1',
      rubrics,
    } as BaiduAlePackageV1;
    const bytes = buildRubricChecklistXlsx(pkg);
    const workDir = await mkdtemp(join(tmpdir(), 'baidu-ale-checklist-'));
    try {
      const xlsxPath = join(workDir, '考点清单核对表.xlsx');
      await writeFile(xlsxPath, bytes);
      const res = await runSubprocessCmd('python3', [
        '-B',
        '-c',
        [
          'import json, sys, openpyxl',
          'wb = openpyxl.load_workbook(sys.argv[1], data_only=False)',
          'ws = wb["考点清单核对表"]',
          'rows = [[ws.cell(r, c).value for c in range(1, ws.max_column + 1)] for r in range(1, ws.max_row + 1)]',
          'print(json.dumps(rows, ensure_ascii=False))',
        ].join('\n'),
        xlsxPath,
      ]);
      expect(res.status).toBe(0);
      const rows = JSON.parse(res.stdout) as unknown[][];
      expect(rows.length).toBe(rubrics.length + 1);
      expect(rows[0]).toEqual(['编号', '是否核心项', '权重(%)', '考点描述（自足二元标准）', '容差说明', '依据与核验坐标']);
      let weightSum = 0;
      for (let i = 0; i < rubrics.length; i++) {
        const row = rows[i + 1]!;
        const r = rubrics[i]!;
        expect(row[0]).toBe(r.id);
        expect(row[1]).toBe(r.is_core ? '是（核心项）' : '否');
        expect(Number(row[2])).toBe(Number(r.weight));
        expect(String(row[3] ?? '').trim()).toBe(r.desc.trim());
        expect(String(row[3] ?? '').length).toBeGreaterThan(0);
        weightSum += Number(row[2]);
      }
      expect(weightSum).toBe(100);
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
