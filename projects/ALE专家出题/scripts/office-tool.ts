/** 以作者冻结清单绑定两份已知 SHA 的本地 Office 校验器。外部数据不能指定执行路径。 */
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import manifest from './cage-tools.json';

export type OfficeToolVersion = 'v1' | 'v2';
const OLD_OFFICE_SHA = 'f7403fc507ef3293a2978482f9ee8042d12303cb1879a336caf67470627125b1';
const V2_FILE = 'office_lint_v2.py';

export function officeToolFromFrozenFiles(
  files?: ReadonlyArray<{ path: string; sha256?: string; text?: string; bytes?: Uint8Array }>,
): OfficeToolVersion {
  const entry = files?.find(file => file.path === `skill/assets/${V2_FILE}`);
  if (!entry) return 'v1';
  const digest = entry.sha256
    ?? (entry.bytes !== undefined
      ? createHash('sha256').update(entry.bytes).digest('hex')
      : entry.text !== undefined
        ? createHash('sha256').update(entry.text, 'utf8').digest('hex')
        : undefined);
  if (digest !== manifest.office_lint_v2.sha256) throw new Error('冻结的 Office v2 工具 SHA-256 不符');
  return 'v2';
}

export function parseOfficeTool(version: unknown): OfficeToolVersion {
  if (version === undefined || version === 'v1') return 'v1';
  if (version === 'v2') return 'v2';
  throw new Error('未知的 Office 校验工具版本');
}

export async function trustedOfficePath(version: unknown): Promise<string> {
  const v2 = parseOfficeTool(version) === 'v2';
  const file = join(import.meta.dir, v2 ? V2_FILE : 'office_lint.py');
  if (!(await lstat(file)).isFile()) throw new Error('Office 工具必须为受管普通文件');
  const sha = createHash('sha256').update(await readFile(file)).digest('hex');
  if (sha !== (v2 ? manifest.office_lint_v2.sha256 : OLD_OFFICE_SHA)) throw new Error('Office 校验工具 SHA-256 不符');
  return file;
}
