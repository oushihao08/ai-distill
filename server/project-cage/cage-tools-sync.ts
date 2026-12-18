/**
 * 职责：跨项目纯工具母版（`office_lint.py`、`ooxml_verifier_core.py`）向各项目笼单文件产物及多垂类 `skill/assets/`、`skills/<垂类>/assets/` 的确定性组装与原子同步器。
 * 主要公开入口：
 * - `assembleSingleFileVerifierBundle()`：将零业务规则 Python 核心与项目笼内专属 Reporter 尾文件拼装为单文件自包含 `.py`（保留 `from __future__ import annotations` 置顶）。
 * - `syncProjectCageTools()`：读取 `projects/<Project>/scripts/cage-tools.json`，支持同步模式与只读 `--check` 对账模式、支持 `pinned: true` 版本冻结、支持多垂类 `skills/<垂类>/assets/` 自动原子分发（同目录 `tmp + rename`），已一致时 0 次磁盘写入。
 * - `syncAllWorkspaceCageTools()`：扫描 `projects/` 下所有声明了 `cage-tools.json` 的主项目笼批量同步或检查。
 * - `ensureCageToolsSyncedForAuthoring()`：供 `server/authoring/jobs.ts` 在 `scanProjectPrompt()` 计算 Skill 指纹前调用；只读文件系统自动安全降级。
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repositoryRoot } from '../paths';

const DEFAULT_PYTHON_CORE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'python');
const sha256Hex = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');

export interface CageToolsManifest {
  schema_version: 'ai_distill.cage_tools.v1';
  /** 设为 true 时冻结当前项目笼内已生成的脚本版本，不再跟随公共核心升级重写（仍核验同项目 assets 副本一致性）。 */
  pinned?: boolean;
  /** 可选：将公共 `office_lint.py` 同步到项目笼内的相对路径（如 `scripts/office_lint.py`）。 */
  shared_office_lint?: string;
  /** Immutable side-by-side release; only listed candidate directories receive it. */
  office_lint_v2?: { sha256: string; skill_directories: string[] };
  /** 可选：将公共 `ooxml_verifier_core.py` 与项目笼内尾文件拼装为单文件判分库并自动同步至各 Skill `assets/`。 */
  verifier_bundle?: {
    tail_path: string;
    output_script_path: string;
    skill_asset_filename?: string;
    extra_asset_paths?: string[];
    banner?: string;
  };
}

export interface CageToolsSyncResult {
  project_root: string;
  project_name: string;
  configured: boolean;
  pinned: boolean;
  checked_files: string[];
  updated_files: string[];
  drifted_files: string[];
}

function isSafeRelativeCagePath(rel: string): boolean {
  if (!rel || isAbsolute(rel) || rel.includes('\\') || /[\x00-\x1f]/.test(rel)) return false;
  const parts = rel.split('/');
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..');
}

