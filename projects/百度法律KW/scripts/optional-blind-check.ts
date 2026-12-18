/**
 * 职责：独立可选零记忆盲测辅助工具（对标百度官方四阶质审“强模型 30+ 步 / <60% 得分难度校准”）。
 * 绝不由第 4 步或第 8 步工作流自动调用，仅由人工/维护者在需要提前校准题目难度时按需手动运行。
 *
 * 关键入口：`main()` CLI（支持 `--manifest <submission_manifest.json> [--out <report.json>] [--dry-run] [--model <name>]`）。
 * 副作用：在临时目录构造只含 `Prompt + 组件4_任务附件` 的零泄露净室环境；非 `--dry-run` 时调用本机 `codex exec`。
 */
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { SubmissionManifest } from './contracts';

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith('--')) throw new Error(`未知参数: ${tok}`);
    const key = tok.slice(2);
    if (key === 'dry-run' || key === 'help' || key === 'json') {
      args[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) throw new Error(`参数 --${key} 缺少取值`);
    args[key] = next;
    i += 1;
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.manifest) {
    process.stdout.write(
      [
        '用法: bun projects/百度法律KW/scripts/optional-blind-check.ts --manifest <submission_manifest.json> [--out <report.json>] [--model <model>] [--dry-run] [--json]',
        '说明: 仅复制 Prompt 与工作环境目录，严禁复制参考成品与答复要点，确保真实零记忆盲测。',
        '',
      ].join('\n'),
    );
    return;
  }

  const manifestPath = resolve(String(args.manifest));
  const taskDir = dirname(manifestPath);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as SubmissionManifest;
  const envSrcDir = join(taskDir, manifest.environment_files_dir);

  const cleanroom = await mkdtemp(join(tmpdir(), 'baidu-legal-kw-blind-'));
  try {
    const envDestDir = join(cleanroom, 'workspace');
    const outDestDir = join(cleanroom, 'output');
    await mkdir(envDestDir, { recursive: true, mode: 0o700 });
    await mkdir(outDestDir, { recursive: true, mode: 0o700 });
    await cp(envSrcDir, envDestDir, { recursive: true });

    const blindPrompt = [
      '请完全基于当前 workspace/ 内的真实工作目录文件独立完成以下任务，并将你的全部交付产物保存在 output/ 目录下：',
      '',
      manifest.prompt,
      '',
      '完成后请简短输出你生成的文件列表与核心摘要。',
    ].join('\n');

    await writeFile(join(cleanroom, 'PROMPT.txt'), blindPrompt, { mode: 0o600 });

    if (args['dry-run']) {
      const payload = {
        mode: 'dry-run',
        task_id: manifest.task_id,
        environment_file_count: manifest.environment_file_count,
        cleanroom_kept_until_exit: cleanroom,
        prompt_preview_chars: blindPrompt.length,
        targets_official_threshold: 'GPT-5.6-Sol / Opus 5 得分 < 60% 且有效执行步数 >= 30 步',
      };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return;
    }

    const modelArgs = typeof args.model === 'string' ? ['-m', args.model] : [];
    const startedAt = Date.now();
    const run = spawnSync(
      'codex',
      ['exec', '--sandbox', 'workspace-write', '-C', cleanroom, ...modelArgs, blindPrompt],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
    const report = {
      task_id: manifest.task_id,
      model: args.model ?? 'default',
      exit_code: run.status,
      elapsed_seconds: elapsedSec,
      stdout_tail: (run.stdout ?? '').slice(-4000),
      stderr_tail: (run.stderr ?? '').slice(-2000),
      rubric_to_score_count: manifest.answer_points_count,
      manual_scoring_note:
        '请由独立评审智能体对照 组件6_答复要点.json 与 组件5参考成品 对本轮 blind_output 逐条核分（官方门槛：<60% 且 >=30 步）。',
    };

    if (typeof args.out === 'string') {
      await writeFile(resolve(args.out), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    }
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (run.status !== 0) {
      process.exitCode = run.status ?? 1;
    }
  } finally {
    await rm(cleanroom, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`可选盲测脚本异常: ${(err as Error).message}\n`);
    process.exitCode = 1;
  });
}
