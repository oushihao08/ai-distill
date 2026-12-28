/** 飞书公开输入封包的离线契约测试。只核容器、字节、命名和大小。 */
import {expect, test} from 'bun:test';
import {createHash} from 'node:crypto';
import {listZipEntries} from '../materials/raw-package-inspector';
import {assertAttachmentBudget, packInputArchive} from './input-archives';

test('单 ZIP 保留成员原名、原序、字节，重发稳定且换件换名', () => {
  const files = [
    {name: '卷（二）.pdf', bytes: Buffer.from('%PDF-1.4')},
    {name: '清单.xlsx', bytes: Buffer.from([0, 1, 0xff])},
  ];
  const archive = packInputArchive(files);
  const digest = createHash('sha256').update(archive.bytes).digest('hex');
  expect(archive.name).toBe(`输入附件-${digest.slice(0, 16)}.zip`);
  expect(archive.mimeType).toBe('application/zip');
  const entries = listZipEntries(archive.bytes, 1024);
  expect([...entries.keys()]).toEqual(files.map(file => file.name));
  for (const file of files) expect(entries.get(file.name)!()).toEqual(file.bytes);
  expect(packInputArchive(files).bytes).toEqual(archive.bytes);
  files[1]!.bytes[0] = 12;
  expect(packInputArchive(files).name).not.toBe(archive.name);
});

test('拒绝空件、混入非输入格式、嵌套路径与同名覆盖', () => {
  const file = (name: string) => ({name, bytes: Buffer.from('x')});
  expect(() => packInputArchive([])).toThrow();
  expect(() => packInputArchive([{name:'卷.pdf', bytes:Buffer.alloc(0)}])).toThrow();
  for (const name of ['../卷.pdf', 'a/卷.pdf', 'x\\卷.pdf', '标答.zip', '题面.txt']) {
    expect(() => packInputArchive([file(name)])).toThrow();
  }
  expect(() => packInputArchive([file('甲.PDF'), file('甲.pdf')])).toThrow();
});

test('按各列合计字节核预算，单 PDF 分册上限不用于 ZIP', () => {
  const item = {bytes: Buffer.from('ab')};
  expect(() => assertAttachmentBudget([item, {size_bytes: 1_999_999_998}])).not.toThrow();
  expect(() => assertAttachmentBudget([item, {size_bytes: 1_999_999_999}])).toThrow('2 GB');
  expect(() => assertAttachmentBudget([{size_bytes: NaN}])).toThrow();
});