async function assertPathInsideCageNoSymlink(projectRootReal: string, relPath: string): Promise<string> {
  if (!isSafeRelativeCagePath(relPath)) {
    throw new Error(`cage-tools 相对路径不安全: ${relPath}`);
  }
  const parts = relPath.split('/');
  let cursor = projectRootReal;
  for (let i = 0; i < parts.length; i++) {
    cursor = join(cursor, parts[i]!);
    const st = await lstat(cursor).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (st?.isSymbolicLink()) {
      throw new Error(`cage-tools 严禁符号链接目标: ${relPath}`);
    }
    if (st && i < parts.length - 1 && !st.isDirectory()) {
      throw new Error(`cage-tools 父路径不是目录: ${relPath}`);
    }
  }
  const resolved = resolve(projectRootReal, relPath);
  const relCheck = relative(projectRootReal, resolved);
  if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${sep}`)) {
    throw new Error(`cage-tools 路径越出项目笼边界: ${relPath}`);
  }
  return resolved;
}

async function atomicWriteIfChanged(
  absPath: string,
  expectedBytes: Uint8Array,
  executable: boolean,
  checkOnly: boolean,
): Promise<'unchanged' | 'updated' | 'drifted'> {
  const expectedSha = sha256Hex(expectedBytes);
  const existingStat = await lstat(absPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (existingStat?.isSymbolicLink()) {
    throw new Error(`目标文件严禁为符号链接: ${absPath}`);
  }
  if (existingStat?.isFile()) {
    const currentSha = sha256Hex(await readFile(absPath));
    if (currentSha === expectedSha) {
      return 'unchanged';
    }
  }
  if (checkOnly) {
    return 'drifted';
  }
  const parentDir = dirname(absPath);
  await mkdir(parentDir, { recursive: true });
  const tmpPath = join(parentDir, `.${basename(absPath)}.${randomUUID()}.tmp`);
  const mode = executable ? 0o755 : 0o644;
  try {
    await writeFile(tmpPath, expectedBytes, { mode });
    await chmod(tmpPath, mode);
    await rename(tmpPath, absPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  return 'updated';
}

/**
 * 将公共零业务规则 `ooxml_verifier_core.py` 与项目专属 `*_tail.py` 确定性组装为单个 `.py` 源码字符串：
 * - 保留 `#!/usr/bin/env python3` 与紧随其后的文档字符串 / `from __future__ import annotations` 合法顺序；
 * - 统一 LF 换行，确保跨平台生成完全一致的 SHA-256。
 */
export function assembleSingleFileVerifierBundle(params: {
  coreSource: string;
  tailSource: string;
  banner?: string;
  tailRelPath: string;
}): string {
  const normCore = params.coreSource.replace(/\r\n/g, '\n').trimEnd();
  const normTail = params.tailSource.replace(/\r\n/g, '\n').trim();
  const futureMarker = 'from __future__ import annotations';
  const futureIdx = normCore.indexOf(futureMarker);
  if (futureIdx < 0) {
    throw new Error('ooxml_verifier_core.py 缺少 from __future__ import annotations 锚点');
  }
  const coreBodyFromFuture = normCore.slice(futureIdx);
  const bannerLines = [
    '#!/usr/bin/env python3',
    '"""',
    `[AUTO-GENERATED FILE — DO NOT EDIT THIS BUNDLE DIRECTLY]`,
    `生成来源：server/project-cage/python/ooxml_verifier_core.py + ${params.tailRelPath}`,
    `同步方式：修改上述源文件后自动同步，或手动运行 bun scripts/runtime/sync-cage-tools.ts`,
    ...(params.banner ? [params.banner.trim()] : []),
    '"""',
  ].join('\n');

  return `${bannerLines}\n${coreBodyFromFuture}\n\n\n${normTail}\n`;
}

async function skillDirReferencesAsset(skillDir: string, assetFilename: string): Promise<boolean> {
  const existingAsset = await lstat(join(skillDir, 'assets', assetFilename)).catch(() => null);
  if (existingAsset) return true;

  const skillMdPath = join(skillDir, 'SKILL.md');
  const mdText = await readFile(skillMdPath, 'utf8').catch(() => '');
  if (mdText.includes(`assets/${assetFilename}`)) return true;

  const refsDir = join(skillDir, 'references');
  const refsStat = await lstat(refsDir).catch(() => null);
  if (refsStat?.isDirectory() && !refsStat.isSymbolicLink()) {
    for (const name of (await readdir(refsDir)) as string[]) {
      if (!name.endsWith('.md')) continue;
      const refText = await readFile(join(refsDir, name), 'utf8').catch(() => '');
      if (refText.includes(`assets/${assetFilename}`)) return true;
    }
  }
  return false;
}

async function collectSkillAssetRelTargets(projectRootReal: string, assetFilename: string): Promise<string[]> {
  const relTargets: string[] = [];
  const rootSkillDir = join(projectRootReal, 'skill');
  const rootSkillStat = await lstat(rootSkillDir).catch(() => null);
  if (rootSkillStat?.isDirectory() && !rootSkillStat.isSymbolicLink()) {
    if (await skillDirReferencesAsset(rootSkillDir, assetFilename)) {
      relTargets.push(`skill/assets/${assetFilename}`);
    }
  }

  const skillsContainer = join(projectRootReal, 'skills');
  const containerStat = await lstat(skillsContainer).catch(() => null);
  if (containerStat?.isDirectory() && !containerStat.isSymbolicLink()) {
    const entries = ((await readdir(skillsContainer)) as string[])
      .filter((name: string) => !name.startsWith('.'))
      .sort((a: string, b: string) => a.localeCompare(b, 'en'));
    for (const vertical of entries) {
      const vDir = join(skillsContainer, vertical);
      const vStat = await lstat(vDir).catch(() => null);
      if (!vStat?.isDirectory() || vStat.isSymbolicLink()) continue;
      if (await skillDirReferencesAsset(vDir, assetFilename)) {
        relTargets.push(`skills/${vertical}/assets/${assetFilename}`);
      }
    }
  }
  return relTargets;
}

export async function syncProjectCageTools(
  projectRoot: string,
  options: { checkOnly?: boolean; pythonCoreDir?: string } = {},
): Promise<CageToolsSyncResult> {
  const checkOnly = Boolean(options.checkOnly);
  const coreDir = resolve(options.pythonCoreDir ?? DEFAULT_PYTHON_CORE_DIR);
  const projectRootReal = await realpath(resolve(projectRoot));
  const projectName = basename(projectRootReal);
  const manifestPath = join(projectRootReal, 'scripts', 'cage-tools.json');

  const manifestStat = await lstat(manifestPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!manifestStat) {
    return {
      project_root: projectRootReal,
      project_name: projectName,
      configured: false,
      pinned: false,
      checked_files: [],
      updated_files: [],
      drifted_files: [],
    };
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error(`cage-tools.json 必须是普通文件: ${manifestPath}`);
  }

  const rawManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as CageToolsManifest;
  if (!rawManifest || rawManifest.schema_version !== 'ai_distill.cage_tools.v1') {
    throw new Error(`无效的 cage-tools.json schema_version (${manifestPath})`);
  }

  const pinned = rawManifest.pinned === true;
  const checkedFiles: string[] = [];
  const updatedFiles: string[] = [];
  const driftedFiles: string[] = [];

  const recordOutcome = (relPath: string, outcome: 'unchanged' | 'updated' | 'drifted') => {
    checkedFiles.push(relPath);
    if (outcome === 'updated') updatedFiles.push(relPath);
    if (outcome === 'drifted') driftedFiles.push(relPath);
  };

  // 1. 同步公共零业务规则 office_lint.py（未 pinned 时从母版更新，并自动分发校验至引用该资产的 skill/assets 与 skills/*/assets）
  if (rawManifest.shared_office_lint) {
    const destAbs = await assertPathInsideCageNoSymlink(projectRootReal, rawManifest.shared_office_lint);
    let masterLintBytes: Uint8Array;
    if (pinned) {
      masterLintBytes = new Uint8Array(await readFile(destAbs));
      checkedFiles.push(rawManifest.shared_office_lint);
    } else {
      masterLintBytes = new Uint8Array(await readFile(join(coreDir, 'office_lint.py')));
      const outcome = await atomicWriteIfChanged(destAbs, masterLintBytes, true, checkOnly);
      recordOutcome(rawManifest.shared_office_lint, outcome);
    }

    const lintAssetName = basename(rawManifest.shared_office_lint).trim();
    if (!lintAssetName || lintAssetName.includes('/') || lintAssetName.includes('\\') || lintAssetName.startsWith('.')) {
      throw new Error(`shared_office_lint 文件名无效: ${lintAssetName}`);
    }
    const lintSkillTargets = await collectSkillAssetRelTargets(projectRootReal, lintAssetName);
    for (const relTarget of lintSkillTargets) {
      const targetAbs = await assertPathInsideCageNoSymlink(projectRootReal, relTarget);
      const copyOutcome = await atomicWriteIfChanged(targetAbs, masterLintBytes, true, checkOnly);
      recordOutcome(relTarget, copyOutcome);
    }
  }

  if (rawManifest.office_lint_v2) {
    const release = rawManifest.office_lint_v2;
    const filename = 'office_lint_v2.py';
    const officeSource = pinned
      ? await assertPathInsideCageNoSymlink(projectRootReal, 'scripts/' + filename)
      : join(coreDir, filename);
    const bytes = await readFile(officeSource);
    if (sha256Hex(bytes) !== release.sha256 || !Array.isArray(release.skill_directories)) {
      throw new Error('office_lint_v2 发布清单或母版 SHA-256 不符');
    }
    const targets = ['scripts/' + filename];
    for (const directory of release.skill_directories) {
      if (!/^skills\/[^/]+$/.test(directory) || !isSafeRelativeCagePath(directory)) {
        throw new Error('office_lint_v2 只接受显式单层 Skill 目录');
      }
      const skill = await assertPathInsideCageNoSymlink(projectRootReal, directory + '/SKILL.md');
      if (!(await lstat(skill)).isFile()) throw new Error('缺少版本 Skill 文件');
      targets.push(directory + '/assets/' + filename);
    }
    for (const target of new Set(targets)) {
      const absolute = await assertPathInsideCageNoSymlink(projectRootReal, target);
      recordOutcome(target, await atomicWriteIfChanged(absolute, bytes, true, checkOnly));
    }
  }

  // 2. 拼装或核验项目判分底座单文件并自动分发至 skill/assets 与 skills/*/assets
  if (rawManifest.verifier_bundle) {
    const bundleCfg = rawManifest.verifier_bundle;
    const outAbs = await assertPathInsideCageNoSymlink(projectRootReal, bundleCfg.output_script_path);
    let masterBundleBytes: Uint8Array;

    if (pinned) {
      masterBundleBytes = new Uint8Array(await readFile(outAbs));
      checkedFiles.push(bundleCfg.output_script_path);
    } else {
      const tailAbs = await assertPathInsideCageNoSymlink(projectRootReal, bundleCfg.tail_path);
      const [coreText, tailText] = await Promise.all([
        readFile(join(coreDir, 'ooxml_verifier_core.py'), 'utf8'),
        readFile(tailAbs, 'utf8'),
      ]);
      const assembledText = assembleSingleFileVerifierBundle({
        coreSource: coreText,
        tailSource: tailText,
        banner: bundleCfg.banner,
        tailRelPath: bundleCfg.tail_path,
      });
      masterBundleBytes = new TextEncoder().encode(assembledText);
      const outOutcome = await atomicWriteIfChanged(outAbs, masterBundleBytes, true, checkOnly);
      recordOutcome(bundleCfg.output_script_path, outOutcome);
    }

    const assetName = (bundleCfg.skill_asset_filename ?? basename(bundleCfg.output_script_path)).trim();
    if (!assetName || assetName.includes('/') || assetName.includes('\\') || assetName.startsWith('.')) {
      throw new Error(`skill_asset_filename 无效: ${assetName}`);
    }

    const discoveredRelTargets = await collectSkillAssetRelTargets(projectRootReal, assetName);
    const allAssetRelTargets = Array.from(
      new Set([...discoveredRelTargets, ...(bundleCfg.extra_asset_paths ?? [])]),
    );
    for (const relTarget of allAssetRelTargets) {
      const targetAbs = await assertPathInsideCageNoSymlink(projectRootReal, relTarget);
      const copyOutcome = await atomicWriteIfChanged(targetAbs, masterBundleBytes, true, checkOnly);
      recordOutcome(relTarget, copyOutcome);
    }
  }

  return {
    project_root: projectRootReal,
    project_name: projectName,
    configured: true,
    pinned,
    checked_files: checkedFiles,
    updated_files: updatedFiles,
    drifted_files: driftedFiles,
  };
}

export async function syncAllWorkspaceCageTools(
  options: { projectsRootDir?: string; projectFilter?: string; checkOnly?: boolean; pythonCoreDir?: string } = {},
): Promise<CageToolsSyncResult[]> {
  const projectsDir = resolve(options.projectsRootDir ?? join(repositoryRoot, 'projects'));
  const entries = ((await readdir(projectsDir)) as string[])
    .filter((name: string) => !name.startsWith('.'))
    .sort((a: string, b: string) => a.localeCompare(b, 'en'));
  const results: CageToolsSyncResult[] = [];
  const matchesFilter = (dirName: string, filter?: string): boolean => {
    if (!filter) return true;
    if (dirName === filter) return true;
    if ((filter === 'ALE' && dirName === '阿里ALE') || (filter === '阿里ALE' && dirName === 'ALE')) return true;
    return false;
  };
  for (const name of entries) {
    if (!matchesFilter(name, options.projectFilter)) continue;
    const full = join(projectsDir, name);
    const st = await lstat(full).catch(() => null);
    if (!st?.isDirectory() || st.isSymbolicLink()) continue;
    const res = await syncProjectCageTools(full, {
      checkOnly: options.checkOnly,
      pythonCoreDir: options.pythonCoreDir,
    });
    if (res.configured || options.projectFilter) {
      results.push(res);
    }
  }
  return results;
}

/**
 * 在出题任务扫描项目 Skill 指纹前执行快速幂等同源同步：
 * - 未配置 `cage-tools.json` 或已同步时仅做内存比对（<2ms，0 写盘）；
 * - 若刚修改了 `*_tail.py` 或公共核心，自动在 `scanProjectPrompt()` 前原子写齐所有副本，彻底消除人工多写与 409 指纹错位；
 * - 若运行在只读容器挂载（EROFS/EACCES），安全忽略写异常并交由后续 `pre-authoring-lock` 校验。
 */
export async function ensureCageToolsSyncedForAuthoring(projectRoot: string): Promise<void> {
  try {
    await syncProjectCageTools(projectRoot, { checkOnly: false });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EROFS' || code === 'EACCES' || code === 'ENOENT') return;
    throw err;
  }
}
