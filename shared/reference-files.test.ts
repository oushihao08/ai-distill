/**
 * 职责：验证 shared/reference-files.ts 与 server/document-generation/{xlsx,reference-files}.ts 公式缓存契约。
 * 边界：纯内存解析与 OOXML 生成校验，不启动子进程、不读写数据库或外部网络。
 */
import { expect, test } from 'bun:test';
import { buildXlsx } from '../server/document-generation/xlsx';
import { renderReferenceFiles } from '../server/document-generation/reference-files';
import { listZipEntries } from '../server/materials/raw-package-inspector';
import { parseReferenceFiles } from './reference-files';

test('公开分件属性只接受三个业务字段，变更只更新对应分件的版本',async()=>{
  const doc={name:'函.docx',pdf:false,paragraphs:[1]};
  const properties={title:'确认函',subject:'甲&乙',description:'核对<金额>'};
  const book={name:'核算.xlsx',pdf:false,sheets:[{name:'核算',columns:['净额'],rows:[[1]]}],properties};
  for(const invalid of [{author:'甲'},{created:'2020-01-01'},{description:' '},{subject:'x\ny'}]){
    expect(()=>parseReferenceFiles([{...doc,properties:{...properties,...invalid}}],'正文')).toThrow('properties');
  }
  const first=await renderReferenceFiles('正文',[doc,book]);
  const prior={read:(name:string)=>Buffer.from(first.find(f=>f.name===name)!.bytes),sameRenderer:true,
    versions:new Map(first.map(f=>[f.name,f.office!])),propertiesVersion:3};
  const next=await renderReferenceFiles('正文',[{...doc,properties},book],prior);
  expect(next[0].office?.revision).toBe(2);
  expect(next[1].bytes).toEqual(prior.read(book.name));
  for(const f of next){
    const core=listZipEntries(Buffer.from(f.bytes)).get('docProps/core.xml')!().toString();
    expect(core).toContain('<dc:title>确认函</dc:title>');
    expect(core).toContain('<dc:subject>甲&amp;乙</dc:subject>');
    expect(core).toContain('<dc:description>核对&lt;金额&gt;</dc:description>');
    expect(core).toContain('<dc:creator/>');
  }
});

test('parseReferenceFiles 与 renderReferenceFiles 支持数值、文本、布尔及 null 公式 cached_value 离线直显', async () => {
  const files = [
    {
      name: '查控与计息簿.xlsx',
      pdf: false,
      sheets: [
        {
          name: '查控跟进',
          columns: ['余额', '处置状态', '是否超期', '空字符串', '空缓存', '金额倍算'],
          rows: [
            [
              0,
              { formula: 'IF(A2>0,"立即续冻","待核 <原件>")', cached_value: '待核 <原件>' },
              { formula: 'A2>0', cached_value: false },
              { formula: 'IF(A2>0,"有","")', cached_value: '' },
              { formula: 'A2*2', cached_value: null },
              { formula: 'ROUND(A2*1.05,2)', cached_value: 0 },
            ],
            [
              500.25,
              { formula: 'IF(A3>0," 补查 ","留查")', cached_value: ' 补查 ' },
              { formula: 'A3>0', cached_value: true },
              { formula: 'IF(A3>0,"#19正常行号","")', cached_value: '#19正常行号' },
              { formula: 'A3*2', cached_value: 1000.5 },
              { formula: 'ROUND(A3*1.05,2)', cached_value: 525.26 },
            ],
          ],
        },
      ],
    },
  ];

  const parsed = parseReferenceFiles(files, '核对说明');
  expect(parsed).toHaveLength(1);

  const rendered = await renderReferenceFiles('核对说明', files);
  expect(rendered).toHaveLength(1);
  const sheetXml = listZipEntries(Buffer.from(rendered[0]!.bytes))
    .get('xl/worksheets/sheet1.xml')!()
    .toString('utf8');

  expect(sheetXml).toContain('t="str"><f>IF(A2&gt;0,&quot;立即续冻&quot;,&quot;待核 &lt;原件&gt;&quot;)</f><v xml:space="preserve">待核 &lt;原件&gt;</v>');
  expect(sheetXml).toContain('t="b"><f>A2&gt;0</f><v>0</v>');
  expect(sheetXml).toContain('t="str"><f>IF(A2&gt;0,&quot;有&quot;,&quot;&quot;)</f><v></v>');
  expect(sheetXml).toContain('<f>A2*2</f></c>');
  expect(sheetXml).toContain('<f>ROUND(A2*1.05,2)</f><v>0</v>');
  expect(sheetXml).toContain('t="str"><f>IF(A3&gt;0,&quot; 补查 &quot;,&quot;留查&quot;)</f><v xml:space="preserve"> 补查 </v>');
  expect(sheetXml).toContain('t="b"><f>A3&gt;0</f><v>1</v>');
  expect(sheetXml).toContain('t="str"><f>IF(A3&gt;0,&quot;#19正常行号&quot;,&quot;&quot;)</f><v>#19正常行号</v>');
});

test('parseReferenceFiles 与 buildXlsx 拦截公式错误码、控制字符、非有限数与超长文本缓存', () => {
  const invalidCaches: unknown[] = [
    '#VALUE!',
    '#value!',
    ' #REF! ',
    '#NAME?',
    '#DIV/0!',
    '#N/a',
    '#NUM!',
    '#NULL!',
    '#CALC!',
    '#SPILL!',
    '\f',
    ' \x0b ',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '甲'.repeat(30_001),
    '含控制符\u0000',
    { nested: 1 },
  ];

  for (const bad of invalidCaches) {
    expect(() =>
      parseReferenceFiles(
        [
          {
            name: '错误簿.xlsx',
            pdf: false,
            sheets: [{ name: '表1', columns: ['列1'], rows: [[{ formula: 'IF(1,1,0)', cached_value: bad }]] }],
          },
        ],
        '说明',
      ),
    ).toThrow();

    expect(() =>
      buildXlsx([
        {
          name: '表1',
          columns: ['列1'],
          rows: [{ 列1: { formula: 'IF(1,1,0)', cached_value: bad as any } }],
        },
      ]),
    ).toThrow();
  }
});
