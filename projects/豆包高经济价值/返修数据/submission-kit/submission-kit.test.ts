/**
 * 被测对象：projects/豆包高经济价值/返修数据/submission-kit/ 下的 preflight_export.ts、feishu_roster_scan.mjs、
 *          feishu_submit.mjs 与 feishu_blind_audit.mjs（E3-1..E3-4 逻辑与真实脚本沙盒回归）。
 * 边界：仅使用临时目录与内存 mock 页面，绝不连接真实浏览器、飞书表、数据库或计费模型。
 */
import { describe, expect, test } from 'bun:test';
import { deflateRawSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { packLocalQuestion } from '../../../../cli/feishu-local-pack';
import { sha256Hex } from '../../../../cli/shared';
import { buildDocx as renderDocx } from '../../../../server/document-generation/docx';
import { boundDelivery,officeDelivery } from '../../../../server/document-generation/office-delivery';
import { listZipEntries } from '../../../../server/materials/raw-package-inspector';
import {
  buildInputDelivery,
  exportReferences,
  materialPdfArgs,
  orderedPdfs,
  resumeReferences,
  referenceSourceTime,
  classifyRowEligibility,
  inferTableKey,
  prepareVersionedOutDir,
  PROOF_FIELD_LONG_NAME,
  runApprovedManifestsMode,
  validateTargetDoneStatus,
} from './preflight_export';

const KIT_DIR = resolve(import.meta.dir);
const WF_ID = '11111111-1111-4111-8111-111111111111';
function readZipMembers(file: string) {
  const result = spawnSync('python3', ['-I', '-B', '-c', [
    'import hashlib, json, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as z:',
    '    print(json.dumps([dict(name=m.filename, size_bytes=m.file_size, sha256=hashlib.sha256(z.read(m)).hexdigest()) for m in z.infolist()]))',
  ].join('\n'), file], {encoding: 'utf8'});
  if (result.error) throw result.error;
  if (result.status !== 0 || !result.stdout) {
    throw new Error(`ZIP 解压校验失败：${result.status} ${result.signal} ${result.stderr}`);
  }
  return JSON.parse(result.stdout);
}

test('传统分册按导出顺序封成单 ZIP，源件保留，版本绑定输入和标答，三列合计限额', async () => {
  const root = await mkdtemp(join(tmpdir(), 'repair-zip-'));
  try {
    const dir = join(root, 'input');
    await mkdir(dir);
    const files = await Promise.all(['第二卷.pdf', '第一卷.pdf'].map(async name => {
      const bytes = Buffer.from('%PDF-' + name);
      await writeFile(join(dir, name), bytes);
      return {filename: name, sha256: sha256Hex(bytes)};
    }));
    const inputs = orderedPdfs(files, dir);
    const source = {manifest_sha256: '1'.repeat(64)};
    const delivery = buildInputDelivery(root, 'workflow_pdf', source, inputs);
    expect(delivery.source_manifest_sha256).toBe(source.manifest_sha256);
    expect(delivery.manifest_sha256).not.toBe(source.manifest_sha256);
    expect(delivery.expected_input_files).toHaveLength(1);
    const [zip] = delivery.expected_input_files;
    expect(zip.name).toBe(`输入附件-${sha256Hex(await readFile(zip.path)).slice(0, 16)}.zip`);
    expect(readZipMembers(zip.path)).toEqual(inputs.map(({name, size_bytes, sha256}) => ({name, size_bytes, sha256})));
    expect(delivery.input_archive.members).toEqual(readZipMembers(zip.path));
    expect(buildInputDelivery(root, 'workflow_pdf', source, inputs)).toEqual(delivery);
    expect(buildInputDelivery(root, 'workflow_pdf', source, inputs.slice(1)).manifest_sha256).not.toBe(delivery.manifest_sha256);
    const ref = {...inputs[0], name: '标答.pdf'};
    expect(buildInputDelivery(root, 'workflow_pdf', {...source, expected_ref_files: [ref]}, inputs).manifest_sha256).not.toBe(delivery.manifest_sha256);
    expect(() => buildInputDelivery(root, 'workflow_pdf', {
      ...source, expected_ref_files: [ref], expected_proof_files: [{...ref, size_bytes: 2_000_000_000 - zip.size_bytes}],
    }, inputs)).toThrow('2 GB');
    await writeFile(inputs[0].path, 'changed');
    expect(() => buildInputDelivery(root, 'workflow_pdf', source, inputs)).toThrow('输入分件已变化');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
test('返修只采用能对上成功出题记录的时间，历史重选和缺失时不回填',()=>{
  const finished_at = '2025-01-09T09:20:30.000Z';
  const step = {finished_at};
  const success = {ordinal:4,status:'succeeded',finished_at};
  expect(referenceSourceTime(step,[success])).toBe(finished_at);
  expect(referenceSourceTime(step,[{...success,status:'failed'}])).toBeUndefined();
  expect(referenceSourceTime({finished_at:'2025-01-10T00:00:00.000Z'},[success])).toBeUndefined();
  expect(referenceSourceTime({},[])).toBeUndefined();
});
test('传统台账 PDF 默认按脱敏分类逐份输出（无分册），显式 --combined 输出单文件混合卷',()=>{
  expect(materialPdfArgs(WF_ID,'out',false).slice(7)).toEqual(['--mode','hybrid','--out-dir','out','--json']);
  expect(materialPdfArgs(WF_ID,'out',true).slice(7)).toEqual(['--mode','hybrid','--combined','--out-dir','out','--json']);
});
test('分件收件按导出回执顺序，拒绝缺件、额外件和重名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-order-'));
  const receipt = (names:string[]) => names.map(filename => ({filename,sha256:sha256Hex(Buffer.from('%PDF'))}));
  try {
    const names = ['Z.pdf', 'A.pdf'];
    await Promise.all(names.map(name => writeFile(join(dir,name),'%PDF')));
    expect(orderedPdfs(receipt(names),dir).map(file=>file.name)).toEqual(names);
    await writeFile(join(dir,'Z.pdf'),'changed');
    expect(() => orderedPdfs(receipt(names),dir)).toThrow('校验失败');
    await writeFile(join(dir,'Z.pdf'),'%PDF');
    expect(() => orderedPdfs(receipt(['Z.pdf']),dir)).toThrow();
    expect(() => orderedPdfs(receipt(['Z.pdf','Z.pdf']),dir)).toThrow();
    expect(() => orderedPdfs(receipt(['Z.pdf','B.pdf']),dir)).toThrow();
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});
test('已绑定旧题的标答和完整文本补件均署名，换作者后拒绝原缓存',async()=>{
  const root=await mkdtemp(join(tmpdir(),'bound-export-'));
  const store=join(root,'private');
  const workflow='926a10a6-1147-47e3-9e0e-86c083039206';
  const bind=(author:string)=>officeDelivery(store,{action:'set',bindings:[{workflow,author}]});
  try{
    expect(await boundDelivery(workflow,store)).toBeUndefined();
    await bind('样例甲');
    const binding=await boundDelivery(workflow,store);
    expect(binding).toBeDefined();
    const specs=[{name:'意见.docx',paragraphs:[1],pdf:false}];
    const render=()=>exportReferences(root,'v1','核对意见',specs,true,'2024-01-01T00:00:00.000Z',binding);
    const files=await render();
    expect(files).toHaveLength(2);
    for(const file of files){
      const parts=listZipEntries(await readFile(file.path));
      const core=parts.get('docProps/core.xml')!().toString();
      expect(core).toContain('<dc:creator>样例甲</dc:creator>');
      expect(core).toContain('<cp:lastModifiedBy>样例甲</cp:lastModifiedBy>');
      expect(core).not.toContain('ai-distill 文档处理程序');
      const rev=Number(core.match(/<cp:revision>(\d+)<\/cp:revision>/)?.[1]);
      expect(rev).toBeGreaterThanOrEqual(2);
      expect(rev).toBeLessThanOrEqual(12);
      const created=Date.parse(core.match(/<dcterms:created[^>]*>([^<]+)<\/dcterms:created>/)?.[1]??'');
      const modified=Date.parse(core.match(/<dcterms:modified[^>]*>([^<]+)<\/dcterms:modified>/)?.[1]??'');
      expect(Number.isFinite(created)&&Number.isFinite(modified)&&created<modified).toBe(true);
      const app=parts.get('docProps/app.xml')!().toString();
      const totalTime=Number(app.match(/<TotalTime>(\d+)<\/TotalTime>/)?.[1]);
      expect(totalTime).toBeGreaterThanOrEqual(18);
      expect(totalTime).toBeLessThanOrEqual(165);
      expect(modified-created).toBeGreaterThanOrEqual(totalTime*60*1000);
    }
    expect(await render()).toEqual(files);
    await bind('样例乙');
    await expect(render()).rejects.toThrow('绑定已变化');
  }finally{
    await rm(root,{recursive:true,force:true});
  }
},60000);
test('标答私有回执绑定每份 Office 与补件，重复导出复用，拒绝错版属性和派生关系',async()=>{
  const dir = await mkdtemp(join(tmpdir(), 'reference-receipt-'));
  try {
    const source = '2024-01-01T00:00:00.000Z';
    const specs = [{name:'意见.docx', paragraphs:[1], pdf:false}];
    const render = () => exportReferences(dir,'v1','核对意见',specs,true,source);
    const files = await render();
    expect(files.map(f => f.name)).toEqual(['意见.docx','完整标准答案文本.docx']);
    expect(files[0]).not.toHaveProperty('office');
    const receipt = join(dir,'.reference-files.json');
    const saved = JSON.parse(await readFile(receipt,'utf8'));
    for (const file of saved.files) {
      expect(file.office).toMatchObject({source_finished_at:source});
      expect(file.office.revision).toBeGreaterThanOrEqual(2);
      expect(file.office.revision).toBeLessThanOrEqual(12);
      expect(file.office.editing_minutes).toBeGreaterThanOrEqual(18);
      expect(file.office.editing_minutes).toBeLessThanOrEqual(165);
      expect(Date.parse(file.office.created_at)).toBeLessThan(Date.parse(file.office.modified_at));
      expect(file.office.content_sha256).toHaveLength(64);
    }
    expect(await render()).toEqual(files);
    expect(() => resumeReferences(dir,'v1',files.map(f=>f.name),'2024-02-01T00:00:00.000Z')).toThrow('来源版本');
    const origRev = saved.files[0].office.revision;
    saved.files[0].office.revision = origRev + 1;
    await writeFile(receipt,JSON.stringify(saved));
    await expect(render()).rejects.toThrow('属性与回执');
    saved.files[0].office.revision = origRev;
    const pdf = Buffer.from('%PDF-1.7');
    await writeFile(join(dir,'ref','意见.pdf'),pdf);
    saved.files[1] = {name:'意见.pdf',sha256:sha256Hex(pdf),derived_from:{name:'意见.docx',sha256:'invalid'}};
    await writeFile(receipt,JSON.stringify(saved));
    expect(()=>resumeReferences(dir,'v1',['意见.docx','意见.pdf'],source)).toThrow('来源文件不一致');
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('返修只复用同版同序且实际字节匹配的标答，不覆盖损坏文件',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'resume-references-'));
  try {
    const name='内部稿.docx', bytes=Buffer.from('test'),sha256=sha256Hex(bytes);
    const dest=join(dir,'ref',name);
    await mkdir(join(dir,'ref'));
    await writeFile(dest,bytes);
    expect(resumeReferences(dir,'v1',[name])).toBeUndefined();
    await writeFile(join(dir,'.reference-files.json'),JSON.stringify({version:'v1',files:[{name,sha256}]}));
    expect(resumeReferences(dir,'v1',[name])).toEqual([{name,sha256,path:dest,size_bytes:bytes.length}]);
    expect(()=>resumeReferences(dir,'v2',[name])).toThrow();
    expect(()=>resumeReferences(dir,'v1',['其他.docx'])).toThrow();
    await writeFile(dest,'changed');
    expect(()=>resumeReferences(dir,'v1',[name])).toThrow('校验失败');
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});
const ATT_ID = '22222222-2222-4222-8222-222222222222';
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF');
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function buildDocx(): Buffer {
  const entries = [
    { name: '[Content_Types].xml', content: '<Types/>' },
    { name: 'word/document.xml', content: '<w:document><w:body/></w:document>' },
  ];
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const n = Buffer.from(e.name, 'utf8');
    const raw = Buffer.from(e.content, 'utf8');
    const data = deflateRawSync(raw);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(20, 4);
    l.writeUInt16LE(8, 8);
    l.writeUInt32LE(data.length, 18);
    l.writeUInt32LE(raw.length, 22);
    l.writeUInt16LE(n.length, 26);
    localParts.push(l, n, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    centralParts.push(c, n);
    offset += l.length + n.length + data.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

const VALID_DOCX = buildDocx();

/** 在隔离异步函数中运行真实 .mjs 源码，仅替换全局 createTaskSpace/useTaskSpace 与 env。 */
async function runKitScript(fileName: string, env: Record<string, string>, mockTaskSpaceFactory: () => any) {
  const src = readFileSync(join(KIT_DIR, fileName), 'utf8')
    .replace(/await import\("node:fs"\)/g, 'await __mockImport("node:fs")')
    .replace(/await import\("node:path"\)/g, 'await __mockImport("node:path")')
    .replace(/await import\("node:crypto"\)/g, 'await __mockImport("node:crypto")');
  const prevEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    prevEnv[k] = process.env[k];
    process.env[k] = v;
  }
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: any[]) => logs.push(args.join(' '));
  const req = createRequire(import.meta.url);
  const fastSetTimeout = (cb: () => void, _ms?: number) => setTimeout(cb, 0);
  const fn = new Function(
    '__mockImport', 'createTaskSpace', 'useTaskSpace', 'process', 'console', 'setTimeout',
    `return (async () => {\n${src}\n})();`,
  );
  try {
    await fn(async (m: string) => req(m), mockTaskSpaceFactory, mockTaskSpaceFactory, process, console, fastSetTimeout);
    return logs;
  } finally {
    console.log = origLog;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('E3-1 选表、精确状态枚举与 B9 目标状态保护', () => {
  test('inferTableKey 拒绝未知期次默认落 B7/C7，显式识别 B9/C9C1/C9C2，兼容七期 tblu18QtZqY9xoSF 并拒绝空来源猜 C7C1', () => {
    expect(inferTableKey({ static: { 归属端: 'B端', 所属期次: '第八期' } })).toBe('B8');
    expect(inferTableKey({ static: { 归属端: 'B端', 所属期次: '第十期' } })).toBeNull();
    expect(inferTableKey({ static: { 归属端: 'C端', 所属期次: '第九期', 飞书来源表: '' } })).toBeNull();
    expect(inferTableKey({ static: { 归属端: 'C端', 所属期次: '第七期', 飞书来源表: '' } })).toBeNull();
    expect(inferTableKey({ static: { 归属端: 'C端', 所属期次: '第七期', 飞书来源表: 'tblu18QtZqY9xoSF(第七期返修)' } })).toBe('C7C1');
    expect(inferTableKey({ static: { 归属端: 'C端', 所属期次: '第七期', 飞书来源表: 'C1' } })).toBe('C7C1');
    expect(inferTableKey({ static: { 归属端: 'B端', 所属期次: '第九期' } })).toBe('B9');
    expect(inferTableKey({ static: { 归属端: 'C端', 所属期次: '第九期', 飞书来源表: 'C1高经九出题表' } })).toBe('C9C1');
    expect(inferTableKey({ static: { 归属端: 'C端', 所属期次: '第九期', 飞书来源表: 'tblXDBeWz9CjXQ3F' } })).toBe('C9C2');
    expect(inferTableKey({ table_id: 'B9', static: { 归属端: 'C端' } })).toBeNull();
  });

  test('classifyRowEligibility 修复 includes("通过") 误杀，精确拦截通过/申诉/空值/已完成/未授权', () => {
    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: 'AI率不通过' })).toEqual({ eligible: true, reason: 'ELIGIBLE' });
    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: '难度不通过' })).toEqual({ eligible: true, reason: 'ELIGIBLE' });
    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: '完备性不通过' })).toEqual({ eligible: true, reason: 'ELIGIBLE' });
    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: '完备性和AI率都不通过' })).toEqual({ eligible: true, reason: 'ELIGIBLE' });

    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: '题目通过' }).eligible).toBe(false);
    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: '一次通过' }).eligible).toBe(false);
    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: '通过' }).eligible).toBe(false);
    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: '' }).eligible).toBe(false);
    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: '题目不符废弃' }).eligible).toBe(false);
    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: '满足FDE，AI率不通过（可申诉）' }).eligible).toBe(false);
    expect(classifyRowEligibility({ found: true, done: '已完成', passStatus: 'AI率不通过' }).eligible).toBe(false);
    expect(classifyRowEligibility({ found: true, done: '待返修', passStatus: 'AI率不通过', authorized: false }).eligible).toBe(false);
  });

  test('B9 实测支持 返修完成 并拦截未登记状态，roster_scan 补读 1226 状态列', () => {
    expect(validateTargetDoneStatus('B9', '返修完成')).toBe('返修完成');
    expect(() => validateTargetDoneStatus('B9', '废弃')).toThrow('不允许状态');
    expect(validateTargetDoneStatus('B9', '已完成')).toBe('已完成');
    expect(validateTargetDoneStatus('C9C1', '返修完成')).toBe('返修完成');
    const scanSrc = readFileSync(join(KIT_DIR, 'feishu_roster_scan.mjs'), 'utf8');
    expect(scanSrc).toContain('"1226题目状态"');
    expect(scanSrc).toContain('"1226一次质检结果"');
  });
});

