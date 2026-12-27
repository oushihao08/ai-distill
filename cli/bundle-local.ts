/**
 * 本地组合入口 copyBundleFiles：按显式清单复制原件，记录相对路径、大小及 SHA-256。
 * 仅独占新建材料目录与附件，失败由调用方清理本次包目录，不修改来源或访问业务库。
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CliError } from './client';
import { mapWithConcurrency } from './shared';

interface CopiedFile {
  source: string;
  path: string;
  sha256: string;
  size_bytes: number;
}

async function copyFile(root: string, output: string, source: string, path: string): Promise<CopiedFile> {
  // 先核对各级目录，禁止通过中间链接读取根目录以外的文件。
  let directory = root;
  for (const segment of source.split('/').slice(0, -1)) {
    directory = join(directory, segment);
    if (!(await lstat(directory)).isDirectory()) throw new CliError('材料路径不能经过符号链接');
  }
  const input = join(root, source);
  const info = await lstat(input);
  if (!info.isFile() || !info.size || info.nlink !== 1) {
    throw new CliError('材料须为非空普通文件，不允许链接');
  }
  const reader = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await reader.stat();
    if (info.dev !== current.dev || info.ino !== current.ino ||
        (await realpath(input)).normalize() !== input.normalize()) {
      throw new CliError('材料路径越界或来源已变化');
    }
    const writer = await open(join(output, path), 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(Math.min(info.size, 1024 * 1024));
      let copied = 0;
      while (copied < info.size) {
        const { bytesRead } = await reader.read(buffer, 0, Math.min(buffer.length, info.size - copied), copied);
        if (!bytesRead) throw new CliError('材料读取不完整');
        hash.update(buffer.subarray(0, bytesRead));
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await writer.write(buffer, offset, bytesRead - offset, copied + offset);
          if (!bytesWritten) throw new CliError('材料写入不完整');
          offset += bytesWritten;
        }
        copied += bytesRead;
      }
      const after = await reader.stat();
      if (info.size !== after.size || info.ctimeMs !== after.ctimeMs || info.mtimeMs !== after.mtimeMs) {
        throw new CliError('复制期间材料已变化，请重新确认来源');
      }
      return { source, path, sha256: hash.digest('hex'), size_bytes: copied };
    } finally {
      await writer.close();
    }
  } finally {
    await reader.close();
  }
}

export async function copyBundleFiles(
  sourceDir: string,
  materialsDir: string,
  members: readonly string[][],
): Promise<CopiedFile[][]> {
  try {
    if (!(await lstat(resolve(sourceDir))).isDirectory()) throw new CliError('材料根目录须为真实目录，不能是链接');
    const [root, destination] = await Promise.all([realpath(sourceDir), realpath(dirname(materialsDir))]);
    const rel = relative(root, destination);
    if (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) {
      throw new CliError('输出目录须位于材料来源目录之外');
    }
    const sources = new Set<string>();
    const jobs = members.flatMap((files, index) => {
      if (!Array.isArray(files) || !files.length) throw new CliError(`成员 ${index + 1} 的 files 不能为空`);
      const names = new Set<string>();
      return files.map(source => {
        if (typeof source !== 'string' || !source.trim() || source.includes('\\') || source.includes(':') ||
            source.split('/').some(part => !part || part.startsWith('.') || part.startsWith('~$'))) {
          throw new CliError('files 须使用来源目录下的相对路径，禁止越界、隐藏文件和临时文件');
        }
        if (sources.has(source)) throw new CliError('同一组合不能重复引用同一文件');
        sources.add(source);
        const name = basename(source);
        if (names.has(name.normalize())) throw new CliError(`成员 ${index + 1} 包含同名文件`);
        names.add(name.normalize());
        return { index, source, path: join(`附件${index + 1}`, name) };
      });
    });

    await mkdir(materialsDir, { mode: 0o700 });
    await mapWithConcurrency(members, 4, (_, i) => mkdir(join(materialsDir, `附件${i + 1}`), { mode: 0o700 }));
    const copied = await mapWithConcurrency(jobs, 4, job => copyFile(root, materialsDir, job.source, job.path));
    const digests = new Set<string>();
    const result = members.map((): CopiedFile[] => []);
    for (const [i, file] of copied.entries()) {
      if (digests.has(file.sha256)) throw new CliError('同一组合内存在字节完全相同的重复材料');
      digests.add(file.sha256);
      result[jobs[i]!.index]!.push(file);
    }
    return result;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('本地材料复制失败，请检查文件、权限、同名冲突及输出路径', { kind: 'file_error' });
  }
}
