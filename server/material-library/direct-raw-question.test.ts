/**
 * 被测对象：`server/material-library/direct-raw-question.ts` 的本地路径直通读取（`readDirectRawFilesFromLocalPath`）与同名子目录文件消歧（`disambiguateDirectRawUploads`）。
 * 验证边界：仅在临时目录验证递归扫描、隐藏文件忽略、符号链接拦截及 `subdir__filename` 消歧，不写数据库。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { disambiguateDirectRawUploads, readDirectRawFilesFromLocalPath } from './direct-raw-question';

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('指定本地路径直接建题原件解析与消歧', () => {
  test('source_dir 递归读取受支持原件，唯一文件名保持 basename，重名子目录自动转为 subdir__filename', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'direct-raw-local-'));
    roots.push(dir);
    await mkdir(join(dir, '2024'), { recursive: true });
    await mkdir(join(dir, '2025'), { recursive: true });
    await mkdir(join(dir, 'notes'), { recursive: true });

    await writeFile(join(dir, '2024', 'ledger.csv'), 'year,amount\n2024,100\n');
    await writeFile(join(dir, '2025', 'ledger.csv'), 'year,amount\n2025,200\n');
    await writeFile(join(dir, 'notes', 'readme_context.md'), '# 业务说明\n');
    await writeFile(join(dir, '.DS_Store'), 'ignored');
    await writeFile(join(dir, '~$temp.xlsx'), 'ignored');

    const rawFiles = await readDirectRawFilesFromLocalPath({ source_dir: dir });
    expect(rawFiles.map((f) => f.original_name)).toEqual([
      '2024/ledger.csv',
      '2025/ledger.csv',
      'notes/readme_context.md',
    ]);

    const disambiguated = disambiguateDirectRawUploads(rawFiles);
    expect(disambiguated.map((f) => f.original_name)).toEqual([
      '2024__ledger.csv',
      '2025__ledger.csv',
      'readme_context.md',
    ]);
  });

  test('source_dir 与 file_paths 严格拦截符号链接及互斥参数错误', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'direct-raw-symlink-'));
    roots.push(dir);
    const targetFile = join(dir, 'real.md');
    await writeFile(targetFile, '# 真实文件\n');

    await expect(readDirectRawFilesFromLocalPath({})).rejects.toThrow('source_dir 或 file_paths 之一');
    await expect(
      readDirectRawFilesFromLocalPath({ source_dir: dir, file_paths: [targetFile] }),
    ).rejects.toThrow('source_dir 或 file_paths 之一');

    const byFiles = await readDirectRawFilesFromLocalPath({ file_paths: [targetFile] });
    expect(byFiles).toHaveLength(1);
    expect(byFiles[0]!.original_name).toBe('real.md');

    const linkPath = join(dir, 'linked.md');
    await symlink(targetFile, linkPath);
    await expect(readDirectRawFilesFromLocalPath({ source_dir: dir })).rejects.toThrow('符号链接');
    await expect(readDirectRawFilesFromLocalPath({ file_paths: [linkPath] })).rejects.toThrow('符号链接');
  });
});