describe('E3-2 核准单源模式与独占版本化 outDir', () => {
  test('拒绝复用无版本旧目录或不同版本目录，绑定同版六项正文/原生附件/证明材料', async () => {
    const root = await mkdtemp(join(tmpdir(), 'approved-export-'));
    try {
      const stale = join(root, 'stale');
      await mkdir(stale);
      await writeFile(join(stale, 'old.pdf'), PDF_BYTES);
      expect(() => prepareVersionedOutDir(stale, 'a'.repeat(64))).toThrow('无版本标记');

      const versioned = join(root, 'ver');
      expect(prepareVersionedOutDir(versioned, 'a'.repeat(64)).resumed).toBe(false);
      expect(prepareVersionedOutDir(versioned, 'a'.repeat(64)).resumed).toBe(true);
      expect(() => prepareVersionedOutDir(versioned, 'b'.repeat(64))).toThrow('不同版本');

      const inDir = join(root, 'in');
      const ansDir = join(root, 'ans');
      const proofDir = join(root, 'proof');
      const qFile = join(root, 'q.json');
      const reviewDocx = Buffer.from(await renderDocx('审定版'));
      await Promise.all([mkdir(inDir), mkdir(ansDir), mkdir(proofDir)]);
      await writeFile(join(inDir, '案卷.docx'), reviewDocx);
      await writeFile(join(ansDir, '标答.docx'), reviewDocx);
      await writeFile(join(proofDir, '原件截图.png'), PNG_BYTES);
      await writeFile(qFile, JSON.stringify({
        task_name: '九期核准题',
        task_type: '诉讼举证清单核查',
        question: '核准题面正文',
        answer_approach: '核准思路',
        reference_answer: '核准标答正文',
        rubric: [{ id: 'R1', max_score: 10, criterion: '核查事实' }],
      }));
      const packed = await packLocalQuestion({
        workflow: WF_ID,
        attempt: ATT_ID,
        file: qFile,
        inputDir: inDir,
        answerDir: ansDir,
        proofDir,
        outDir: join(root, 'snap'),
      });

      const idxPath = join(root, 'approved_index.json');
      await writeFile(idxPath, JSON.stringify({
        schema: 'feishu-approved-manifests-v1',
        entries: [{
          track: 'C',
          table_id: 'C9C2',
          account_name: '陈媛媛',
          account_title: '豆包账号',
          ledger_account_name: '陈媛媛',
          qid: 'CGJ9xpert101',
          record_id: 'recC9101',
          source_type: 'manual',
          manifest_path: packed.manifest,
          manifest_sha256: packed.manifest_sha256,
          protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' },
          authorized: true,
        }],
      }));

      const outDir = join(root, 'out-v1');
      const summary = await runApprovedManifestsMode({
        track: 'C',
        approvedManifestsPath: idxPath,
        outDir,
        reviewDir: join(root,'私有复核'),
        dryRun: false,
        maxCellChars: 58000,
      });
      const history = join(root, '私有复核', WF_ID);
      const pointer = JSON.parse(await readFile(join(history, 'latest.json'), 'utf8'));
      const review = JSON.parse(await readFile(join(history,pointer.id,'report.json'),'utf8'));
      expect(review.files.map((entry:any)=>entry.role)).toEqual(['inputs','answers']);
      expect(summary.accounts).toHaveLength(1);
      const acctManifest = JSON.parse(await readFile(summary.accounts[0]!.manifest_path!, 'utf8'));
      const item = acctManifest.tables[0].items[0];
      expect(item.expected_fields['prompt']).toBe('核准题面正文');
      expect(item.source_manifest_sha256).toBe(packed.manifest_sha256);
      expect(item.manifest_sha256).not.toBe(packed.manifest_sha256);
      expect(item.expected_input_files).toHaveLength(1);
      const [archive] = item.expected_input_files;
      expect(archive.name).toBe(`输入附件-${sha256Hex(await readFile(archive.path)).slice(0, 16)}.zip`);
      expect(readZipMembers(archive.path)).toEqual([{name:'案卷.docx', size_bytes:reviewDocx.length, sha256:sha256Hex(reviewDocx)}]);
      expect(item.input_archive.source_kind).toBe('approved_inputs');
      expect(item.input_archive.members).toEqual(readZipMembers(archive.path));
      expect(item.expected_ref_files[0].name).toBe('标答.docx');
      expect((await readFile(item.expected_ref_files[0].path)).equals(reviewDocx)).toBe(true);
      expect((await readFile(resolve(archive.path, '../../input/案卷.docx'))).equals(reviewDocx)).toBe(true);
      expect(item.expected_proof_files[0].name).toBe('原件截图.png');
      expect(item.expected_protected_fields['L2职业']).toBe('');
      expect(item.proof_field_name).toBe(PROOF_FIELD_LONG_NAME);
      expect(existsSync(item.expected_proof_files[0].path)).toBe(true);

      // 篡改核准 manifest_sha256 立即报错，防止正文与附件错版混拼
      const badIdx = join(root, 'bad_index.json');
      await writeFile(badIdx, JSON.stringify({
        schema: 'feishu-approved-manifests-v1',
        entries: [{
          track: 'C',
          table_id: 'C9C2',
          account_name: '陈媛媛',
          qid: 'CGJ9xpert101',
          record_id: 'recC9101',
          source_type: 'manual',
          manifest_path: packed.manifest,
          manifest_sha256: '0'.repeat(64),
          protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' },
          authorized: true,
        }],
      }));
      await expect(runApprovedManifestsMode({
        track: 'C',
        approvedManifestsPath: badIdx,
        outDir: join(root, 'out-bad'),
        dryRun: false,
        maxCellChars: 58000,
      })).rejects.toThrow('摘要');

      // plain_text 无 expected_ref_empty=true 时应导出 skip（而非死锁 expect_empty）
      const ptPacked = await packLocalQuestion({
        workflow: WF_ID,
        attempt: ATT_ID,
        file: qFile,
        inputDir: inDir,
        plainTextAnswer: true,
        outDir: join(root, 'snap-pt'),
      });
      const ptIdx = join(root, 'pt_index.json');
      await writeFile(ptIdx, JSON.stringify({
        schema: 'feishu-approved-manifests-v1',
        entries: [{
          track: 'C',
          table_id: 'C9C2',
          account_name: '陈媛媛',
          qid: 'CGJ9xpert102',
          record_id: 'recC9102',
          source_type: 'system',
          manifest_path: ptPacked.manifest,
          manifest_sha256: ptPacked.manifest_sha256,
          protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' },
          authorized: true,
        }],
      }));
      const ptSummary = await runApprovedManifestsMode({
        track: 'C',
        approvedManifestsPath: ptIdx,
        outDir: join(root, 'out-pt'),
        dryRun: false,
        maxCellChars: 58000,
      });
      const ptManifest = JSON.parse(await readFile(ptSummary.accounts[0]!.manifest_path!, 'utf8'));
      expect(ptManifest.tables[0].items[0].expected_ref_policy).toBe('skip');
      expect(ptManifest.tables[0].items[0].expected_ref_files).toBeNull();

      // --verify-api 校验 question_version / rubric_version 与成功 attempt 列表包含核准 attempt（兼容 authoring select 回切）
      const ptLoaded = JSON.parse(await readFile(ptPacked.manifest, 'utf8'));
      const qv = ptLoaded.item.question.question_version;
      const rv = ptLoaded.item.question.rubric_version;
      const verifyOk = await runApprovedManifestsMode({
        track: 'C',
        approvedManifestsPath: ptIdx,
        outDir: join(root, 'out-pt-verify-ok'),
        dryRun: true,
        maxCellChars: 58000,
        verifyApi: true,
        fetcher: (async () => Response.json({
          steps: [{ ordinal: 4, status: 'succeeded', result: { question_version: qv, rubric_version: rv } }],
          attempts: [
            { id: ATT_ID, ordinal: 4, status: 'succeeded' },
            { id: '99999999-9999-4999-8999-999999999999', ordinal: 4, status: 'succeeded' },
          ],
        })) as any,
      });
      expect(verifyOk.accounts).toHaveLength(1);

      await expect(runApprovedManifestsMode({
        track: 'C',
        approvedManifestsPath: ptIdx,
        outDir: join(root, 'out-pt-verify-missing-att'),
        dryRun: true,
        maxCellChars: 58000,
        verifyApi: true,
        fetcher: (async () => Response.json({
          steps: [{ ordinal: 4, status: 'succeeded', result: { question_version: qv, rubric_version: rv } }],
          attempts: [{ id: '99999999-9999-4999-8999-999999999999', ordinal: 4, status: 'succeeded' }],
        })) as any,
      })).rejects.toThrow('未找到核准 attempt');

      await expect(runApprovedManifestsMode({
        track: 'C',
        approvedManifestsPath: ptIdx,
        outDir: join(root, 'out-pt-verify-fail'),
        dryRun: true,
        maxCellChars: 58000,
        verifyApi: true,
        fetcher: (async () => Response.json({
          steps: [{ ordinal: 4, status: 'succeeded', result: { question_version: 'stale', rubric_version: 'stale' } }],
          attempts: [{ id: ATT_ID, ordinal: 4, status: 'succeeded' }],
        })) as any,
      })).rejects.toThrow('question_version/rubric_version');

      // 改派账号时 bundle_sha256 必须变化，拒绝复用旧 outDir
      const reassignedIdx = join(root, 'reassigned_index.json');
      await writeFile(reassignedIdx, JSON.stringify({
        schema: 'feishu-approved-manifests-v1',
        entries: [{
          track: 'C',
          table_id: 'C9C2',
          account_name: '其他律师',
          qid: 'CGJ9xpert101',
          record_id: 'recC9101',
          source_type: 'manual',
          manifest_path: packed.manifest,
          manifest_sha256: packed.manifest_sha256,
          protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' },
          authorized: true,
        }],
      }));
      await expect(runApprovedManifestsMode({
        track: 'C',
        approvedManifestsPath: reassignedIdx,
        outDir,
        dryRun: false,
        maxCellChars: 58000,
      })).rejects.toThrow('不同版本');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('E3-3 & E3-4 feishu_submit 与 feishu_blind_audit 真实脚本沙盒回归', () => {
  function makeMockPage(rowState: any) {
    return {
      async goto() {},
      async reload() {},
      async click() {},
      mouse: { async click() {}, async move() {} },
      keyboard: { async press() {}, async down() {}, async up() {}, async insertText() {} },
      async setInputFiles() {},
      async evaluate(fn: any, arg: any) {
        const src = String(fn);
        if (src.includes('切换账号') && src.includes('popover')) return '陈媛媛';
        if (src.includes('document.body.innerText')) return true;
        if (src.includes('ud__drawer__content__wrapper') && src.includes('fieldNames') && src.includes('attach-item-title')) {
          return {
            qid: rowState.qid,
            fieldNames: rowState.fieldNames,
            texts: rowState.texts,
            atts: rowState.atts,
            attOverflow: {},
            selects: rowState.selects,
          };
        }
        if (src.includes('fromRow') && src.includes('题目ID')) return rowState.qid;
        if (src.includes('bitable-card-edit-cell-editor-SingleSelect') && src.includes('fname')) {
          return rowState.selects[arg] ?? '';
        }
        if (src.includes('rows.length >= 6') && src.includes('doneVal')) return { rows: 10, doneVal: rowState.selects['题目是否完成'] };
        if (src.includes('role=menuitem') && src.includes('查看详情')) return true;
        if (src.includes('canvas') && src.includes('getBoundingClientRect')) return { x: 0, y: 0, w: 800, h: 600 };
        if (src.includes('ud__drawer__content__wrapper') && src.includes('b-select-option')) return [];
        if (src.includes('ud__drawer__content__wrapper') && src.includes('!d')) return true;
        return null;
      },
    };
  }

  test('blind_audit 区分 expect_empty（远端旧件计入 diffs）与 skip（不计入 diffs），核验空值保护列与证明长名列', async () => {
    const root = await mkdtemp(join(tmpdir(), 'audit-sandbox-'));
    try {
      const manifestPath = join(root, 'account.json');
      const outPath = join(root, 'audit.json');
      const cfgPath = join(root, 'cfg.json');
      const expectedTexts = {
        任务名称: 'T1', 任务类型: '核查', prompt: 'P', 考点rubric: 'R', 作答思路: 'A', '标准答案-文本': 'S',
      };
      await writeFile(manifestPath, JSON.stringify({
        profile_id: 'Profile 1',
        account_name: '陈媛媛',
        tables: [{
          table_id: 'C9C2',
          target_url: 'https://example.invalid',
          sidebar_table_name: 'C2',
          locate_mode: 'search_jump',
          proof_field_name: PROOF_FIELD_LONG_NAME,
          items: [
            {
              qid: 'CGJ9xpert1',
              manifest_sha256: 'a'.repeat(64),
              expected_fields: expectedTexts,
              expected_input_files: [{ name: '案卷.docx' }],
              expected_ref_files: [],
              expected_ref_policy: 'expect_empty',
              expected_proof_files: null,
              expected_proof_policy: 'skip',
              expected_protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' },
              expected_completion_status: '待返修',
            },
          ],
        }],
      }));
      await writeFile(cfgPath, JSON.stringify({
        accountManifestPath: manifestPath,
        spaceName: 'audit-test',
        expectedCompletion: '待返修',
        outPath,
      }));

      const liveRow = {
        qid: 'CGJ9xpert1',
        fieldNames: ['题目ID', '任务名称', '任务类型', 'prompt', '考点rubric', '作答思路', '标准答案-文本', '输入附件', '标准答案-附件', PROOF_FIELD_LONG_NAME, '二级行业', 'L1职业簇', 'L2职业', '题目是否完成'],
        texts: expectedTexts,
        atts: {
          输入附件: ['案卷.docx'],
          '标准答案-附件': ['残留旧标答.pdf'],
          [PROOF_FIELD_LONG_NAME]: ['旧证明.png'],
        },
        selects: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '被篡改非空', 题目是否完成: '待返修' },
      };
      const page = makeMockPage(liveRow);
      await runKitScript('feishu_blind_audit.mjs', { FEISHU_AUDIT_CONFIG: cfgPath }, async () => ({
        page: () => page,
        finish: async () => {},
      }));
      const report = JSON.parse(await readFile(outPath, 'utf8'));
      const comp = report.tables[0].comparisons[0];
      expect(comp.status).toBe('FAIL');
      expect(comp.refStatus).toBe('UNEXPECTED(1)');
      expect(comp.diffs).toContain('标准答案-附件(UNEXPECTED:1)');
      expect(comp.proofStatus).toBe('SKIPPED (not_modified, remote=1)');
      expect(comp.diffs.some((d: string) => d.startsWith('AI证明材料('))).toBe(false);
      expect(comp.diffs.some((d: string) => d.startsWith('L2职业('))).toBe(true);
      expect(comp.verification_scope).toBe('browser_attachment_names_only_not_remote_bytes_sha256');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('feishu_submit 写前拦截空值保护列篡改、默认拒绝覆盖既有证明附件、mark_done 拒绝内容不匹配', async () => {
    const root = await mkdtemp(join(tmpdir(), 'submit-sandbox-'));
    try {
      const inFile = join(root, '案卷.docx');
      const proofFile = join(root, '新证明.png');
      await writeFile(inFile, VALID_DOCX);
      await writeFile(proofFile, PNG_BYTES);
      const expectedTexts = {
        任务名称: 'T1', 任务类型: '核查', prompt: 'P', 考点rubric: 'R', 作答思路: 'A', '标准答案-文本': 'S',
      };
      const baseManifest = (extraItem: any = {}) => ({
        profile_id: 'Profile 1',
        account_name: '陈媛媛',
        tables: [{
          table_id: 'C9C2',
          target_url: 'https://example.invalid',
          sidebar_table_name: 'C2',
          locate_mode: 'search_jump',
          done_status: '返修完成',
          proof_field_name: PROOF_FIELD_LONG_NAME,
          items: [{
            qid: 'CGJ9xpert1',
            manifest_sha256: 'c'.repeat(64),
            expected_fields: expectedTexts,
            expected_input_files: [{ name: '案卷.docx', path: inFile, sha256: sha256Hex(VALID_DOCX) }],
            expected_ref_files: [],
            expected_ref_policy: 'expect_empty',
            expected_proof_files: [{ name: '新证明.png', path: proofFile, sha256: sha256Hex(PNG_BYTES) }],
            expected_proof_policy: 'replace',
            expected_protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' },
            ...extraItem,
          }],
        }],
      });

      const manifestPath = join(root, 'm.json');
      const cfgPath = join(root, 's.json');
      const statePath = join(root, 'state.json');

      // 1) 写前拦截保护列（L2 预期空但远端非空）
      await writeFile(manifestPath, JSON.stringify(baseManifest()));
      await writeFile(cfgPath, JSON.stringify({ accountManifestPath: manifestPath, mode: 'fill_and_selfcheck', spaceName: 's', createSpace: true, finishSpace: true, statePath }));
      const badProtectedPage = makeMockPage({
        qid: 'CGJ9xpert1',
        fieldNames: ['题目ID', PROOF_FIELD_LONG_NAME, '二级行业', 'L1职业簇', 'L2职业', '题目是否完成'],
        texts: expectedTexts,
        atts: { 输入附件: [], '标准答案-附件': [], [PROOF_FIELD_LONG_NAME]: [] },
        selects: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '非空', 题目是否完成: '待返修' },
      });
      await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cfgPath }, async () => ({
        page: () => badProtectedPage,
        finish: async () => {},
      }))).rejects.toThrow('PRE_WRITE_PROTECTED_FIELD_MISMATCH');

      // 2) 默认拒绝覆盖既有证明附件
      const existingProofPage = makeMockPage({
        qid: 'CGJ9xpert1',
        fieldNames: ['题目ID', PROOF_FIELD_LONG_NAME, '二级行业', 'L1职业簇', 'L2职业', '题目是否完成'],
        texts: expectedTexts,
        atts: { 输入附件: [], '标准答案-附件': [], [PROOF_FIELD_LONG_NAME]: ['原证明.png'] },
        selects: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '', 题目是否完成: '待返修' },
      });
      await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cfgPath }, async () => ({
        page: () => existingProofPage,
        finish: async () => {},
      }))).rejects.toThrow('PRE_WRITE_PROOF_OVERWRITE_REFUSED');

      // 3) mark_done 改状态前必须检查同版正文，不一致即阻断
      await writeFile(cfgPath, JSON.stringify({ accountManifestPath: manifestPath, mode: 'mark_done', doneStatus: '返修完成', spaceName: 's', createSpace: true, finishSpace: true, statePath }));
      const mismatchedTextPage = makeMockPage({
        qid: 'CGJ9xpert1',
        fieldNames: ['题目ID', '任务名称', '任务类型', 'prompt', '考点rubric', '作答思路', '标准答案-文本', '输入附件', '标准答案-附件', PROOF_FIELD_LONG_NAME, '二级行业', 'L1职业簇', 'L2职业', '题目是否完成'],
        texts: { ...expectedTexts, prompt: '被换稿的旧题面' },
        atts: { 输入附件: ['案卷.docx'], '标准答案-附件': [], [PROOF_FIELD_LONG_NAME]: ['新证明.png'] },
        selects: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '', 题目是否完成: '待返修' },
      });
      await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cfgPath }, async () => ({
        page: () => mismatchedTextPage,
        finish: async () => {},
      }))).rejects.toThrow('PRE_MARK_CONTENT_MISMATCH');

      // 4) P0: 首表已核验跳过时，次表仍必须校验登录账号（verifyAccount=true）；且不同 target_status 绝不误跳
      const twoTableManifest = join(root, 'two.json');
      const mSha2 = sha256Hex(Buffer.from(JSON.stringify({
        profile_id: 'Profile 1',
        account_name: '陈媛媛',
        tables: [
          {
            table_id: 'C9C1',
            target_url: 'https://example.invalid/1',
            sidebar_table_name: 'C1',
            locate_mode: 'search_jump',
            done_status: '',
            items: [{ qid: 'CGJ9xpert1', manifest_sha256: 'd'.repeat(64), expected_fields: expectedTexts, expected_input_files: [{ name: '案卷.docx', path: inFile, sha256: sha256Hex(VALID_DOCX) }], expected_protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' } }],
          },
          {
            table_id: 'C9C2',
            target_url: 'https://example.invalid/2',
            sidebar_table_name: 'C2',
            locate_mode: 'search_jump',
            done_status: '',
            items: [{ qid: 'CGJ9xpert2', manifest_sha256: 'e'.repeat(64), expected_fields: expectedTexts, expected_input_files: [{ name: '案卷.docx', path: inFile, sha256: sha256Hex(VALID_DOCX) }], expected_protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' } }],
          },
        ],
      })));
      await writeFile(twoTableManifest, JSON.stringify({
        profile_id: 'Profile 1',
        account_name: '陈媛媛',
        tables: [
          {
            table_id: 'C9C1',
            target_url: 'https://example.invalid/1',
            sidebar_table_name: 'C1',
            locate_mode: 'search_jump',
            done_status: '',
            items: [{ qid: 'CGJ9xpert1', manifest_sha256: 'd'.repeat(64), expected_fields: expectedTexts, expected_input_files: [{ name: '案卷.docx', path: inFile, sha256: sha256Hex(VALID_DOCX) }], expected_protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' } }],
          },
          {
            table_id: 'C9C2',
            target_url: 'https://example.invalid/2',
            sidebar_table_name: 'C2',
            locate_mode: 'search_jump',
            done_status: '',
            items: [{ qid: 'CGJ9xpert2', manifest_sha256: 'e'.repeat(64), expected_fields: expectedTexts, expected_input_files: [{ name: '案卷.docx', path: inFile, sha256: sha256Hex(VALID_DOCX) }], expected_protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' } }],
          },
        ],
      }));
      const realTwoSha = sha256Hex(await readFile(twoTableManifest));
      expect(mSha2).toBe(realTwoSha);
      const twoState = join(root, 'two_state.json');
      await writeFile(twoState, JSON.stringify({
        filled: {},
        marked_done: {},
        verified_accounts: {
          陈媛媛: {
            [`C9C1@${realTwoSha}@已完成`]: { manifest_sha256: realTwoSha, target_status: '已完成' },
          },
        },
        recovery: {},
      }));
      const twoCfg = join(root, 'two_cfg.json');
      await writeFile(twoCfg, JSON.stringify({
        accountManifestPath: twoTableManifest,
        mode: 'fill_and_mark',
        doneStatus: '已完成',
        resume: true,
        spaceName: 's2',
        createSpace: true,
        finishSpace: true,
        statePath: twoState,
      }));
      let avatarChecks = 0;
      const twoPage = makeMockPage({
        qid: 'CGJ9xpert2',
        fieldNames: ['题目ID', '二级行业', 'L1职业簇', 'L2职业', '题目是否完成'],
        texts: expectedTexts,
        atts: { 输入附件: [] },
        selects: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '篡改', 题目是否完成: '待返修' },
      });
      const origEval = twoPage.evaluate.bind(twoPage);
      twoPage.evaluate = async (fn: any, arg: any) => {
        if (String(fn).includes('切换账号') && String(fn).includes('popover')) avatarChecks++;
        return origEval(fn, arg);
      };
      await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: twoCfg }, async () => ({
        page: () => twoPage,
        finish: async () => {},
      }))).rejects.toThrow('PRE_WRITE_PROTECTED_FIELD_MISMATCH');
      expect(avatarChecks).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  function makeStatefulMockPage(rows: any[], opts: { failUpload?: (ctx: { qid: string; field: string; files: string[] }) => Error | null } = {}) {
    let curIdx = 0;
    let activeTextField = '';
    let activeAttachField = '';
    let pendingNavDir = '';
    let pendingOptionMap = new Map<string, string>();
    const events: string[] = [];
    const curRow = () => rows[curIdx];
    const baseName = (p: string) => p.split('/').pop() || p;

    return {
      events,
      rows,
      async goto(url: string) {
        events.push(`goto:${url}`);
        curIdx = 0;
        activeTextField = '';
        activeAttachField = '';
      },
      async reload() { events.push('reload'); },
      async click() {},
      mouse: {
        async move() {},
        async click(x: number, y: number) {
          if (x === 10 && y === 10 && pendingNavDir === 'prev') {
            curIdx = Math.max(0, curIdx - 1);
            pendingNavDir = '';
          } else if (x === 30 && y === 10 && pendingNavDir === 'next') {
            curIdx = Math.min(rows.length - 1, curIdx + 1);
            pendingNavDir = '';
          } else if (x === 500 && y === 500) {
            // open dropdown
          } else if (pendingOptionMap.has(`${x},${y}`)) {
            const picked = pendingOptionMap.get(`${x},${y}`)!;
            curRow().selects['题目是否完成'] = picked;
            events.push(`mark:${curRow().qid}:${picked}`);
            pendingOptionMap.clear();
          }
        },
      },
      keyboard: {
        async down() {},
        async up() {},
        async press(k: string) {
          if (k === 'Backspace' && activeTextField) {
            curRow().texts[activeTextField] = '';
          }
        },
        async insertText(t: string) {
          if (activeTextField) {
            curRow().texts[activeTextField] = (curRow().texts[activeTextField] || '') + t;
            events.push(`insert:${curRow().qid}:${activeTextField}`);
          }
        },
      },
      async setInputFiles(_sel: string, files: string[]) {
        const err = opts.failUpload?.({ qid: curRow().qid, field: activeAttachField, files });
        if (err) throw err;
        const list = curRow().atts[activeAttachField] || [];
        curRow().atts[activeAttachField] = [...list, ...files.map(baseName)];
        events.push(`upload:${curRow().qid}:${activeAttachField}:${files.map(baseName).join(',')}`);
      },
      async evaluate(fn: any, arg: any) {
        const src = String(fn);
        const r = curRow();
        if (src.includes('切换账号') && src.includes('popover')) return '陈媛媛';
        if (src.includes('document.body.innerText')) return true;
        if (src.includes('fromRow') && src.includes('题目ID')) return r.qid;
        if (src.includes('rows.length >= 6') && src.includes('doneVal')) return { rows: 12, doneVal: r.selects['题目是否完成'] };
        if (src.includes('ud__drawer__content__wrapper') && src.includes('fieldNames') && src.includes('attach-item-title')) {
          events.push(`snapshot:${r.qid}:${r.selects['题目是否完成']}`);
          return {
            qid: r.qid,
            fieldNames: r.fieldNames,
            texts: { ...r.texts },
            atts: Object.fromEntries(Object.entries(r.atts).map(([k, v]: any) => [k, [...v]])),
            attOverflow: {},
            selects: { ...r.selects },
          };
        }
        if (src.includes('direction') || (src.includes('btns[btns.length - 1]') && src.includes('btns[0]'))) {
          pendingNavDir = arg;
          return arg === 'next' ? (curIdx + 1 < rows.length ? { x: 30, y: 10 } : null) : (curIdx > 0 ? { x: 10, y: 10 } : null);
        }
        if (src.includes('bitable-card-edit-cell-editor-SingleSelect') && src.includes('fname')) {
          return r.selects[arg] ?? '';
        }
        if (src.includes('tx:') && src.includes('ty:') && src.includes('题目是否完成')) {
          return { tx: 500, ty: 500, lx: 50, ly: 50 };
        }
        if (src.includes('b-select-option')) {
          const optsList = r.doneOptions || ['未完成', '已完成', '待返修', '返修完成'];
          pendingOptionMap = new Map();
          return optsList.map((txt: string, i: number) => {
            const x = 600;
            const y = 100 + i * 30;
            pendingOptionMap.set(`${x},${y}`, txt);
            return { text: txt, x, y, vis: true };
          });
        }
        if (src.includes('Missing field:')) return undefined;
        if (src.includes('ex, ey, lx, ly')) {
          activeTextField = arg;
          return { ex: 200, ey: 200, lx: 60, ly: 60 };
        }
        if (src.includes('document.activeElement === ed')) return true;
        if (src.includes('replace(/\\u200b/g, "").trim()')) return r.texts[arg] || '';
        if (src.includes('Missing attach field:') && !src.includes('scrollIntoView')) {
          return [...(r.atts[arg] || [])];
        }
        if (src.includes('Missing attach field:') && src.includes('scrollIntoView')) {
          const list = r.atts[arg] || [];
          return list.length > 0 ? { x: 150, y: 150 } : null;
        }
        if (src.includes('delete-img')) {
          const list = r.atts[arg] || [];
          if (list.length > 0) {
            const removed = list.shift();
            events.push(`delete:${r.qid}:${arg}:${removed}`);
          }
          return undefined;
        }
        if (src.includes('t === "删除" || t === "确定"')) return [];
        if (src.includes('row.querySelector("button")')) {
          activeAttachField = arg;
          return { x: 180, y: 180 };
        }
        if (src.includes('class*=loading')) {
          return { titles: [...(r.atts[arg] || [])], loading: 0 };
        }
        if (src.includes('scrollIntoView')) return undefined;
        if (src.includes('bitable-card-field-label__name') && !src.includes('zone-container') && !src.includes('attach-item-title')) {
          return { x: 60, y: 60 };
        }
        if (src.includes('attach-item-title') && !src.includes('class*=loading')) {
          return [...(r.atts[arg] || [])];
        }
        if (src.includes('zone-container') && src.includes('fname')) return r.texts[arg] || '';
        if (src.includes('role=menuitem') && src.includes('查看详情')) return true;
        if (src.includes('canvas') && src.includes('getBoundingClientRect')) return { x: 0, y: 0, w: 800, h: 600 };
        return null;
      },
    };
  }

  test('feishu_submit 正路径 fill_and_mark 先核后标、target_status 变更不误跳、失败重试保留首次远端名且证明列同版幂等续跑', async () => {
    const root = await mkdtemp(join(tmpdir(), 'submit-positive-'));
    try {
      const inFile = join(root, '案卷.docx');
      const proofFile = join(root, '新证明.png');
      await writeFile(inFile, VALID_DOCX);
      await writeFile(proofFile, PNG_BYTES);
      const expectedTexts = {
        任务名称: 'T1', 任务类型: '核查', prompt: 'P', 考点rubric: 'R', 作答思路: 'A', '标准答案-文本': 'S',
      };
      const fieldNames = ['题目ID', '任务名称', '任务类型', 'prompt', '考点rubric', '作答思路', '标准答案-文本', '输入附件', '标准答案-附件', PROOF_FIELD_LONG_NAME, '二级行业', 'L1职业簇', 'L2职业', '题目是否完成'];
      const makeRow = (qid: string, initInput: string[], initProof: string[] = []) => ({
        qid,
        fieldNames,
        texts: { 任务名称: 'old', 任务类型: 'old', prompt: 'old', 考点rubric: 'old', 作答思路: 'old', '标准答案-文本': 'old' },
        atts: { 输入附件: [...initInput], '标准答案-附件': [], [PROOF_FIELD_LONG_NAME]: [...initProof] },
        selects: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '', 题目是否完成: '待返修' },
      });

      // (a) 完整 fill_and_mark 正路径：验证 先写保持待返修 -> reload 全核 -> 改返修完成 -> 再 reload 全核
      const mPos = join(root, 'm_pos.json');
      const sPos = join(root, 'state_pos.json');
      const cPos = join(root, 'cfg_pos.json');
      const proof = { name: '新证明.png', path: proofFile, size_bytes: PNG_BYTES.length, sha256: sha256Hex(PNG_BYTES) };
      const delivery = buildInputDelivery(root, 'approved_inputs', {
        manifest_sha256: '1'.repeat(64), expected_proof_files: [proof],
      }, [{name: '案卷.docx', path: inFile, size_bytes: VALID_DOCX.length, sha256: sha256Hex(VALID_DOCX)}]);
      const itemSha1 = delivery.manifest_sha256;
      await writeFile(mPos, JSON.stringify({
        profile_id: 'Profile 1',
        account_name: '陈媛媛',
        tables: [{
          table_id: 'C9C2',
          target_url: 'https://example.invalid/pos',
          sidebar_table_name: 'C2',
          locate_mode: 'search_jump',
          done_status: '返修完成',
          proof_field_name: PROOF_FIELD_LONG_NAME,
          items: [{
            qid: 'CGJ9xpert10',
            ...delivery,
            expected_fields: expectedTexts,
            expected_ref_files: [],
            expected_ref_policy: 'expect_empty',
            expected_proof_files: [proof],
            expected_proof_policy: 'replace',
            expected_protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' },
          }],
        }],
      }));
      const mPosSha = sha256Hex(await readFile(mPos));
      await writeFile(cPos, JSON.stringify({
        accountManifestPath: mPos,
        mode: 'fill_and_mark',
        fastMode: true,
        resume: true,
        spaceName: 'pos',
        createSpace: true,
        finishSpace: true,
        statePath: sPos,
      }));
      const posPage = makeStatefulMockPage([makeRow('CGJ9xpert10', ['旧卷.pdf'])]);
      const stale = JSON.parse(await readFile(mPos, 'utf8'));
      const original = stale.tables[0].items[0];
      const rejectStale = async () => {
        await writeFile(mPos, JSON.stringify(stale));
        await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cPos }, async () => ({
          page: () => posPage, finish: async () => {},
        }))).rejects.toThrow('INVALID_INPUT_ARCHIVE');
      };
      original.manifest_sha256 = delivery.source_manifest_sha256;
      await rejectStale();
      original.manifest_sha256 = 'f'.repeat(64);
      await rejectStale();
      original.manifest_sha256 = itemSha1;
      original.input_archive.members[0].name = '换件.docx';
      await rejectStale();
      original.input_archive.members[0].name = '案卷.docx';
      expect(posPage.events).toEqual([]);
      await writeFile(mPos, JSON.stringify(stale));
      await runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cPos }, async () => ({
        page: () => posPage,
        finish: async () => {},
      }));
      expect(posPage.rows[0].atts['输入附件']).toEqual([delivery.input_archive.name]);
      const gotoIdxBeforeMark = posPage.events.indexOf('mark:CGJ9xpert10:返修完成');
      expect(gotoIdxBeforeMark).toBeGreaterThan(0);
      const reloadCountBeforeMark = posPage.events.slice(0, gotoIdxBeforeMark).filter(e => e.startsWith('goto:')).length;
      const reloadCountAfterMark = posPage.events.slice(gotoIdxBeforeMark + 1).filter(e => e.startsWith('goto:')).length;
      expect(reloadCountBeforeMark).toBeGreaterThanOrEqual(2); // 初始进入 + 改状态前重载全核
      expect(reloadCountAfterMark).toBeGreaterThanOrEqual(1); // 改状态后重载全核

      const savedPos = JSON.parse(await readFile(sPos, 'utf8'));
      const rk1 = `C9C2:CGJ9xpert10@${itemSha1}`;
      expect(savedPos.filled[rk1]?.manifest_sha256).toBe(itemSha1);
      expect(savedPos.marked_done[rk1]).toMatchObject({ manifest_sha256: itemSha1, target_status: '返修完成' });
      expect(savedPos.verified_accounts['陈媛媛'][`C9C2@${mPosSha}@返修完成`]?.target_status).toBe('返修完成');

      // 用真实导出件与模拟页面生成的状态跨语言核账，避免两端各自自洽但摘要口径不一致。
      const ledger = join(root, 'ledger.json');
      const pendingLedger = JSON.stringify({records: [
        {table_id: 'C9C2', qid: 'CGJ9xpert10', exec_status: '已重出待提交'},
      ]});
      await writeFile(ledger, pendingLedger);
      const syncLedger = () => spawnSync('python3', ['-I', '-B', join(KIT_DIR, 'sync_account_ledger.py'),
        '--manifest', mPos, '--ledger', ledger, '--receipt', sPos, '--auditor-id', 'sandbox',
      ], {encoding: 'utf8'});
      const result = syncLedger();
      if (result.status !== 0) throw new Error(result.stderr + result.stdout);
      expect(JSON.parse(await readFile(ledger, 'utf8')).records[0].submitted_manifest_sha256).toBe(itemSha1);

      // 同版重新终核时，逐行标记仍在，但页面附件变化后刷新失败，旧通过记录不能用于回账。
      await writeFile(ledger, pendingLedger);
      const repeatCfg = JSON.parse(await readFile(cPos, 'utf8'));
      repeatCfg.mode = 'mark_done';
      await writeFile(cPos, JSON.stringify(repeatCfg));
      const repeatMark = () => runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cPos }, async () => ({
        page: () => posPage, finish: async () => {},
      }));
      posPage.rows[0].atts['输入附件'] = ['已替换.zip'];
      await expect(repeatMark()).rejects.toThrow('Self-check failed');
      const afterFailure = JSON.parse(await readFile(sPos, 'utf8'));
      expect(afterFailure.marked_done[rk1]).toEqual(savedPos.marked_done[rk1]);
      expect(afterFailure.verified_accounts['陈媛媛'][`C9C2@${mPosSha}@返修完成`]).toBeUndefined();
      const denied = syncLedger();
      expect(denied.status).toBe(2);
      expect(JSON.parse(denied.stdout).failed[0].reason).toBe('FINAL_VERIFICATION_MISSING_OR_MISMATCH');
      expect(await readFile(ledger, 'utf8')).toBe(pendingLedger);
      posPage.rows[0].atts['输入附件'] = [delivery.input_archive.name];
      await repeatMark();
      expect(syncLedger().status).toBe(0);

      // (b) 不同 target_status 续跑绝不因 verified_accounts 被误跳（以已完成为新目标，应因行已非待返修而显式拦停而非静默跳过）
      await writeFile(cPos, JSON.stringify({
        accountManifestPath: mPos,
        mode: 'fill_and_mark',
        fastMode: true,
        doneStatus: '已完成',
        resume: true,
        spaceName: 'pos2',
        createSpace: true,
        finishSpace: true,
        statePath: sPos,
      }));
      await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cPos }, async () => ({
        page: () => posPage,
        finish: async () => {},
      }))).rejects.toThrow('REFUSE TO EDIT PROTECTED ROW');

      // (c) 第 1 题上传证明后、第 2 题删除旧卷后上传失败 -> 重试时：
      //     1. 第 1 题同版证明列幂等跳过，不自锁于 PRE_WRITE_PROOF_OVERWRITE_REFUSED；
      //     2. 第 2 题 recovery 仍保留首次删前的 "原始旧卷.pdf"。
      const mRec = join(root, 'm_rec.json');
      const sRec = join(root, 'state_rec.json');
      const cRec = join(root, 'cfg_rec.json');
      const itemShaA = 'a'.repeat(64);
      const itemShaB = 'b'.repeat(64);
      await writeFile(mRec, JSON.stringify({
        profile_id: 'Profile 1',
        account_name: '陈媛媛',
        tables: [{
          table_id: 'C9C2',
          target_url: 'https://example.invalid/rec',
          sidebar_table_name: 'C2',
          locate_mode: 'search_jump',
          done_status: '返修完成',
          proof_field_name: PROOF_FIELD_LONG_NAME,
          items: [
            {
              qid: 'CGJ9xpert1',
              manifest_sha256: itemShaA,
              expected_fields: expectedTexts,
              expected_input_files: [{ name: '案卷.docx', path: inFile, sha256: sha256Hex(VALID_DOCX) }],
              expected_ref_files: [],
              expected_ref_policy: 'expect_empty',
              expected_proof_files: [{ name: '新证明.png', path: proofFile, sha256: sha256Hex(PNG_BYTES) }],
              expected_proof_policy: 'replace',
              expected_protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' },
            },
            {
              qid: 'CGJ9xpert2',
              manifest_sha256: itemShaB,
              expected_fields: expectedTexts,
              expected_input_files: [{ name: '案卷.docx', path: inFile, sha256: sha256Hex(VALID_DOCX) }],
              expected_ref_files: [],
              expected_ref_policy: 'expect_empty',
              expected_proof_files: [{ name: '新证明.png', path: proofFile, sha256: sha256Hex(PNG_BYTES) }],
              expected_proof_policy: 'replace',
              expected_protected_fields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' },
            },
          ],
        }],
      }));
      await writeFile(cRec, JSON.stringify({
        accountManifestPath: mRec,
        mode: 'fill_and_mark',
        fastMode: true,
        resume: true,
        spaceName: 'rec',
        createSpace: true,
        finishSpace: true,
        statePath: sRec,
      }));
      const recRows = [makeRow('CGJ9xpert1', ['一题旧卷.pdf']), makeRow('CGJ9xpert2', ['原始旧卷.pdf'])];
      let shouldFailRow2 = true;
      const recPage = makeStatefulMockPage(recRows, {
        failUpload: ({ qid, field }) => (shouldFailRow2 && qid === 'CGJ9xpert2' && field === '输入附件') ? new Error('SIMULATED_UPLOAD_DROP') : null,
      });
      await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cRec }, async () => ({
        page: () => recPage,
        finish: async () => {},
      }))).rejects.toThrow('SIMULATED_UPLOAD_DROP');

      const midState = JSON.parse(await readFile(sRec, 'utf8'));
      const rkB = `C9C2:CGJ9xpert2@${itemShaB}`;
      expect(midState.recovery[rkB].original_pre_existing_attachments['输入附件']).toEqual(['原始旧卷.pdf']);
      expect(midState.recovery[rkB].attachments['输入附件'].pre_existing_names).toEqual(['原始旧卷.pdf']);
      expect(midState.recovery[`C9C2:CGJ9xpert1@${itemShaA}`].attachments[PROOF_FIELD_LONG_NAME].status).toBe('uploaded');
      expect(recRows[0].atts[PROOF_FIELD_LONG_NAME]).toEqual(['新证明.png']);
      expect(recRows[1].atts['输入附件']).toEqual([]); // 已被删空待恢复
      expect(recRows[0].selects['题目是否完成']).toBe('待返修');
      expect(recRows[1].selects['题目是否完成']).toBe('待返修');

      // 第 2 次重试：不再失败，验证第 1 题证明列同版幂等跳过不自锁，第 2 题仍保留首次删前名，整表最终通过并标完成
      shouldFailRow2 = false;
      const retryLogs = await runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cRec }, async () => ({
        page: () => recPage,
        finish: async () => {},
      }));
      expect(retryLogs.some(l => l.includes('AI证明材料 SKIPPED (same-manifest already uploaded)'))).toBe(true);
      const finalState = JSON.parse(await readFile(sRec, 'utf8'));
      expect(finalState.recovery[rkB].original_pre_existing_attachments['输入附件']).toEqual(['原始旧卷.pdf']);
      expect(finalState.recovery[rkB].attachments['输入附件'].pre_existing_names).toEqual(['原始旧卷.pdf']);
      expect(finalState.recovery[rkB].attachments['输入附件'].status).toBe('uploaded');
      expect(recRows[0].selects['题目是否完成']).toBe('返修完成');
      expect(recRows[1].selects['题目是否完成']).toBe('返修完成');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('v2.4 加固回归：跨 Profile 混跑拦截、删旧未净拦截、attOverflow 判 FAIL、初态+质检列拦截与直接交付包端到端闭环', async () => {
    const { packDirectDeliveryManifests } = await import('./pack_direct_delivery_manifests');
    const root = await mkdtemp(join(tmpdir(), 'kit-v24-'));
    try {
      // 1) 跨 Profile 混跑硬拦截
      const mP1 = join(root, 'p1.json');
      const mP3 = join(root, 'p3.json');
      await writeFile(mP1, JSON.stringify({ profile_id: 'Profile 1', account_name: 'A', tables: [] }));
      await writeFile(mP3, JSON.stringify({ profile_id: 'Profile 3', account_name: 'B', tables: [] }));
      const cfgCross = join(root, 'cfg_cross.json');
      await writeFile(cfgCross, JSON.stringify({ accountManifestPaths: [mP1, mP3], mode: 'fill_and_mark', spaceName: 'x' }));
      await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cfgCross }, async () => ({
        page: () => makeStatefulMockPage([]), finish: async () => {},
      }))).rejects.toThrow('CROSS_PROFILE_FORBIDDEN');
      const cfgAuditCross = join(root, 'cfg_audit_cross.json');
      await writeFile(cfgAuditCross, JSON.stringify({ accountManifestPaths: [mP1, mP3], spaceName: 'x', outPath: join(root, 'a.json') }));
      await expect(runKitScript('feishu_blind_audit.mjs', { FEISHU_AUDIT_CONFIG: cfgAuditCross }, async () => ({
        page: () => makeStatefulMockPage([]), finish: async () => {},
      }))).rejects.toThrow('CROSS_PROFILE_FORBIDDEN');

      // 2) 直接交付包 + AI证明材料 ZIP -> 零重渲适配器 -> feishu_submit 沙盒 fill_and_mark -> sync_account_ledger 端到端闭环
      const pyScript = `
import hashlib, io, json, os, sys, zipfile
root = sys.argv[1]
inner_buf = io.BytesIO()
with zipfile.ZipFile(inner_buf, 'w') as iz:
    iz.writestr('卷一.pdf', b'%PDF-1.4 sample')
in_bytes = inner_buf.getvalue()
in_sha = hashlib.sha256(in_bytes).hexdigest()
in_name = f'输入附件-{in_sha[:16]}.zip'

dzip = os.path.join(root, 'BGJ8xpert9001-测试律师-直接交付包.zip')
fields = {
    '任务名称': 'v24端到端测试题',
    '任务类型': '执行审查',
    'prompt': '请审查',
    '考点rubric': '考点1',
    '作答思路': '思路1',
    '标准答案-文本': '答案1',
}
with zipfile.ZipFile(dzip, 'w') as z:
    z.writestr(f'输入附件/{in_name}', in_bytes)
    z.writestr('标准答案-附件/标答.pdf', b'%PDF-1.4 ref')
    z.writestr('飞书文本字段.json', json.dumps(fields, ensure_ascii=False))

p_inner = io.BytesIO()
with zipfile.ZipFile(p_inner, 'w') as pz:
    pz.writestr('AI证明材料（返修时提供对应数据原始资料截图）/01_卷一_第001页.jpg', b'\\xff\\xd8\\xff\\xe0jpg')
p_outer = os.path.join(root, 'batch-proof.zip')
with zipfile.ZipFile(p_outer, 'w') as oz:
    oz.writestr('batch/BGJ8xpert9001-测试律师/AI证明材料（返修时提供对应数据原始资料截图）.zip', p_inner.getvalue())
print(json.dumps({'dzip': dzip, 'p_outer': p_outer, 'in_name': in_name}))
`;
      const built = JSON.parse(spawnSync('python3', ['-I', '-B', '-c', pyScript, root], { encoding: 'utf8' }).stdout);
      const rosterPath = join(root, 'roster.json');
      await writeFile(rosterPath, JSON.stringify([{
        profile_id: 'Profile 6',
        table_id: 'B8',
        real: '测试律师',
        login: '陈媛媛',
        title: '豆包账号',
        access_status: 'OK',
        rows: [{
          qid: 'BGJ8xpert9001',
          recordId: 'rec9001',
          done: '已完成',
          passStatus: '完备性不通过',
          protectedFields: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '' },
          proofFieldName: PROOF_FIELD_LONG_NAME,
        }],
      }]));
      const outDir = join(root, 'packed_out');
      const packSum = packDirectDeliveryManifests({
        deliveryZips: [built.dzip],
        proofZips: [built.p_outer],
        liveRosterPath: rosterPath,
        outDir,
      });
      expect(packSum.readyCount).toBe(1);
      expect(packSum.pendingProof).toEqual([]);
      const manifestPath = packSum.accounts[0].manifest_path!;
      const manifestObj = JSON.parse(await readFile(manifestPath, 'utf8'));
      const item = manifestObj.tables[0].items[0];
      expect(manifestObj.tables[0].profile_id).toBe('Profile 6');
      expect(item.expected_initial_status).toBe('已完成');
      expect(item.expected_proof_policy).toBe('replace');
      expect(existsSync(packSum.anchorCheckPath)).toBe(true);

      // 跑 feishu_submit 沙盒 fill_and_mark（验证初态=已完成+质检列=完备性不通过可放行，且改态为 返修完成）
      const statePath = join(root, 'state_v24.json');
      const cfgRun = join(root, 'cfg_v24.json');
      await writeFile(cfgRun, JSON.stringify({
        accountManifestPath: manifestPath,
        mode: 'fill_and_mark',
        fastMode: true,
        resume: true,
        spaceName: 'v24',
        createSpace: true,
        finishSpace: true,
        statePath,
      }));
      const mockRow = {
        qid: 'BGJ8xpert9001',
        fieldNames: ['题目ID', '任务名称', '任务类型', 'prompt', '考点rubric', '作答思路', '标准答案-文本', '输入附件', '标准答案-附件', PROOF_FIELD_LONG_NAME, '二级行业', 'L1职业簇', 'L2职业', '题目是否完成', '1226题目状态'],
        texts: { 任务名称: 'old', 任务类型: 'old', prompt: 'old', 考点rubric: 'old', 作答思路: 'old', '标准答案-文本': 'old' },
        atts: { 输入附件: ['old.pdf'], '标准答案-附件': [], [PROOF_FIELD_LONG_NAME]: [] },
        selects: { 二级行业: '诉讼与仲裁', L1职业簇: '法律与合规', L2职业: '', 题目是否完成: '已完成', '1226题目状态': '完备性不通过' },
      };
      const v24Page = makeStatefulMockPage([mockRow]);
      const origEval = v24Page.evaluate;
      v24Page.evaluate = async (fn: any, arg: any) => {
        const res = await origEval(fn, arg);
        if (res && typeof res === 'object' && 'selects' in res && 'fieldNames' in res) {
          return { ...res, passField: '1226题目状态', passStatus: mockRow.selects['1226题目状态'] };
        }
        return res;
      };
      await runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cfgRun }, async () => ({
        page: () => v24Page, finish: async () => {},
      }));
      expect(mockRow.selects['题目是否完成']).toBe('返修完成');

      // 跑 sync_account_ledger.py 跨语言核账（含终态 audit.json）
      const ledgerPath = join(root, 'b8_ledger.json');
      const auditPath = join(root, 'final_audit.json');
      await writeFile(ledgerPath, JSON.stringify({
        records: [{ table_id: 'B8', qid: 'BGJ8xpert9001', record_id: 'rec9001', exec_status: '已上传飞书_状态回退待返修' }],
      }));
      await writeFile(auditPath, JSON.stringify({
        tables: [{
          table_id: 'B8',
          comparisons: [{ qid: 'BGJ8xpert9001', status: 'PASS', manifest_sha256: item.manifest_sha256, expectedDone: '返修完成' }],
        }],
      }));
      const syncRes = spawnSync('python3', ['-I', '-B', join(KIT_DIR, 'sync_account_ledger.py'),
        '--manifest', manifestPath, '--ledger', ledgerPath, '--receipt', statePath, '--audit', auditPath, '--auditor-id', 'aud-v24', '--done-status-map', 'B8=返修完成',
      ], { encoding: 'utf8' });
      if (syncRes.status !== 0) throw new Error(syncRes.stdout + syncRes.stderr);
      expect(JSON.parse(await readFile(ledgerPath, 'utf8')).records[0].exec_status).toBe('已提交飞书');

      // 3) 质检列为 "题目通过" 时即使初态符合也必须硬拦截
      mockRow.selects['题目是否完成'] = '已完成';
      mockRow.selects['1226题目状态'] = '题目通过';
      const cfgBlocked = join(root, 'cfg_blocked.json');
      await writeFile(cfgBlocked, JSON.stringify({
        accountManifestPath: manifestPath,
        mode: 'fill_and_mark',
        fastMode: true,
        resume: false,
        spaceName: 'v24b',
        createSpace: true,
        finishSpace: true,
        statePath: join(root, 'state_blocked.json'),
      }));
      await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cfgBlocked }, async () => ({
        page: () => v24Page, finish: async () => {},
      }))).rejects.toThrow('REFUSE TO EDIT PASSED ROW');

      // 4) 缺失证明 ZIP 的题目必须进 pendingProof，绝不静默跳过
      const dryNoProof = packDirectDeliveryManifests({
        deliveryZips: [built.dzip],
        proofZips: [],
        liveRosterPath: rosterPath,
        outDir: join(root, 'unused'),
        dryRun: true,
      });
      expect(dryNoProof.readyCount).toBe(0);
      expect(dryNoProof.pendingProof).toEqual(['BGJ8xpert9001-测试律师']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('v2.6 红队加固回归：多租户命名空间、空 title 拒绝、fill_and_selfcheck 跳过与按模式清核、allowRevertStatus 门控、池绑定与作者校验、blind_audit initial', async () => {
    const { packDirectDeliveryManifests } = await import('./pack_direct_delivery_manifests');
    const root = await mkdtemp(join(tmpdir(), 'kit-v26-'));
    try {
      const inFile = join(root, '案卷.docx');
      await writeFile(inFile, VALID_DOCX);
      const expectedTexts = {
        任务名称: 'T26', 任务类型: '执行审查', prompt: 'P26', 考点rubric: 'R26', 作答思路: 'A26', '标准答案-文本': 'S26',
      };
      const fieldNames = ['题目ID', '任务名称', '任务类型', 'prompt', '考点rubric', '作答思路', '标准答案-文本', '输入附件', '标准答案-附件', PROOF_FIELD_LONG_NAME, '二级行业', 'L1职业簇', 'L2职业', '题目是否完成'];

      // 1) feishu_submit 拒绝真实 DOM 对象空 title（targetTitle='豆包账号'）
      const mObj = join(root, 'm_obj.json');
      const sObj = join(root, 's_obj.json');
      const cObj = join(root, 'c_obj.json');
      await writeFile(mObj, JSON.stringify({
        profile_id: 'Profile 3',
        account_name: 'EGW-九盈-谢德武',
        account_title: '豆包账号',
        tables: [{
          table_id: 'B8',
          target_url: 'https://example.invalid/b8',
          sidebar_table_name: 'B8',
          locate_mode: 'drawer_scan',
          done_status: '返修完成',
          items: [{
            qid: 'BGJ8xpert1',
            manifest_sha256: '1'.repeat(64),
            expected_fields: expectedTexts,
            expected_input_files: [{ name: '案卷.docx', path: inFile, sha256: sha256Hex(VALID_DOCX) }],
            expected_protected_fields: { 二级行业: '', L1职业簇: '', L2职业: '' },
            expected_initial_status: '已完成',
          }],
        }],
      }));
      await writeFile(cObj, JSON.stringify({
        accountManifestPath: mObj, mode: 'fill_and_selfcheck', fastMode: true, resume: true, spaceName: 'v26a', createSpace: true, finishSpace: true, statePath: sObj,
      }));
      const emptyTitlePage = makeStatefulMockPage([{
        qid: 'BGJ8xpert1', fieldNames, texts: expectedTexts, atts: { 输入附件: ['案卷.docx'], '标准答案-附件': [] }, selects: { 二级行业: '', L1职业簇: '', L2职业: '', 题目是否完成: '已完成' },
      }]);
      const origEval1 = emptyTitlePage.evaluate;
      emptyTitlePage.evaluate = async (fn: any, arg: any) => {
        if (String(fn).includes('切换账号') && String(fn).includes('popover')) return { name: 'EGW-九盈-谢德武', title: '' };
        return origEval1(fn, arg);
      };
      await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cObj }, async () => ({
        page: () => emptyTitlePage, finish: async () => {},
      }))).rejects.toThrow('Switch menu item missing');

      // 2) fill_and_selfcheck 表级跳过（命中 scoped verified_filled）；mark_done 重入仅清 verified_accounts 不清 verified_filled
      const mObjSha = sha256Hex(await readFile(mObj));
      const scopedKey = 'Profile 3::EGW-九盈-谢德武::豆包账号';
      await writeFile(sObj, JSON.stringify({
        filled: {},
        marked_done: {},
        verified_filled: {
          [scopedKey]: { [`B8@${mObjSha}@已完成`]: { manifest_sha256: mObjSha, target_status: '已完成', profile_id: 'Profile 3', account_title: '豆包账号' } },
        },
        verified_accounts: {
          [scopedKey]: { [`B8@${mObjSha}@返修完成`]: { manifest_sha256: mObjSha, target_status: '返修完成', profile_id: 'Profile 3', account_title: '豆包账号' } },
        },
        recovery: {},
      }));
      const skipLogs = await runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cObj }, async () => ({
        page: () => emptyTitlePage, finish: async () => {},
      }));
      expect(skipLogs.some(l => l.includes('SKIP VERIFIED FILLED'))).toBe(true);

      // 3) allowRevertStatus 未开启时，job.expectedCurrentStatus 不能放宽单题 expected_initial_status
      await writeFile(cObj, JSON.stringify({
        accountManifestPath: mObj, mode: 'mark_done', doneStatus: '待返修', expectedCurrentStatus: ['返修完成', '已完成'], fastMode: true, resume: true, spaceName: 'v26b', createSpace: true, finishSpace: true, statePath: sObj,
      }));
      const wrongStatusPage = makeStatefulMockPage([{
        qid: 'BGJ8xpert1', fieldNames, texts: expectedTexts, atts: { 输入附件: ['案卷.docx'], '标准答案-附件': [] }, selects: { 二级行业: '', L1职业簇: '', L2职业: '', 题目是否完成: '返修完成' },
      }]);
      const origEval2 = wrongStatusPage.evaluate;
      wrongStatusPage.evaluate = async (fn: any, arg: any) => {
        if (String(fn).includes('切换账号') && String(fn).includes('popover')) return { name: 'EGW-九盈-谢德武', title: '豆包账号' };
        return origEval2(fn, arg);
      };
      await expect(runKitScript('feishu_submit.mjs', { FEISHU_SUBMIT_CONFIG: cObj }, async () => ({
        page: () => wrongStatusPage, finish: async () => {},
      }))).rejects.toThrow('PRE_MARK_CONTENT_MISMATCH');
      const stateAfterMarkFail = JSON.parse(await readFile(sObj, 'utf8'));
      expect(stateAfterMarkFail.verified_accounts[scopedKey][`B8@${mObjSha}@返修完成`]).toBeUndefined();
      expect(stateAfterMarkFail.verified_filled[scopedKey][`B8@${mObjSha}@已完成`]).toBeDefined();

      // 4) blind_audit expectedCompletion="initial" 取单题初态并输出 account_title / verified_title
      const auditOut = join(root, 'audit_v26.json');
      const auditCfg = join(root, 'audit_cfg_v26.json');
      await writeFile(auditCfg, JSON.stringify({ accountManifestPath: mObj, spaceName: 'aud26', expectedCompletion: 'initial', outPath: auditOut }));
      const auditPage = makeMockPage({
        qid: 'BGJ8xpert1', fieldNames, texts: expectedTexts, atts: { 输入附件: ['案卷.docx'], '标准答案-附件': [] }, selects: { 二级行业: '', L1职业簇: '', L2职业: '', 题目是否完成: '已完成' },
      });
      const origEval3 = auditPage.evaluate.bind(auditPage);
      auditPage.evaluate = async (fn: any, arg: any) => {
        const s = String(fn);
        if (s.includes('切换账号') && s.includes('popover')) return { name: 'EGW-九盈-谢德武', title: '豆包账号' };
        if (s.includes('btns[btns.length - 1]') && s.includes('btns[0]')) return { ok: false };
        return origEval3(fn, arg);
      };
      await runKitScript('feishu_blind_audit.mjs', { FEISHU_AUDIT_CONFIG: auditCfg }, async () => ({
        page: () => auditPage, finish: async () => {},
      }));
      const auditRep = JSON.parse(await readFile(auditOut, 'utf8'));
      expect(auditRep.account_title).toBe('豆包账号');
      expect(auditRep.verified_title).toBe('豆包账号');
      expect(auditRep.tables[0].comparisons[0].status).toBe('PASS');
      expect(auditRep.tables[0].comparisons[0].expectedDone).toBe('已完成');

      // 5) pack_direct_delivery_manifests: 命名空间含 account_title、池绑定与实扫冲突抛错、cp:lastModifiedBy/空 dc:creator 拦截、prompt 同源案号识别
      const pyBuildPool = `
import hashlib, io, json, os, sys, zipfile
root = sys.argv[1]
def make_zip(prefix, prompt_text, creator, last_mod):
    inner_buf = io.BytesIO()
    with zipfile.ZipFile(inner_buf, 'w') as iz:
        iz.writestr('卷一.pdf', b'%PDF-1.4 p')
    in_bytes = inner_buf.getvalue()
    in_sha = hashlib.sha256(in_bytes).hexdigest()
    in_name = f'输入附件-{in_sha[:16]}.zip'
    doc_buf = io.BytesIO()
    with zipfile.ZipFile(doc_buf, 'w') as dz:
        core = f'<cp:coreProperties><dc:creator>{creator}</dc:creator><cp:lastModifiedBy>{last_mod}</cp:lastModifiedBy></cp:coreProperties>'
        dz.writestr('docProps/core.xml', core.encode('utf-8'))
    dzip = os.path.join(root, f'{prefix}-直接交付包.zip')
    fields = {'任务名称': '池题', '任务类型': '执行审查', 'prompt': prompt_text, '考点rubric': 'R', '作答思路': 'A', '标准答案-文本': 'S'}
    with zipfile.ZipFile(dzip, 'w') as z:
        z.writestr(f'输入附件/{in_name}', in_bytes)
        z.writestr('标准答案-附件/意见.docx', doc_buf.getvalue())
        z.writestr('飞书文本字段.json', json.dumps(fields, ensure_ascii=False))
    return dzip

p_outer = os.path.join(root, 'pool-proof.zip')
with zipfile.ZipFile(p_outer, 'w') as oz:
    for pfx in ('P9池001', 'P9池002', 'P9池003'):
        pi = io.BytesIO()
        with zipfile.ZipFile(pi, 'w') as pz:
            pz.writestr('AI证明材料/01.jpg', b'\\xff\\xd8\\xff\\xe0jpg')
        oz.writestr(f'b/{pfx}/AI证明材料.zip', pi.getvalue())

z1 = make_zip('P9池001', '涉及执异1234号', '甲', '甲')
z2 = make_zip('P9池002', '涉及执异1234号', '甲', '甲')
z3 = make_zip('P9池003', '普通案件', '甲', '错人')
print(json.dumps({'z1': z1, 'z2': z2, 'z3': z3, 'p_outer': p_outer}))
`;
      const pb = JSON.parse(spawnSync('python3', ['-I', '-B', '-c', pyBuildPool, root], { encoding: 'utf8' }).stdout);
      const bindingPath = join(root, 'bindings.json');
      await writeFile(bindingPath, JSON.stringify([
        { pool_prefix: 'P9池001', profile_id: 'Profile 6', account_name: 'EGW-博坤-甲', account_title: '豆包账号', ledger_account_name: '甲', real_name: '甲', table_id: 'B9', qid: 'BGJ9xpert1' },
        { pool_prefix: 'P9池002', profile_id: 'Profile 6', account_name: 'EGW-博坤-甲', account_title: '豆包账号', ledger_account_name: '甲', real_name: '甲', table_id: 'B9', qid: 'BGJ9xpert2' },
        { pool_prefix: 'P9池003', profile_id: 'Profile 6', account_name: 'EGW-博坤-甲', account_title: '豆包账号', ledger_account_name: '甲', real_name: '甲', table_id: 'B9', qid: 'BGJ9xpert3' },
      ]));
      const rosterOk = join(root, 'roster_ok.json');
      await writeFile(rosterOk, JSON.stringify([{
        profile_id: 'Profile 6', table_id: 'B9', real: '甲', login: 'EGW-博坤-甲', title: '豆包账号', access_status: 'OK',
        rows: [
          { qid: 'BGJ9xpert1', done: '待返修', passStatus: 'AI率不通过', protectedFields: { 二级行业: '', L1职业簇: '', L2职业: '' } },
          { qid: 'BGJ9xpert2', done: '待返修', passStatus: 'AI率不通过', protectedFields: { 二级行业: '', L1职业簇: '', L2职业: '' } },
          { qid: 'BGJ9xpert3', done: '待返修', passStatus: 'AI率不通过', protectedFields: { 二级行业: '', L1职业簇: '', L2职业: '' } },
        ],
      }]));
      const poolSum = packDirectDeliveryManifests({
        deliveryZips: [pb.z1, pb.z2, pb.z3],
        proofZips: [pb.p_outer],
        poolBindingPath: bindingPath,
        liveRosterPath: rosterOk,
        outDir: join(root, 'pool_out'),
      });
      expect(poolSum.readyCount).toBe(2);
      expect(poolSum.authorMismatches).toHaveLength(1);
      expect(poolSum.authorMismatches[0].creators[0]).toContain('cp:lastModifiedBy=错人');
      expect(poolSum.sameAccountSimilarCases).toHaveLength(1);
      expect(poolSum.sameAccountSimilarCases[0].reason).toContain('执异1234号');
      expect(poolSum.accounts[0].manifest_path).toContain('account_Profile_6_EGW-博坤-甲_豆包账号.json');

      const rosterBad = join(root, 'roster_bad.json');
      await writeFile(rosterBad, JSON.stringify([{
        profile_id: 'Profile 5', table_id: 'B9', real: '甲', login: 'EGW-博坤-甲', title: '其他租户', access_status: 'OK',
        rows: [{ qid: 'BGJ9xpert1', done: '待返修', passStatus: 'AI率不通过', protectedFields: { 二级行业: '', L1职业簇: '', L2职业: '' } }],
      }]));
      expect(() => packDirectDeliveryManifests({
        deliveryZips: [pb.z1],
        proofZips: [pb.p_outer],
        poolBindingPath: bindingPath,
        liveRosterPath: rosterBad,
        outDir: join(root, 'pool_bad'),
        dryRun: true,
      })).toThrow('POOL_BINDING_LIVE_MISMATCH');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
