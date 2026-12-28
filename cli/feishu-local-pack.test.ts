/**
 * 被测对象：cli/feishu-local-pack.ts 与 cli/feishu-local.ts（E1 原生输入扩展、OOXML 容器校验、魔数头、15MB 拦截、证明材料隔离、纯文本/仅公开解耦及旧 local-sync 防误用边界）。
 * 边界：全部在临时目录内纯本地运行，不连接数据库、网络或飞书。
 */
import { describe, expect, test } from 'bun:test';
import { deflateRawSync } from 'node:zlib';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalJson } from '../shared/workflow-config';
import { sha256Hex } from './shared';
import {
  checkLocalQuestion,
  loadLocalQuestion,
  packLocalQuestion,
  validateOoxmlContainer,
} from './feishu-local-pack';
import { syncLocalFeishu } from './feishu-local';

const WF_ID = '11111111-1111-4111-8111-111111111111';
const ATT_ID = '22222222-2222-4222-8222-222222222222';
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF');

/** 构造最小合法 ZIP（STORED 或 DEFLATE）用于测试真实中央目录与主部件校验。 */
function buildZip(entries: Array<{ name: string; content: string; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.from(entry.content, 'utf8');
    const data = entry.deflate ? deflateRawSync(raw) : raw;
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const VALID_DOCX = buildZip([
  { name: '[Content_Types].xml', content: '<Types/>' },
  { name: 'word/document.xml', content: '<w:document><w:body/></w:document>', deflate: true },
]);
const VALID_XLSX = buildZip([
  { name: '[Content_Types].xml', content: '<Types/>' },
  { name: 'xl/workbook.xml', content: '<workbook/>', deflate: false },
]);
const ARBITRARY_ZIP = buildZip([
  { name: 'hello.txt', content: 'not an office document' },
]);

const FULL_QUESTION = {
  task_name: '合同复核',
  task_type: '合同风险排查与修订',
  question: '请按附件审查争议条款。',
  answer_approach: '先核对主体再算违约金。',
  reference_answer: '完整参考意见。',
  rubric: [{ id: 'R1', max_score: 10, criterion: '识别关键条款' }],
};

describe('feishu-local-pack E1', () => {
  test('支持原生 docx/xlsx/pdf/png/jpg 与独立 证明材料/ 隔离，拒绝任意 ZIP 伪装和图片作标答', async () => {
    const root = await mkdtemp(join(tmpdir(), 'local-pack-e1-'));
    const input = join(root, 'in');
    const answer = join(root, 'ans');
    const proof = join(root, 'proof');
    const qFile = join(root, 'q.json');
    const out = join(root, 'snap');
    try {
      await Promise.all([mkdir(input), mkdir(answer), mkdir(proof), writeFile(qFile, JSON.stringify(FULL_QUESTION))]);
      await Promise.all([
        writeFile(join(input, '案卷.pdf'), PDF_BYTES),
        writeFile(join(input, '合同.docx'), VALID_DOCX),
        writeFile(join(input, '明细.xlsx'), VALID_XLSX),
        writeFile(join(input, '票据.png'), PNG_BYTES),
        writeFile(join(input, '照片.jpg'), JPEG_BYTES),
        writeFile(join(answer, '参考.docx'), VALID_DOCX),
        writeFile(join(proof, '原始截图.png'), PNG_BYTES),
        writeFile(join(proof, '原始扫描.pdf'), PDF_BYTES),
      ]);

      const packed = await packLocalQuestion({
        workflow: WF_ID,
        attempt: ATT_ID,
        file: qFile,
        inputDir: input,
        answerDir: answer,
        proofDir: proof,
        outDir: out,
      });
      expect(packed.inputs.map(f => f.name)).toEqual(['合同.docx', '明细.xlsx', '案卷.pdf', '照片.jpg', '票据.png']);
      expect(packed.answers.map(f => f.name)).toEqual(['参考.docx']);
      expect(packed.proofs?.map(f => f.name)).toEqual(['原始截图.png', '原始扫描.pdf']);

      // 证明材料严格位于 公开/ 之外
      expect((await readdir(join(out, '公开'))).sort()).toEqual(['案卷', '题面.txt']);
      expect((await readdir(join(out, '证明材料'))).sort()).toEqual(['原始截图.png', '原始扫描.pdf']);

      const loaded = await loadLocalQuestion(packed.manifest, packed.manifest_sha256);
      expect(loaded.proofs.map(p => p.name)).toEqual(['原始截图.png', '原始扫描.pdf']);
      expect(loaded.hasNonPdfInputs).toBe(true);
      expect(await checkLocalQuestion(packed.manifest)).toEqual(packed);

      // 非 PDF / 含证明材料快照禁止走旧版 feishu local-sync 草稿上传
      await expect(
        syncLocalFeishu(packed.manifest, join(root, 'r.json'), { base_token: 'baseToken123456', table_id: 'tblToken123456' }, undefined, packed.manifest_sha256),
      ).rejects.toThrow('不支持旧版 feishu local-sync');

      // 伪造 docx（任意 ZIP）与 xlsx 错放 docx 均拦截
      expect(() => validateOoxmlContainer(ARBITRARY_ZIP, '.docx', 'fake.docx')).toThrow('缺少必要容器主部件');
      expect(() => validateOoxmlContainer(VALID_DOCX, '.xlsx', 'swap.xlsx')).toThrow('xl/workbook.xml');
      expect(() => validateOoxmlContainer(VALID_XLSX, '.docx', 'swap.docx')).toThrow('word/document.xml');
      // 重复主部件与加密标志拦截
      const dupDocx = buildZip([
        { name: '[Content_Types].xml', content: '<Types/>' },
        { name: 'word/document.xml', content: '<w:document/>' },
        { name: 'word/document.xml', content: '<w:document/>' },
      ]);
      expect(() => validateOoxmlContainer(dupDocx, '.docx', 'dup.docx')).toThrow('重复主部件');
      const encDocx = Buffer.from(VALID_DOCX);
      const eocdOff = encDocx.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      const cdOff = encDocx.readUInt32LE(eocdOff + 16);
      encDocx.writeUInt16LE(0x0001, cdOff + 8);
      expect(() => validateOoxmlContainer(encDocx, '.docx', 'enc.docx')).toThrow('加密');

      // 禁止图片作为标答附件
      const badAns = join(root, 'bad-ans');
      await mkdir(badAns);
      await writeFile(join(badAns, '图.png'), PNG_BYTES);
      await expect(packLocalQuestion({
        workflow: WF_ID,
        attempt: ATT_ID,
        file: qFile,
        inputDir: input,
        answerDir: badAns,
        outDir: join(root, 'snap-bad-ans'),
      })).rejects.toThrow('禁止将图片作为标答附件');

      // 伪造图片魔数拦截
      const badImg = join(root, 'bad-img');
      await mkdir(badImg);
      await writeFile(join(badImg, '假图.png'), Buffer.from('NOT_A_PNG_FILE'));
      await expect(packLocalQuestion({
        workflow: WF_ID,
        attempt: ATT_ID,
        file: qFile,
        inputDir: badImg,
        plainTextAnswer: true,
        outDir: join(root, 'snap-bad-img'),
      })).rejects.toThrow('PNG');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('超过大小上限的原生输入文件显式报错拦截（pack 与 load 两端一致）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'local-pack-size-'));
    const input = join(root, 'in');
    const qFile = join(root, 'q.json');
    try {
      await Promise.all([mkdir(input), writeFile(qFile, JSON.stringify(FULL_QUESTION))]);
      const bigPdf = Buffer.concat([PDF_BYTES, Buffer.alloc(1024, 0x20)]);
      await writeFile(join(input, '大卷.pdf'), bigPdf);

      await expect(packLocalQuestion({
        workflow: WF_ID,
        attempt: ATT_ID,
        file: qFile,
        inputDir: input,
        plainTextAnswer: true,
        maxInputBytes: 200,
        outDir: join(root, 'snap-too-big'),
      })).rejects.toThrow('超过大小上限');

      const okOut = join(root, 'snap-ok');
      const packed = await packLocalQuestion({
        workflow: WF_ID,
        attempt: ATT_ID,
        file: qFile,
        inputDir: input,
        plainTextAnswer: true,
        maxInputBytes: 2048,
        outDir: okOut,
      });
      await expect(loadLocalQuestion(packed.manifest, packed.manifest_sha256, { maxInputBytes: 200 })).rejects.toThrow('超过大小上限');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('解耦纯文本/仅公开模式，并保持无 proofs 旧版 V2 清单向后兼容', async () => {
    const root = await mkdtemp(join(tmpdir(), 'local-pack-modes-'));
    const input = join(root, 'in');
    const answer = join(root, 'ans');
    const pubFile = join(root, 'pub.json');
    const fullFile = join(root, 'full.json');
    try {
      await Promise.all([mkdir(input), mkdir(answer)]);
      await Promise.all([
        writeFile(join(input, '卷.pdf'), PDF_BYTES),
        writeFile(join(answer, '答.pdf'), PDF_BYTES),
        writeFile(pubFile, JSON.stringify({ task_name: '试答', task_type: '诉讼策略', question: '仅公开题面' })),
        writeFile(fullFile, JSON.stringify(FULL_QUESTION)),
      ]);

      // 未提供 answerDir 且未显式声明模式 -> 拒绝
      await expect(packLocalQuestion({
        workflow: WF_ID,
        attempt: ATT_ID,
        file: fullFile,
        inputDir: input,
        outDir: join(root, 'snap-fail'),
      })).rejects.toThrow('plain-text-answer');

      // 仅公开试答包
      const pubPacked = await packLocalQuestion({
        workflow: WF_ID,
        attempt: ATT_ID,
        file: pubFile,
        inputDir: input,
        publicOnly: true,
        outDir: join(root, 'snap-pub'),
      });
      expect(pubPacked.answers).toEqual([]);
      expect(pubPacked.answer_mode).toBe('public_only');
      expect((await readdir(join(root, 'snap-pub'))).includes('标答附件')).toBe(false);
      await expect(
        syncLocalFeishu(pubPacked.manifest, join(root, 'pub-r.json'), { base_token: 'baseToken123456', table_id: 'tblToken123456' }, undefined, pubPacked.manifest_sha256),
      ).rejects.toThrow('不支持旧版 feishu local-sync');

      // 纯文本标答包
      const textPacked = await packLocalQuestion({
        workflow: WF_ID,
        attempt: ATT_ID,
        file: fullFile,
        inputDir: input,
        plainTextAnswer: true,
        outDir: join(root, 'snap-text'),
      });
      expect(textPacked.answers).toEqual([]);
      expect(textPacked.answer_mode).toBe('plain_text');

      // 构造无 proofs / 无 answer_mode 的历史 V2 清单验证 100% 兼容
      const legacyDir = join(root, 'legacy-v2');
      await mkdir(join(legacyDir, '公开/案卷'), { recursive: true });
      await mkdir(join(legacyDir, '标答附件'));
      await writeFile(join(legacyDir, '公开/题面.txt'), FULL_QUESTION.question);
      await writeFile(join(legacyDir, '公开/案卷/卷.pdf'), PDF_BYTES);
      await writeFile(join(legacyDir, '标答附件/答.pdf'), PDF_BYTES);
      const core = {
        task_name: FULL_QUESTION.task_name,
        task_type: FULL_QUESTION.task_type,
        question: FULL_QUESTION.question,
        answer_approach: FULL_QUESTION.answer_approach,
        reference_answer: FULL_QUESTION.reference_answer,
      };
      const item = {
        workflow_id: WF_ID,
        attempt_id: ATT_ID,
        question: { ...core, rubric: FULL_QUESTION.rubric, question_version: sha256Hex(canonicalJson(core)), rubric_version: sha256Hex(canonicalJson(FULL_QUESTION.rubric)) },
        inputs: [{ name: '卷.pdf', sha256: sha256Hex(PDF_BYTES), size: PDF_BYTES.length }],
        answers: [{ name: '答.pdf', sha256: sha256Hex(PDF_BYTES), size: PDF_BYTES.length }],
      };
      const legacyManifest = join(legacyDir, 'manifest.json');
      await writeFile(legacyManifest, JSON.stringify({ version: 2, item, sha256: sha256Hex(canonicalJson(item)) }));
      const legacyLoaded = await loadLocalQuestion(legacyManifest);
      expect(legacyLoaded.hasProofsField).toBe(false);
      expect(legacyLoaded.answer_mode).toBeUndefined();
      expect(legacyLoaded.summary.proofs).toBeUndefined();
      expect(await readFile(join(legacyDir, '公开/题面.txt'), 'utf8')).toBe(FULL_QUESTION.question);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
