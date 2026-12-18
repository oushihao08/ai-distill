/** 核对实际出题 Skill 冻结清单、双版本受管脚本与越界输入拒绝。仅做只读 SHA 对账。 */
import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { repositoryRoot } from '../../../server/paths';
import { scanProjectPrompt } from '../../../server/rule-files';
import { sha256Hex } from '../scripts/contracts';
import config from '../scripts/cage-tools.json';
import { officeToolFromFrozenFiles, parseOfficeTool, trustedOfficePath } from '../scripts/office-tool';

test('原生出题快照只用已核对的版本，历史、伪 SHA、任意脚本路径分别处理', async () => {
  const root = join(repositoryRoot, 'projects', 'ALE专家出题');
  const old = await scanProjectPrompt(root, join(root, 'skills/legal-2026.12.06.5'));
  expect(officeToolFromFrozenFiles(old.files)).toBe('v1');
  const legacy = old.files.find(f => f.path === 'skill/assets/office_lint.py');
  expect(legacy?.sha256).toBe(sha256Hex(await readFile(await trustedOfficePath('v1'))));
  const current = await scanProjectPrompt(root, join(root, 'skills/legal-2026.12.06.6'));
  const release = current.files.find(f => f.path === 'skill/assets/office_lint_v2.py');
  expect(officeToolFromFrozenFiles(current.files)).toBe('v2');
  expect(release?.sha256).toBe(config.office_lint_v2.sha256);
  expect(release?.sha256).toBe(sha256Hex(await readFile(await trustedOfficePath('v2'))));
  expect(() => officeToolFromFrozenFiles([{path: 'skill/assets/office_lint_v2.py', sha256: 'unknown'}])).toThrow('SHA-256');
  expect(() => parseOfficeTool('/tmp/arbitrary.py')).toThrow();
});
