/**
 * 被测对象：`server/material-library/direct-raw-question.ts` 的本地路径直通读取（`readDirectRawFilesFromLocalPath`）与同名子目录文件消歧（`disambiguateDirectRawUploads`）。
 * 验证边界：仅在临时目录验证递归扫描、隐藏文件忽略、符号链接拦截及 `subdir__filename` 消歧，不写数据库。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { resolveStepProjectKey } from '../lifecycle/steps';
import { inspectDirectRawFile } from '../materials/raw-package-inspector';
import { resolveProjectPath } from '../paths';
import { resolveProjectDelivery } from '../publishing/project-delivery';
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

  test('组学原件（.bam / .tar.gz / .gtf）直通扫描与导览提取，且阿里ALE与历史ALE身份/路径双兼容', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'direct-raw-omics-'));
    roots.push(dir);
    const gtfContent = 'chr19\tRepeatMasker\texon\t100\t200\t.\t+\t.\tgene_id "AluSp";\n';
    await writeFile(join(dir, 'ref_te.gtf'), gtfContent);

    // 构造合法 gzip 载荷模拟 .tar.gz 与 .bam 头校验
    const gzBytes = gzipSync(Buffer.from('dummy-gzip-payload'));
    await writeFile(join(dir, 'reads_bundle.tar.gz'), gzBytes);
    await writeFile(join(dir, 'sample.bam'), gzBytes);

    const rawFiles = await readDirectRawFilesFromLocalPath({ source_dir: dir });
    expect(rawFiles.map((f) => f.original_name)).toEqual(['reads_bundle.tar.gz', 'ref_te.gtf', 'sample.bam']);

    const gtfInspected = await inspectDirectRawFile('ref_te.gtf', rawFiles[1]!.bytes);
    expect(gtfInspected.extension).toBe('gtf');
    expect(gtfInspected.document.pages[0]!.text).toContain('AluSp');

    const bamInspected = await inspectDirectRawFile('sample.bam', rawFiles[2]!.bytes);
    expect(bamInspected.extension).toBe('bam');
    expect(bamInspected.size_bytes).toBe(gzBytes.length);
    expect(bamInspected.document.pages[0]!.text).toContain('原生科学/二进制数据原件');

    await expect(inspectDirectRawFile('corrupt.bam', Buffer.from('not-a-gzip'))).rejects.toThrow('GZIP/BGZF');

    // 验证 阿里ALE 与历史 ALE 双兼容映射（不误中 ALE专家出题 / 百度ALE多行业）
    expect(resolveStepProjectKey({ parent_name: '阿里ALE', name: '阿里ALE - 第一期' })).toBe('ALE');
    expect(resolveStepProjectKey({ parent_name: 'ALE', name: 'ALE - 第一期' })).toBe('ALE');
    expect(resolveStepProjectKey({ workspace_path: '/repo/projects/阿里ALE' })).toBe('ALE');
    expect(resolveStepProjectKey({ parent_name: 'ALE专家出题', name: 'ALE专家出题 - 第一期' })).toBe('ALE专家出题');
    expect(resolveStepProjectKey({ parent_name: '百度ALE多行业', name: '百度ALE多行业 - 第一期' })).toBe('百度ALE多行业');

    expect(resolveProjectPath('projects/ALE/skills/life_science')).toEndWith('projects/阿里ALE/skills/life_science');
    expect((await resolveProjectDelivery('阿里ALE')).mode).toBe('script');
    expect((await resolveProjectDelivery('ALE')).mode).toBe('script');

    // 验证 .vcf.gz 压缩生信文本头预览与 PAX UTF-8 tar.gz / 稀疏行号 .xlsx 真实解析
    const vcfGz = gzipSync(
      Buffer.from('##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\nchr19\t10400\t.\tA\tG\t99\tPASS\tDP=42\n'),
    );
    const vcfInspected = await inspectDirectRawFile('variants.vcf.gz', vcfGz);
    expect(vcfInspected.document.pages[0]!.text).toContain('#CHROM');
    expect(vcfInspected.document.pages[0]!.text).toContain('chr19');

    const { existsSync } = await import('node:fs');
    const { readFile } = await import('node:fs/promises');
    const realTarPath = resolveProjectPath(
      'projects/阿里ALE/raw-materials/生物科学真实材料_5套/02-FaDu地西他滨处理TE转录组比对/区域比对读段与注释.tar.gz',
    );
    if (existsSync(realTarPath)) {
      const tarInspected = await inspectDirectRawFile('区域比对读段与注释.tar.gz', await readFile(realTarPath));
      expect(tarInspected.document.pages[0]!.text).toContain('参考TE注释.gtf');
      expect(tarInspected.document.pages[0]!.text).toContain('参考基因注释.gtf');
      expect(tarInspected.document.pages[0]!.text).toContain('A1.bam');
      expect(tarInspected.document.pages[0]!.text).not.toContain('??TE??.gtf');
    }
    const realSparseXlsxPath = resolveProjectPath(
      'projects/阿里ALE/raw-materials/生物科学真实材料_5套/01-B细胞BCR刺激磷酸化质谱流式/B细胞门控通道强度.xlsx',
    );
    if (existsSync(realSparseXlsxPath)) {
      const xlsxInspected = await inspectDirectRawFile('B细胞门控通道强度.xlsx', await readFile(realSparseXlsxPath));
      const allXlsxText = xlsxInspected.document.pages.map((p) => p.text).join('\n');
      expect(allXlsxText).toContain('第7行:');
    }
  });
});
