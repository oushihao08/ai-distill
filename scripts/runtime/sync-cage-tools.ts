/**
 * 用途：跨项目零业务规则纯工具（`office_lint.py`、`ooxml_verifier_core.py`）与各项目笼单文件判分底座及多垂类 `skill/assets/`、`skills/<垂类>/assets/` 副本同步/核验 CLI。
 * 运行入口：`bun scripts/runtime/sync-cage-tools.ts [--project <主项目目录名>] [--check] [--json]`
 * 副作用：默认幂等更新存在哈希差异的受管副本（已同步时 0 次写盘）；传 `--check` 时纯只读检查，若存在漂移以退出码 1 报错。
 */
import { syncAllWorkspaceCageTools } from '../../server/project-cage/cage-tools-sync';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  const asJson = args.includes('--json');
  const projIdx = args.indexOf('--project');
  const projectFilter = projIdx >= 0 ? args[projIdx + 1]?.trim() : undefined;
  if (projIdx >= 0 && (!projectFilter || projectFilter.startsWith('--'))) {
    console.error('参数错误：--project 需要指定主项目目录名（如 阿里ALE 或 初牛）');
    process.exit(1);
  }

  const results = await syncAllWorkspaceCageTools({ projectFilter, checkOnly });
  const drifted = results.filter((r) => r.drifted_files.length > 0);

  if (asJson) {
    console.log(JSON.stringify({ check_only: checkOnly, ok: drifted.length === 0, projects: results }, null, 2));
  } else {
    for (const r of results) {
      if (!r.configured) {
        console.log(`[skip] ${r.project_name}: 未配置 scripts/cage-tools.json`);
        continue;
      }
      const modeTag = r.pinned ? 'PINNED' : checkOnly ? 'CHECK' : 'SYNC';
      const detail = checkOnly
        ? r.drifted_files.length
          ? `发现漂移: ${r.drifted_files.join(', ')}`
          : `全部一致 (${r.checked_files.length} 个文件)`
        : r.updated_files.length
          ? `已同步更新: ${r.updated_files.join(', ')}`
          : `无需写入 (${r.checked_files.length} 个文件已一致)`;
      console.log(`[${modeTag}] ${r.project_name}: ${detail}`);
    }
  }

  if (drifted.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[sync-cage-tools] 失败: ${(err as Error).message}`);
  process.exit(1);
});
