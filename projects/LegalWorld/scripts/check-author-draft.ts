/**
 * 职责：供出题作者沙盒（`--workspace <dir>`）或本地排查（`--draft <result.json>`）只读检查
 * `output/result.json` 的确定性外壳 CLI：校验 JSON 可解析、提取并校验内嵌 `LEGALWORLD_PACKAGE_JSON`、
 * 顶层 `header`、`reference_files` 轻量契约、官方枚举/路径安全/7 维权重和/rubric 总分与对齐。
 * 严格不做任何内容语义、正则或字数质量评判。
 *
 * 关键入口：`bun projects/LegalWorld/scripts/check-author-draft.ts (--workspace <dir> | --draft <result.json>) [--json]`。
 * 副作用：严格只读，不修改任何文件。
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseReferenceFiles } from '../../../shared/reference-files';
import {
  extractLegalWorldPackage,
  validateLegalWorldPackageContract,
  type DraftResultPayload,
} from './contracts';

function parseArgs(argv: string[]): { draftPath: string; json: boolean } {
  let draftPath = '';
  let workspaceDir = '';
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--draft' && argv[i + 1]) {
      draftPath = argv[++i]!;
    } else if (arg === '--workspace' && argv[i + 1]) {
      workspaceDir = argv[++i]!;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`未知或缺少参数: ${arg}`);
    }
  }
  if (!draftPath && workspaceDir) {
    draftPath = join(workspaceDir, 'output', 'result.json');
  }
  if (!draftPath) {
    throw new Error(
      '用法: bun projects/LegalWorld/scripts/check-author-draft.ts (--workspace <dir> | --draft <result.json>) [--json]',
    );
  }
  return { draftPath: resolve(draftPath), json };
}

async function main(): Promise<void> {
  const { draftPath, json } = parseArgs(process.argv.slice(2));
  const rawText = await readFile(draftPath, 'utf8');
  let draft: DraftResultPayload;
  try {
    draft = JSON.parse(rawText) as DraftResultPayload;
  } catch (error) {
    const result = {
      ok: false,
      draft_path: draftPath,
      issues: [{ field: 'result.json', message: `JSON 解析失败: ${error instanceof Error ? error.message : String(error)}` }],
    };
    console.log(json ? JSON.stringify(result, null, 2) : `FAIL: ${result.issues[0]!.message}`);
    process.exitCode = 1;
    return;
  }

  let pkg;
  try {
    pkg = extractLegalWorldPackage(String(draft.answer_approach ?? ''));
  } catch (error) {
    const result = {
      ok: false,
      draft_path: draftPath,
      issues: [{ field: 'answer_approach', message: error instanceof Error ? error.message : String(error) }],
    };
    console.log(json ? JSON.stringify(result, null, 2) : `FAIL: ${result.issues[0]!.message}`);
    process.exitCode = 1;
    return;
  }

  const issues = validateLegalWorldPackageContract(pkg, draft);
  if (!draft.answer_requirements || typeof draft.answer_requirements !== 'object' || Array.isArray(draft.answer_requirements)) {
    issues.push({ field: 'draft.answer_requirements', message: '必须为对象' });
  }
  if (!Array.isArray(draft.reference_files) || draft.reference_files.length === 0) {
    issues.push({
      field: 'draft.reference_files',
      message: '必须至少声明 1 份核心专家交付实件（.docx/.xlsx）',
    });
  } else {
    for (const [ri, rf] of draft.reference_files.entries()) {
      try {
        parseReferenceFiles([rf], String(draft.reference_answer ?? ''));
      } catch (error) {
        issues.push({
          field: `draft.reference_files[${ri}]`,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    try {
      parseReferenceFiles(draft.reference_files, String(draft.reference_answer ?? ''));
    } catch (error) {
      // 仅在单项都通过但存在跨件重名等集合级错误时补记
      if (!issues.some((i) => i.field.startsWith('draft.reference_files['))) {
        issues.push({
          field: 'draft.reference_files',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const ok = issues.length === 0;
  const output = {
    ok,
    draft_path: draftPath,
    case_id: pkg.case_id ?? null,
    domain: pkg.domain ?? null,
    horizon_mode: pkg.horizon_mode ?? null,
    counts: {
      instructions: Array.isArray(pkg.instructions) ? pkg.instructions.length : 0,
      workspace_files: Array.isArray(pkg.workspace_files) ? pkg.workspace_files.length : 0,
      events: Array.isArray(pkg.events) ? pkg.events.length : 0,
      tools: Array.isArray(pkg.tools) ? pkg.tools.length : 0,
      checkpoints: Array.isArray(pkg.checkpoints) ? pkg.checkpoints.length : 0,
      rubric_items: Array.isArray(pkg.rubrics?.items) ? pkg.rubrics.items.length : 0,
      reference_files: Array.isArray(draft.reference_files) ? draft.reference_files.length : 0,
    },
    issues,
  };

  if (json) {
    console.log(JSON.stringify(output, null, 2));
  } else if (ok) {
    console.log(`PASS: ${output.case_id} (${output.domain} / ${output.horizon_mode}) 确定性外壳校验通过`);
  } else {
    console.log(`FAIL: 共 ${issues.length} 项确定性校验问题:`);
    for (const issue of issues) {
      console.log(`  - ${issue.field}: ${issue.message}`);
    }
  }
  if (!ok) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
