/**
 * 被测对象与边界：验证 `contracts.ts`、`verify-package.ts`、`delivery.ts`、`upload-baidu.ts`（`dry-run`）
 * 与 `skill/assets/map_attachment_names.py` 的全部确定性约束，包含官方 22×20 枚举、一句话概括 <=20 字、
 * Prompt 去除空白 >=300 字、工作环境 >=10 份实体文件、ZIP testzip 完整性、参考文件禁 `.zip` 与
 * SHA-256 零重合、`office_lint.py` 活公式缓存写入与报错拦截、10..20 条要点 1..20 权重总和 === 100，
 * 以及 `<task_id>.zip` + `delivery-package.json` 端到端产出。仅使用临时样例构造测试，不访问生产库或网络。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'bun:test';
import { buildDocx } from '../../../server/document-generation/docx';
import { buildXlsx } from '../../../server/document-generation/xlsx';
import {
  BAIDU_LEGAL_KW_DOMAINS,
  BAIDU_LEGAL_KW_INDUSTRIES,
  BAIDU_PACKAGE_END_DELIMITER,
  BAIDU_PACKAGE_START_DELIMITER,
  extractBaiduLegalKwPackage,
  validateBaiduLegalKwPackageContract,
  type BaiduLegalKwAnswerPoint,
  type BaiduLegalKwAuthorPackage,
} from './contracts';
import { deliverFromWorkbench } from './delivery';
import { buildAnswerGuideUrl, buildQuestionDetailUrl, runUploadCli } from './upload-baidu';
import { materializeAndVerifyTaskPackage } from './verify-package';

function makeValidPrompt(minNonWs = 320): string {
  const base =
    '我是拟收购方星海资本的法务总监。公司定于2026年12月20日召开投决会审议标的公司宏泰新材料科技有限公司百分之六十股权收购交易，现委托你作为买方专项尽调主办律师，面向由财务顾问与投委会非法律委员组成的决策小组撰写一份可独立签发的专项法律核查意见及配套出资核算底稿。工作目录内已完整归档标的公司自2016年1月1日设立至交割基准日2026年11月30日期间的全部工商登记档案、股东会决议、增资协议、银行回单与涉诉文书。所有涉及资金占用费的计算均统一按每年三百六十五天单利折算，小数点后保留两位，若未备案股东协议与经主管机关登记的章程发生抵触则一律以工商登记版本为准。请在交付目录内出具正式中文法律核查意见书并在正文首页注明律师工作底稿保密声明及文末签署正式落款日期，同时提交可联动验算的电子表格工作底稿。';
  return base.replace(/\s+/g, '').length >= minNonWs ? base : `${base}${'核查细节补充条款。'.repeat(10)}`;
}

function makeValidAnswerPoints(overrides?: Partial<BaiduLegalKwAnswerPoint>[]): BaiduLegalKwAnswerPoint[] {
  const base: BaiduLegalKwAnswerPoint[] = [
    {
      type: '答复的核心依据',
      content: '首次实缴出资额及股权登记时间以《001-设立登记审核表.docx》第2节与银行进账单为准。',
      weight: 10,
    },
    {
      type: '答复的核心依据',
      content: '后续增资认缴与实缴比例变动依据《004-第二次股东会决议.docx》第1-3条。',
      weight: 10,
    },
    { type: '必须算出/查出', content: '全部历史累计实缴总额为1200.00万元，认缴缺口为300.00万元（±0.01万元）。', weight: 15 },
    { type: '必须算出/查出', content: '按365天单利折算截至2026年11月30日资金占用费为82.19万元。', weight: 10 },
    { type: '必须覆盖', content: '揭示未备案抽屉协议与工商登记章程冲突的对外效力边界及对控制权稳定性影响。', weight: 10 },
    { type: '必须覆盖', content: '识别自然人股东未履行配偶同意及优先购买权放弃书面手续带来的交割先决条件风险。', weight: 10 },
    { type: '必须覆盖', content: 'Word文书正文首页需明示保密声明并附正式签发落款，与题面要求完全匹配。', weight: 5 },
    { type: '易犯的错法', content: '切勿错误按360天计息或按复利累计计算历史逾期资金占用利息。', weight: 10 },
    { type: '易犯的错法', content: '禁止使用未经登记的2021年私下备忘录直接否定工商内档持股比例。', weight: 10 },
    { type: '易犯的错法', content: '不可遗漏2024年定向减资未在四十五日内通知债权人的程序瑕疵责任。', weight: 10 },
  ];
  if (overrides?.length) {
    return base.map((item, idx) => ({ ...item, ...(overrides[idx] ?? {}) }));
  }
  return base;
}

function makeAttachments(count = 10) {
  return [
    {
      id: 'att-sample-1',
      prepared_documents: Array.from({ length: count }, (_, i) => ({
        id: `doc-${i + 1}`,
        title: `宏泰公司卷宗文件_${i + 1}`,
        text: `这是第 ${i + 1} 份真实业务档案正文，记录了202${i % 6}年度企业合规与出资核查相关核心事实。`,
      })),
    },
  ];
}

async function buildHealthyAuthorPackage(): Promise<BaiduLegalKwAuthorPackage> {
  const docxBytes = await buildDocx(
    '# 【机密｜律师工作成果】专项法律核查意见书\n\n本意见书面向买方投委会提交，核查期间为2016年1月1日至2026年11月30日。',
    { pagination: 'flow' },
  );
  const xlsxBytes = buildXlsx([
    {
      name: '出资核查底稿',
      columns: ['项目', '认缴金额', '实缴金额', '出资缺口公式'],
      rows: [
        {
          项目: '首次设立出资',
          认缴金额: 1000,
          实缴金额: 800,
          出资缺口公式: { formula: 'B2-C2', cached_value: null },
        },
        {
          项目: '二期增资',
          认缴金额: 500,
          实缴金额: 400,
          出资缺口公式: { formula: 'B3-C3', cached_value: null },
        },
        {
          项目: '合计',
          认缴金额: { formula: 'SUM(B2:B3)', cached_value: null },
          实缴金额: { formula: 'SUM(C2:C3)', cached_value: null },
          出资缺口公式: { formula: 'SUM(D2:D3)', cached_value: null },
        },
      ],
    },
  ]);

  return {
    schema_version: 'baidu_legal_kw.v1',
    meta: {
      domain: '公司与并购',
      domainOther: '',
      position: '交易并购律师',
      industry: '工业与制造业',
      industryOther: '',
      taskType: '标的股权历史沿革出资实缴与控制权稳定性专项核查',
      summary: '目标公司出资瑕疵与确权核查',
    },
    prompt: makeValidPrompt(),
    explanation:
      '截至2026年11月30日，宏泰公司累计实缴1200万元、出资缺口300万元，按365天单利计息82.19万元。同一底层计算错误引起的衍生数值偏差按单一要点只扣一次。',
    attachment_subdirs: {
      '001-宏泰公司卷宗文件_1.docx': '01_工商内档与设立登记',
    },
    reference_files: [
      {
        filename: '专项法律核查意见书.docx',
        encoding: 'base64',
        content_base64: Buffer.from(docxBytes).toString('base64'),
      },
      {
        filename: '历次出资及资金占用核算底稿.xlsx',
        encoding: 'base64',
        content_base64: Buffer.from(xlsxBytes).toString('base64'),
      },
    ],
    answer_points: makeValidAnswerPoints(),
  };
}

describe('百度法律KW 6组件契约与归档自动化', () => {
  it('官方 22 领域 × 20 行业精确枚举及边界校验生效', async () => {
    expect(BAIDU_LEGAL_KW_DOMAINS.length).toBe(23);
    expect(BAIDU_LEGAL_KW_INDUSTRIES.length).toBe(21);

    const pkg = await buildHealthyAuthorPackage();
    expect(() => validateBaiduLegalKwPackageContract(pkg)).not.toThrow();

    // 非法领域
    const badDomain = structuredClone(pkg);
    badDomain.meta.domain = '并购法律';
    expect(() => validateBaiduLegalKwPackageContract(badDomain)).toThrow(/枚举/);

    // 非法行业
    const badIndustry = structuredClone(pkg);
    badIndustry.meta.industry = '纯制造业';
    expect(() => validateBaiduLegalKwPackageContract(badIndustry)).toThrow(/枚举/);

    // 一句话概括超 20 字符
    const longSummary = structuredClone(pkg);
    longSummary.meta.summary = '这是一个超过二十个汉字长度的一句话概括说明内容';
    expect(() => validateBaiduLegalKwPackageContract(longSummary)).toThrow(/summary/);

    // Prompt 去空白后少于 300 字
    const shortPrompt = structuredClone(pkg);
    shortPrompt.prompt = '短题面    带有大量空白。'.repeat(10);
    expect(() => validateBaiduLegalKwPackageContract(shortPrompt)).toThrow(/300/);

    // 参考成品含 .zip 拦截
    const zipRef = structuredClone(pkg);
    zipRef.reference_files.push({
      filename: '非法压缩包.zip',
      encoding: 'base64',
      content_base64: Buffer.from('PK').toString('base64'),
    });
    expect(() => validateBaiduLegalKwPackageContract(zipRef)).toThrow(/\.zip/);
  });

  it('answer_points 条数、四分类、1..20 整数权重及总和=100 严格拦截', async () => {
    const pkg = await buildHealthyAuthorPackage();

    // 少于 10 条
    const tooFew = structuredClone(pkg);
    tooFew.answer_points = tooFew.answer_points.slice(0, 9);
    expect(() => validateBaiduLegalKwPackageContract(tooFew)).toThrow(/10\.\.20/);

    // 超过 20 条
    const tooMany = structuredClone(pkg);
    tooMany.answer_points = Array.from({ length: 21 }, (_, i) => ({
      type: i === 0 ? '答复的核心依据' : '必须覆盖',
      content: `要点 ${i + 1}`,
      weight: i < 16 ? 5 : 4,
    }));
    expect(() => validateBaiduLegalKwPackageContract(tooMany)).toThrow(/10\.\.20/);

    // 缺失「答复的核心依据」
    const noCoreBasis = structuredClone(pkg);
    noCoreBasis.answer_points = noCoreBasis.answer_points.map((pt) => ({
      ...pt,
      type: pt.type === '答复的核心依据' ? '必须覆盖' : pt.type,
    }));
    expect(() => validateBaiduLegalKwPackageContract(noCoreBasis)).toThrow(/答复的核心依据/);

    // 单条权重超过 20 或等于 0
    const weight21 = structuredClone(pkg);
    weight21.answer_points[2]!.weight = 21;
    weight21.answer_points[3]!.weight = 4;
    expect(() => validateBaiduLegalKwPackageContract(weight21)).toThrow(/1\.\.20/);

    // 总和不等于 100
    const sum99 = structuredClone(pkg);
    sum99.answer_points[0]!.weight = 9;
    expect(() => validateBaiduLegalKwPackageContract(sum99)).toThrow(/100/);
  });

  it('工作环境文件少于 10 个或 attachment_subdirs 存在无效键时被明确拦截', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bkw-env-low-'));
    try {
      const pkg = await buildHealthyAuthorPackage();
      await expect(
        materializeAndVerifyTaskPackage({
          outParentDir: tmp,
          taskId: 'low_env_case',
          workflowId: '11111111-1111-1111-1111-111111111111',
          pkg,
          attachments: makeAttachments(9),
        }),
      ).rejects.toThrow(/10/);

      const badSubdirPkg = structuredClone(pkg);
      badSubdirPkg.attachment_subdirs = { '999-不存在的文件.docx': '01_不存在' };
      await expect(
        materializeAndVerifyTaskPackage({
          outParentDir: tmp,
          taskId: 'bad_subdir_case',
          workflowId: '11111111-1111-1111-1111-111111111112',
          pkg: badSubdirPkg,
          attachments: makeAttachments(10),
        }),
      ).rejects.toThrow(/不存在的确定性文书文件名/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Excel 参考件存在除零/公式错误或静态无公式时被 office_lint.py 拦截', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bkw-lint-err-'));
    try {
      const pkgErr = await buildHealthyAuthorPackage();
      const badXlsx = buildXlsx([
        {
          name: '含错误公式表',
          columns: ['A', 'B', '除零结果'],
          rows: [{ A: 100, B: 0, 除零结果: { formula: 'A2/B2', cached_value: null } }],
        },
      ]);
      pkgErr.reference_files[1] = {
        filename: '错漏底稿.xlsx',
        encoding: 'base64',
        content_base64: Buffer.from(badXlsx).toString('base64'),
      };
      await expect(
        materializeAndVerifyTaskPackage({
          outParentDir: tmp,
          taskId: 'bad_formula_case',
          workflowId: '22222222-2222-2222-2222-222222222222',
          pkg: pkgErr,
          attachments: makeAttachments(10),
        }),
      ).rejects.toThrow(/公式计算错误/);

      // 纯静态死数字假 Excel 同样拦截
      const pkgStatic = await buildHealthyAuthorPackage();
      const staticXlsx = buildXlsx([
        {
          name: '假算表',
          columns: ['项目', '数值'],
          rows: [{ 项目: '总额', 数值: 1200 }],
        },
      ]);
      pkgStatic.reference_files[1] = {
        filename: '死数字底稿.xlsx',
        encoding: 'base64',
        content_base64: Buffer.from(staticXlsx).toString('base64'),
      };
      await expect(
        materializeAndVerifyTaskPackage({
          outParentDir: tmp,
          taskId: 'static_xlsx_case',
          workflowId: '33333333-3333-3333-3333-333333333333',
          pkg: pkgStatic,
          attachments: makeAttachments(10),
        }),
      ).rejects.toThrow(/真实动态计算公式/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('map_attachment_names.py 与实际生成的 001-xxx.docx 名称逐字对齐，且全链路打包/dry-run 端到端通过', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bkw-e2e-'));
    try {
      const pkg = await buildHealthyAuthorPackage();
      const serializedApproach = [
        '本题测试全链路交付契约。',
        '',
        BAIDU_PACKAGE_START_DELIMITER,
        JSON.stringify(pkg, null, 2),
        BAIDU_PACKAGE_END_DELIMITER,
      ].join('\n');

      const extracted = extractBaiduLegalKwPackage(serializedApproach);
      expect(extracted.meta.domain).toBe('公司与并购');

      const deliveryOut = await deliverFromWorkbench(
        {
          workflow_id: 'abcdef12-3456-7890-abcd-ef1234567890',
          source_digest: 'a'.repeat(64),
          acceptance: { decision: 'accepted' },
          question: {
            task_name: pkg.meta.summary,
            task_type: pkg.meta.taskType,
            question: pkg.prompt,
            reference_answer: pkg.explanation,
            answer_approach: serializedApproach,
            answer_requirements: { input_mode: 'text', output_mode: 'text', tools: [] },
            rubric: pkg.answer_points.map((p, idx) => ({
              id: `R${String(idx + 1).padStart(2, '0')}`,
              criterion: `[${p.type}] ${p.content}`,
              max_score: p.weight,
            })),
          },
          attachments: makeAttachments(10),
        },
        tmp,
      );

      // 验证全部产物物理存在
      expect(existsSync(deliveryOut.zipPath)).toBe(true);
      expect(existsSync(deliveryOut.deliveryManifestPath)).toBe(true);
      expect(existsSync(join(deliveryOut.taskDir, '组件1_基本信息.json'))).toBe(true);
      expect(existsSync(join(deliveryOut.taskDir, '组件2_Prompt.txt'))).toBe(true);
      expect(existsSync(join(deliveryOut.taskDir, '组件3_任务附件清单.txt'))).toBe(true);
      expect(existsSync(join(deliveryOut.taskDir, '组件4_任务附件环境包.zip'))).toBe(true);
      expect(existsSync(join(deliveryOut.taskDir, '组件5_标准答案说明.txt'))).toBe(true);
      expect(existsSync(join(deliveryOut.taskDir, '组件6_答复要点.json'))).toBe(true);
      expect(existsSync(join(deliveryOut.taskDir, '答复要点核对表.xlsx'))).toBe(true);
      expect(existsSync(join(deliveryOut.taskDir, 'submission_manifest.json'))).toBe(true);
      expect(existsSync(join(deliveryOut.taskDir, '平台填报核对卡.md'))).toBe(true);
      expect(
        existsSync(join(deliveryOut.taskDir, '组件4_任务附件', '01_工商内档与设立登记', '001-宏泰公司卷宗文件_1.docx')),
      ).toBe(true);

      // 校验 map_attachment_names.py 对同源文本的输出与实际 生成 filename 100% 一致
      const syntheticTxt = join(tmp, '附件1.txt');
      const atts = makeAttachments(10)[0]!.prepared_documents;
      const rendered = atts.map((d) => `# ${d.title}\n\n${d.text}`).join('\n\n---\n\n');
      execFileSync(
        'python3',
        [
          '-B',
          '-c',
          'import sys; from pathlib import Path; Path(sys.argv[1]).write_text(sys.argv[2], "utf-8")',
          syntheticTxt,
          rendered,
        ],
      );
      const mapScript = resolve(import.meta.dir, '../skill/assets/map_attachment_names.py');
      const mapJson = JSON.parse(
        execFileSync('python3', ['-B', mapScript, syntheticTxt, '--json'], { encoding: 'utf8' }),
      ) as { count: number; files: Array<{ docx_filename: string }> };
      expect(mapJson.count).toBe(10);
      expect(mapJson.files[0]!.docx_filename).toBe('001-宏泰公司卷宗文件_1.docx');

      // 校验 delivery-package.json 格式正确
      const pkgReceipt = JSON.parse(readFileSync(deliveryOut.deliveryManifestPath, 'utf8')) as {
        artifact_relative_path: string;
        sha256: string;
      };
      expect(pkgReceipt.artifact_relative_path).toBe('baidu_legal_kw_abcdef12.zip');
      expect(pkgReceipt.sha256).toBe(deliveryOut.zipSha256);

      // 校验 upload-baidu.ts 默认 dry-run 模式
      const plan = (await runUploadCli([
        '--manifest',
        deliveryOut.manifestPath,
        '--question-id',
        '7677956',
      ])) as {
        mode: string;
        target_url: string;
        checks_passed: boolean;
        component_4_env_zip: { file_count: number };
        component_6_answer_points: { count: number; weight_sum: number };
      };
      expect(plan.mode).toBe('dry-run');
      expect(plan.target_url).toContain('mark_type=1');
      expect(plan.target_url).toContain('question_id=7677956');
      expect(plan.checks_passed).toBe(true);
      expect(plan.component_4_env_zip.file_count).toBe(10);
      expect(plan.component_6_answer_points.count).toBe(10);
      expect(plan.component_6_answer_points.weight_sum).toBe(100);
      expect(
        buildAnswerGuideUrl({
          questionId: '7677956',
          platformTaskId: '161707',
          flowId: '442920',
          batchId: '22871',
        }),
      ).toContain('/mark/answerGuide?');
      expect(buildQuestionDetailUrl({ questionId: '7677956' })).toContain('mark_type=1');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
