/** 职责：验证重复扫描噪声的精确删除范围及业务数字/日期/表格保留边界；不调用数据库或模型。 */
import {expect,test} from 'bun:test';
import {cleanScanNoisePages,purifyMaterialText,purifyMaterialTextWithReport,type ScanNoisePage} from './scan-noise';
import {documentBlocksToText} from './document-structure';
const cleanText=(text:string)=>documentBlocksToText(cleanScanNoisePages([page(1,[text])]).pages[0]!.blocks);
const page=(n:number,texts:string[]):ScanNoisePage=>({file_id:'f',page:n,blocks:texts.map((text,i)=>({id:`p${n}-${i}`,kind:'paragraph',text}))});
test('cleans repeated scanner signatures and adjacent page-corner fragments, retaining business date prefix',()=>{
 const pages=[page(1,['业务事实：款项18836元，2025-03-26。','8836\\_2025-03-26 15:27:50','00!','1']),page(2,['业务事实','8836\\_2025-03-26 15:27:51','002','1']),page(3,['业务事实','2022/2/9 8836 2025-03-26 15:27:52','003'])];
 const before=JSON.stringify(pages),out=cleanScanNoisePages(pages),text=out.pages.map(p=>documentBlocksToText(p.blocks)).join('\n');
 expect(text).not.toContain('15:27');expect(text).not.toContain('00!');expect(text).toContain('款项18836元，2025-03-26');expect(text).toContain('2022/2/9');expect(JSON.stringify(pages)).toBe(before);
 for(const edit of out.edits){const original=pages.find(p=>p.page===edit.page)!;expect(documentBlocksToText(original.blocks).slice(edit.start,edit.end)).toBe(edit.source_text);}
});
test('preserves unproven numeric lines while removing explicit watermarks',()=>{
 const pages=[page(1,['2025-03-26 15:27:50','8836_2025-03-26 15:27:50','1','10000']),page(2,['记录8836_2025-03-26 15:27:51作为业务流水号','2'])];
 pages[1]!.blocks.push({id:'table',kind:'table',rows:[{cells:[{text:'8836_2025-03-26 15:27:51'},{text:'2'}]}]});
 const out=cleanScanNoisePages(pages),text=out.pages.map(p=>documentBlocksToText(p.blocks)).join('\n');
 expect(text).toContain('2025-03-26 15:27:50');expect(text).toContain('记录8836_2025-03-26 15:27:51作为业务流水号');
 expect(text).toMatch(/^10000$/m);expect((out.pages[1]!.blocks.at(-1) as any).rows[0].cells[1].text).toBe('2');
});
test('removes only standalone scanner-brand lines at page edges',()=>{
 const input=[page(1,['扫描全能王','合同约定使用扫描全能王归档','正文金额130069元','CS 扫描全能王 3亿人都在用的扫描App']),page(2,['正文','3亿人都在用的扫描App'])];
 const output=cleanScanNoisePages(input);
 const texts=output.pages.map(p=>documentBlocksToText(p.blocks));
 expect(texts[0]).toContain('合同约定使用扫描全能王归档');
 expect(texts[0]).toContain('正文金额130069元');
 expect(texts[0]).not.toContain('CS 扫描全能王');
 expect(texts[1]).not.toContain('3亿人都在用的扫描App');
 expect(output.edits).toHaveLength(3);
});
test('removes empty trailing OCR fences without deleting source code or JSON text',()=>{
 const input=[page(1,['正文','```markdown','```']),page(2,['原件中的代码示例','```json','{"amount":130069}','```'])];
 const output=cleanScanNoisePages(input);
 expect(documentBlocksToText(output.pages[0]!.blocks)).toBe('正文\n\n');
 expect(documentBlocksToText(output.pages[1]!.blocks)).toContain('{"amount":130069}');
 expect(output.edits).toHaveLength(2);
});
test('cross-page corner evidence removes page numbers, preserving other numeric fields',()=>{
 const pages=[1,2,3].map(n=>page(n,['12345','付款金额','1000',String(n).padStart(3,'0')]));
 for(const p of pages)p.blocks.unshift({id:'stamp',kind:'paragraph',text:`8836_2025-03-26 15:27:5${p.page}`});
 const out=cleanScanNoisePages(pages);expect(out.edits).toHaveLength(6);
 for(const p of out.pages){expect(documentBlocksToText(p.blocks)).toContain('付款金额\n1000');expect(documentBlocksToText(p.blocks)).toContain('12345');}
});


test('recognizes truncated scan times and removes overlay prefix only, preserving following postal heading',()=>{
 const pages=[page(1,['8836_2025-03-26 15:27','正文']),page(2,['8836_2025-03-26 15:27:51 EMS邮政记录','正文'])];
 const out=cleanScanNoisePages(pages);
 expect(out.edits).toHaveLength(2);expect(documentBlocksToText(out.pages[1]!.blocks)).toContain('EMS邮政记录');expect(documentBlocksToText(out.pages[0]!.blocks)).not.toContain('2025-03-26');
});
test('removes explicit OCR placeholders in paragraphs and tables without deleting business text',()=>{
 const pages=[page(1,['正文[QR Code]继续','[Image]','无法识别','法院说明无法识别原因，金额334666元，日期2025-05-23。'])];
 pages[0]!.blocks.push({id:'table',kind:'table',rows:[{cells:[{text:'[Barcode] [Bar Code]'},{text:'无法识别'},{text:'10000元'}]}]});
 const text=cleanScanNoisePages(pages).pages.map(p=>documentBlocksToText(p.blocks)).join('\n');
 expect(text).not.toMatch(/\[(?:QR Code|Image|Barcode|Bar Code)\]/);expect(text).toContain('正文继续');
 expect(text).toContain('法院说明无法识别原因，金额334666元，日期2025-05-23。');expect(text).toContain('10000元');
 expect(text.match(/无法识别/g)).toHaveLength(1);
});
test('structured cleanup preserves number-only lines without structural evidence',()=>{
 const text='正文[NO TEXT][NO_TEXT][No text detected][UNREADABLE]\r\n1\r\n234\r\n221\r\n-1-\r\n-22-\r\n[证据1] 334666元\r\n本金：\r\n334666\r\n1、请求\r\n-1.5元\r\n43****33';
 const cleaned=cleanText(text);
 expect(cleaned).toBe('正文\r\n1\r\n234\r\n221\r\n-1-\r\n-22-\r\n[证据1] 334666元\r\n本金：\r\n334666\r\n1、请求\r\n-1.5元\r\n43****33');
 expect(cleanText(cleaned)).toBe(cleaned);
});
test('recognizes a small fixed set of scanner timestamp forms, deleting only matched fragments',()=>{
 for(const stamp of ['4751 2025-04-25 15:24:08','4751_2025/04/25 15:24:08','4751\\_2025.04.25 15：24：08','4751_2025-04-25T15:24:08.123','扫描时间：2025年4月25日 15:24:08']){
  expect(cleanText(`前文 ${stamp} 后文`)).toBe('前文  后文');
 }
 expect(cleanText('开庭时间2025-04-25 15:24:08，金额4751元')).toBe('开庭时间2025-04-25 15:24:08，金额4751元');
});

test('preserves unlabelled split business amounts, terms and identifiers in single-field and multi-block inputs',()=>{
 const texts=['欠款','20000','元','期限','12','个月','证据号码','8836','份数','4'];
 const input=texts.join('\n');
 expect(cleanText(input)).toBe(input);
 const source=[page(1,texts)],before=JSON.stringify(source),out=cleanScanNoisePages(source);
 expect(out.edits).toHaveLength(0);expect(documentBlocksToText(out.pages[0]!.blocks)).toBe(input);expect(JSON.stringify(source)).toBe(before);
});

test('fixed cleanup never spans neighboring table or list fields',()=>{
 const pages:ScanNoisePage[]=[{file_id:'f',page:1,blocks:[{id:'table',kind:'table',rows:[{cells:[{text:'706'},{text:'2020.8.21 15:07'},{text:'[NO TEXT]'},{text:'4751_2025-04-25 15:24:08'}]}]},{id:'list',kind:'list',items:['[NO','TEXT]','[QR Code]']}]}];
 const out=cleanScanNoisePages(pages);
 expect(documentBlocksToText(out.pages[0]!.blocks)).toBe('706\t2020.8.21 15:07\t\t\n[NO\nTEXT]\n');
 expect(out.edits.every(edit=>!edit.source_text.includes('\t'))).toBe(true);
 expect(cleanScanNoisePages(out.pages).edits).toHaveLength(0);
});

test('only removes a barcode number when the entire line identifies a scanner barcode object',()=>{
 const source=[page(1,['57660 [Barcode]','合同编号57660 [Barcode]，保留编号','金额57660元','开庭2025-03-26 15:20:36','[证据1]','**'])];
 const out=cleanScanNoisePages(source),text=documentBlocksToText(out.pages[0]!.blocks);
 expect(text).toBe('\n合同编号57660 ，保留编号\n金额57660元\n开庭2025-03-26 15:20:36\n[证据1]\n**');
 expect(cleanScanNoisePages(out.pages).edits).toHaveLength(0);
});

test('restores only known formatting residues inside individual fields and preserves table values',()=>{
 const pages:ScanNoisePage[]=[{file_id:'f',page:1,blocks:[{id:'p',kind:'paragraph',text:'比例$50\\%$，标记a\\_b；金额50元。'},{id:'t',kind:'table',rows:[{cells:[{text:'$5.5\\%$'},{text:'10000'},{text:'[证据1]'}]}]}]}];
 const before=JSON.stringify(pages),out=cleanScanNoisePages(pages);
 expect(documentBlocksToText(out.pages[0]!.blocks)).toBe('比例50%，标记a_b；金额50元。\n5.5%\t10000\t[证据1]');
 expect(JSON.stringify(pages)).toBe(before);expect(cleanScanNoisePages(out.pages).edits).toHaveLength(0);
 for(const edit of out.edits)expect(documentBlocksToText(pages[0]!.blocks).slice(edit.start,edit.end)).toBe(edit.source_text);
});

test('C-style codes need page-edge and repeated scanner evidence; ordinary codes and ambiguous symbols survive',()=>{
 const pages=[page(1,['正文C89是产品型号','8836_2025-03-26 15:27:50','C89']),page(2,['正文','8836_2025-03-26 15:27:51','[ C ]60'])];
 const out=cleanScanNoisePages(pages);
 expect(documentBlocksToText(out.pages[0]!.blocks)).toBe('正文C89是产品型号\n\n');
 expect(documentBlocksToText(out.pages[1]!.blocks)).toBe('正文\n\n');
 const ordinary=[page(1,['C89','004','**','B712 210×285mm','图2.10','123456','2025-03-26 15:27:50'])];
 expect(cleanScanNoisePages(ordinary).edits).toHaveLength(0);
});

test('restores escaped mask stars in prose and cells while keeping code and formula escapes',()=>{
 const masked=String.raw`622848\*\*\*\*\*\*\*\*8919`,code=String.raw`const pattern = /\*/; const key = 'a\_b';`,formula=String.raw`x\_i + a\*b`;
 const pages:ScanNoisePage[]=[{file_id:'f',page:1,blocks:[{id:'p',kind:'paragraph',text:masked},{id:'t',kind:'table',rows:[{cells:[{text:masked},{text:'10000元；2026-10-27'}]}]},{id:'c',kind:'code',text:code},{id:'m',kind:'formula',text:formula}]}];
 const before=JSON.stringify(pages),out=cleanScanNoisePages(pages);
 expect(documentBlocksToText(out.pages[0]!.blocks)).toBe('622848********8919\n622848********8919\t10000元；2026-10-27\n'+code+'\n'+formula);
 expect(cleanScanNoisePages(out.pages).edits).toHaveLength(0);expect(JSON.stringify(pages)).toBe(before);
 for(const edit of out.edits)expect(documentBlocksToText(pages[0]!.blocks).slice(edit.start,edit.end)).toBe(edit.source_text);
});

test('prose escapes and path separators become readable while real code escapes remain intact',()=>{
 const multi=String.raw`622848\\*\\*8919`,single=String.raw`622848\*\*8919`,other=String.raw`C:\case\files`+'；literal '+String.raw`\n \t`+'；<哈哈></哈哈>';
 const input:ScanNoisePage[]=[page(1,[multi,single,other])];
 input[0]!.blocks.push({id:'code',kind:'code',text:multi});
 const out=cleanScanNoisePages(input);
 expect(documentBlocksToText(out.pages[0]!.blocks)).toBe('622848**8919\n622848**8919\nC:/case/files；literal \n \t；\n'+multi);
 expect(cleanScanNoisePages(out.pages).edits).toHaveLength(0);
});

test('a page-tail amount equal to the repeated scanner ID survives while confirmed stamps and C-codes are cleaned',()=>{
 const pages=[1,2].map(page=>({file_id:'business-label',page,blocks:[{id:'stamp',kind:'paragraph' as const,text:`8836_2025-03-26 15:27:5${page}`},{id:'corner',kind:'paragraph' as const,text:`C${page}`},{id:'label',kind:'paragraph' as const,text:'付款金额：'},{id:'blank',kind:'paragraph' as const,text:''},{id:'value',kind:'paragraph' as const,text:'8836'}]}));
 const before=JSON.stringify(pages),out=cleanScanNoisePages(pages);
 expect(out.pages.map(p=>p.blocks.at(-1))).toEqual(pages.map(p=>p.blocks.at(-1)));expect(out.edits.some(e=>e.source_text==='8836')).toBe(false);expect(out.edits.some(e=>e.source_text.includes('15:27:'))).toBe(true);expect(JSON.stringify(pages)).toBe(before);
});

test('removes parenthesized OCR placeholders, VLM monologue lines and garbled corner timestamps while keeping standard timestamps and tables',()=>{
 const pages:ScanNoisePage[]=[
  page(1,[
   'The image contains a barcode of the data, which is a standard graphic design and not textual content. According to the instructions, non-text figures/diagrams are to be ignored. Therefore, the correct OCR output is an empty string.',
   '(No text to output)',
   '(No text detected)',
   '(无文字)',
   '2026-02 05 14-49 12',
   '2026-02-05 14-49-12',
   '2026-02-05 14:49 12',
   '签收时间：',
   '2026-02 05 14-49 12',
   '2025-03-26 15:27:50',
   '2024-03-13 12:06:55',
   'NATIONAL ENTERPRISE CREDIT INFORMATION PUBLICITY SYSTEM',
  ]),
 ];
 pages[0]!.blocks.push({id:'t',kind:'table',rows:[{cells:[{text:'2026-02 05 14-49 12'},{text:'金额100元'}]}]});
 const before=JSON.stringify(pages),out=cleanScanNoisePages(pages);
 const lines=out.pages[0]!.blocks.slice(0,12).map(b=>b.kind==='paragraph'?b.text:'');
 expect(lines.slice(0,7)).toEqual(['','','','','','','']);
 expect(lines[7]).toBe('签收时间：');
 expect(lines[8]).toBe('2026-02 05 14-49 12');
 expect(lines[9]).toBe('2025-03-26 15:27:50');
 expect(lines[10]).toBe('2024-03-13 12:06:55');
 expect(lines[11]).toBe('NATIONAL ENTERPRISE CREDIT INFORMATION PUBLICITY SYSTEM');
 expect((out.pages[0]!.blocks[12] as any).rows[0].cells[0].text).toBe('2026-02 05 14-49 12');
 expect(cleanScanNoisePages(out.pages).edits).toHaveLength(0);
 expect(JSON.stringify(pages)).toBe(before);
});

test('removes real Phase 8/9 VLM prompt leaks, illegible tags, scanner distortions, orphan fences, img_url and control chars',()=>{
 const pages:ScanNoisePage[]=[
  page(1,[
   'You are a AI assistant specialized in OCR. You are provided with the original document image. Please follow these instructions for the conversion:',
   '# 1. General Text & Math Processing',
   '-   **Structure:** Maintain original headings, paragraphs, and list structures.',
   '-   If the image shows `，` (Chinese comma), output `，`. Do NOT normalize to `,`.',
   '本案真实中文正文金额 12,345.00 元。',
   'The OCR result should be empty, as the image contains only a stylistic horizontal line which must be ignored according to Rule 2. No text or placeholder characters should be output.',
   'The image contains only background ruled lines. According to Rule 2, these stylistic or background lines must be ignored by the OCR result. Therefore, the corrected OCR text is:',
   'The following table provides the original text: "1. The text in the source image is a special reference to the text in the source image."',
   '[Illegible] [Illegible Handwriting] [Unreadable Text] [Unreadable due to extreme blurriness]',
   '(以下内容为空白) (APP下载二维码附后) (互联网二维码)',
   '扫描全能王3亿人都在用的日指Abp',
   '3亿人都在用的扫描A0p',
   '来自 扫描全能王免费版',
   'CS 扫描全能王',
   '打印日期: 20210309 打印时间: 09:05:44 打印机构: 13**01',
   '```markdown',
   '```',
   '中间正文',
   '```text',
   "实收资本额: ![]('img_url')到期应收资本额",
   '编码\x15\x13\x17片段',
  ]),
 ];
 const out=cleanScanNoisePages(pages);
 const texts=out.pages[0]!.blocks.map(b=>b.kind==='paragraph'?b.text:'');
 expect(texts.slice(0,4)).toEqual(['','','','']);
 expect(texts[4]).toBe('本案真实中文正文金额 12,345.00 元。');
 expect(texts.slice(5,8)).toEqual(['','','']);
 expect(texts[8].trim()).toBe('');
 expect(texts[9]).toBe('(以下内容为空白) (APP下载二维码附后) (互联网二维码)');
 expect(texts.slice(10,14)).toEqual(['','','','']);
 expect(texts[14]).toBe('打印日期: 20210309 打印时间: 09:05:44 打印机构: 13**01');
 expect(texts[15]).toBe('');
 expect(texts[16]).toBe('');
 expect(texts[17]).toBe('中间正文');
 expect(texts[18]).toBe('');
 expect(texts[19]).toBe('实收资本额: 到期应收资本额');
 expect(texts[20]).toBe('编码片段');
 expect(cleanScanNoisePages(out.pages).edits).toHaveLength(0);

 // 验证纯文本统一入口 purifyMaterialText 保留换行且幂等
 const raw="头部\r\n[Illegible Handwriting]\r\n(No text to output)\r\n正文 100 元\r\n2026-02 05 14-49 12";
 const purified=purifyMaterialText(raw);
 expect(purified).toBe("头部\r\n\r\n\r\n正文 100 元\r\n");
 expect(purifyMaterialText(purified)).toBe(purified);
});

test('preserves tab-separated business rows from watermark regex and removes list/table-block VLM prompt leaks',()=>{
 const pages:ScanNoisePage[]=[{
  file_id:'f-reg',
  page:1,
  blocks:[
   {id:'row1',kind:'paragraph',text:'440000\t2010-04-23 00:00:00\t抵押登记'},
   {id:'row2',kind:'paragraph',text:'491\t2023-07-04 14:38:16\t已签收'},
   {id:'p0',kind:'paragraph',text:'You are a AI assistant specialized in OCR. You are provided with the original document image. Please follow these instructions:'},
   {id:'t1',kind:'table',rows:[{cells:[{text:'- **PROHIBITED:** Do NOT use Unicode symbols or `'},{text:'extsuperscript`.'}]}]},
   {id:'l1',kind:'list',items:['**Ignore Styling:** Do not output formatting instructions.','**Empty Images:** Output nothing for blank ruled lines.']},
   {id:'p1',kind:'paragraph',text:'正常中文证据正文，金额 5000 元。'},
  ],
 }];
 const out=cleanScanNoisePages(pages);
 expect(documentBlocksToText(out.pages[0]!.blocks)).toBe('440000\t2010-04-23 00:00:00\t抵押登记\n491\t2023-07-04 14:38:16\t已签收\n\n\t\n\n\n正常中文证据正文，金额 5000 元。');
 expect(cleanScanNoisePages(out.pages).edits).toHaveLength(0);
});

test('auditor P1 regressions: preserves English business table/numbers after prompt leak and cleans missed OCR monologues, placeholders and stamped garbled timestamps',()=>{
 const pages:ScanNoisePage[]=[{
  file_id:'f-aud',
  page:1,
  blocks:[
   {id:'p0',kind:'paragraph',text:'You are a AI assistant specialized in OCR. You are provided with the original document image. Please follow these instructions:'},
   {id:'p1',kind:'paragraph',text:'- **Ignore Styling:** Ignore background lines.'},
   {id:'num',kind:'paragraph',text:'12345.67'},
   {id:'dt',kind:'paragraph',text:'2025-01-01'},
   {id:'tbl',kind:'table',rows:[{cells:[{text:'Invoice No.'},{text:'Amount'}]},{cells:[{text:'INV-2025-001'},{text:'1234.56'}]}]},
   {id:'m1',kind:'paragraph',text:'The image contains no legible text or symbols. According to Rule 4 (Edge Noise Strategy), since the ground truth is not clearly visible, OCR should not output any character. Therefore, the corrected OCR text is:'},
   {id:'m2',kind:'paragraph',text:'The image contains no legible text. According to Rule 4 (Edge Noise Strategy), since the ground truth is not clearly visible, the OCR should output nothing.'},
   {id:'ph1',kind:'paragraph',text:'[No legible text] [Empty String] [Signature]'},
   {id:'ts1',kind:'paragraph',text:'30000 2022 02 18 02 19 58'},
   {id:'ts2',kind:'paragraph',text:'2022/10/14 41607-2024-12-19 16:31:37'},
   {id:'ts3',kind:'paragraph',text:'41607 2025-01 13 18:01:01 原体位于2023-5020集中'},
   {id:'ts4',kind:'paragraph',text:String.raw`8986\_2026-05 08 09:15:44 全户人口增减记载`},
   {id:'ts5',kind:'paragraph',text:'1.4102 2023-04-04 16:40:48'},
   {id:'ts6',kind:'paragraph',text:'2022 01 24 17 06 48'},
   {id:'tok',kind:'paragraph',text:'承担连带责任。<|content_end|>'},
   {id:'m3',kind:'paragraph',text:'The image is too blurry to recognize any text content.'},
   {id:'m4',kind:'paragraph',text:'The image provided is a graphic design and does not contain any chart or data to be converted into a table.'},
   {id:'m5',kind:'paragraph',text:'You are a set of three basic icons: a Wi-Fi symbol. There is no text to extract numerical data from the image.'},
  ],
 }];
 const out=cleanScanNoisePages(pages);
 const texts=out.pages[0]!.blocks.map(b=>b.kind==='paragraph'?b.text:'');
 expect(texts[0]).toBe('');
 expect(texts[1]).toBe('');
 expect(texts[2]).toBe('12345.67');
 expect(texts[3]).toBe('2025-01-01');
 expect((out.pages[0]!.blocks[4] as any).rows[1].cells[0].text).toBe('INV-2025-001');
 expect(texts[5]).toBe('');
 expect(texts[6]).toBe('');
 expect(texts[7].trim()).toBe('[Signature]');
 expect(texts[8]).toBe('30000 2022 02 18 02 19 58');
 expect(texts[9].trim()).toBe('2022/10/14');
 expect(texts[10].trim()).toBe('原体位于2023-5020集中');
 expect(texts[11].trim()).toBe('全户人口增减记载');
 expect(texts[12]).toBe('1.4102 2023-04-04 16:40:48');
 expect(texts[13]).toBe('2022 01 24 17 06 48');
 expect(texts[14]).toBe('承担连带责任。');
 expect(texts[15]).toBe('');
 expect(texts[16]).toBe('');
 expect(texts[17]).toBe('');
 expect(cleanScanNoisePages(out.pages).edits).toHaveLength(0);
});

test('purifyMaterialTextWithReport preserves tab tables, display math and cleans cross-page scanner stamps',()=>{
 const raw=[
  '# 文档一',
  '160000 2022 02 18 14 38 35',
  '\t2024 09 10\t18\t07\t08',
  '$$',
  String.raw`v = \frac{60 \times \pi}{1000}\tag{1}`,
  '$$',
  String.raw`8986\_2026-05-08 09:15:32`,
  '---',
  '# 文档二',
  '8986_2026-05-08 09:15:35',
  '正文保留 100 元',
 ].join('\n');
 const rep=purifyMaterialTextWithReport(raw);
 expect(rep.text).toContain('160000 2022 02 18 14 38 35');
 expect(rep.text).toContain('\t2024 09 10\t18\t07\t08');
 expect(rep.text).toContain(String.raw`v = \frac{60 \times \pi}{1000}\tag{1}`);
 expect(rep.text).not.toContain('09:15:32');
 expect(rep.text).not.toContain('09:15:35');
 expect(rep.text).toContain('正文保留 100 元');
 expect(purifyMaterialTextWithReport(rep.text).changed).toBe(false);
});

test('purifyMaterialTextWithReport never splits a logical page on markdown headings inside an OCR system prompt leak',()=>{
 const filler=Array.from({length:15},(_,i)=>`正常前文段落 ${i+1}`);
 const raw=[
  ...filler,
  'You are a AI assistant specialized in OCR. You are provided with the original document image. Please follow these instructions:',
  '# 1. General Text & Math Processing',
  '-   **Structure:** Maintain original headings.',
  '    -   **PROHIBITED:** Do NOT use Unicode symbols or `\textsuperscript`.',
  '# 2. Punctuation & Character Precision',
  '    -   **Ignore Styling:** If the image has background ruled lines, **IGNORE** them.',
  '本案真实中文正文 888 元。',
 ].join('\n');
 const rep=purifyMaterialTextWithReport(raw);
 expect(rep.text).not.toContain('AI assistant specialized');
 expect(rep.text).not.toContain('General Text & Math');
 expect(rep.text).not.toContain('Punctuation & Character Precision');
 expect(rep.text).not.toContain('Ignore Styling');
 expect(rep.text).not.toContain('background ruled lines');
 expect(rep.text).toContain('本案真实中文正文 888 元。');
 expect(rep.text).toContain('正常前文段落 15');
 expect(purifyMaterialTextWithReport(rep.text).changed).toBe(false);
});

test('QA R1 regressions: preserves court preservation dates, table amounts, legal English clauses, python fences and converges idempotently',()=>{
 const pages:ScanNoisePage[]=[{
  file_id:'qa-r1',
  page:1,
  blocks:[
   {id:'t1',kind:'table',rows:[{cells:[{text:'渝C***56'},{text:'2020-2022-10-29 10-28'}]},{cells:[{text:'10000 2024-05-01 09:30:00'},{text:'收入'}]}]},
   {id:'p1',kind:'paragraph',text:'2020-2021-10-26 10-25'},
   {id:'p2',kind:'paragraph',text:'According to Rule 5, any verbal amendment shall be ignored and produce no text effect.'},
   {id:'p3',kind:'paragraph',text:'甲方备注：There is no text to extract from the image.'},
   {id:'p4',kind:'paragraph',text:'You are a AI assistant specialized in OCR. You are provided with the original document image.'},
   {id:'p5',kind:'paragraph',text:'- **Structure:** Keep headings.'},
   {id:'p6',kind:'paragraph',text:'1. Payment terms: Party B shall pay within 30 days.'},
   {id:'p7',kind:'paragraph',text:'- All notices must be delivered in writing.'},
   {id:'p8',kind:'paragraph',text:'3亿人要在每周扫描App'},
  ],
 }];
 const out=cleanScanNoisePages(pages);
 expect((out.pages[0]!.blocks[0] as any).rows[0].cells[1].text).toBe('2020-2022-10-29 10-28');
 expect((out.pages[0]!.blocks[0] as any).rows[1].cells[0].text).toBe('10000 2024-05-01 09:30:00');
 expect((out.pages[0]!.blocks[1] as any).text).toBe('2020-2021-10-26 10-25');
 expect((out.pages[0]!.blocks[2] as any).text).toBe('According to Rule 5, any verbal amendment shall be ignored and produce no text effect.');
 expect((out.pages[0]!.blocks[3] as any).text).toBe('甲方备注：There is no text to extract from the image.');
 expect((out.pages[0]!.blocks[4] as any).text).toBe('');
 expect((out.pages[0]!.blocks[5] as any).text).toBe('');
 expect((out.pages[0]!.blocks[6] as any).text).toBe('1. Payment terms: Party B shall pay within 30 days.');
 expect((out.pages[0]!.blocks[7] as any).text).toBe('- All notices must be delivered in writing.');
 expect((out.pages[0]!.blocks[8] as any).text).toBe('');

 // 不动点幂等性回归
 for(const sample of ['正文\\n[code]\\n内容','<b></b>[code]','&#91;NO TEXT&#93;','&#91;code&#93;','正文\\n扫描全能王\\n结尾']){
  const r1=purifyMaterialTextWithReport(sample);
  const r2=purifyMaterialTextWithReport(r1.text);
  expect(r2.changed).toBe(false);
  expect(r2.edit_count).toBe(0);
 }
 // python 代码围栏对称保护与剥离
 const py='```python\nprint("keep")\n```';
 const pyKeep=purifyMaterialTextWithReport(py);
 expect(pyKeep.text).toBe(py);
 const pyStrip=purifyMaterialTextWithReport(py,{stripAllFenceLines:true});
 expect(pyStrip.text).toBe('\nprint("keep")\n');

 // stripAllFenceLines 剥离围栏但仍须保护代码块内 JSON 转义、尖括号与占位符
 const jsonFence='```json\n{"msg":"hello\\nworld","quote":"he said \\"hi\\"","tag":"<T>","path":"C:\\\\temp\\\\new.txt","qr":"[QR Code]"}\n```';
 expect(purifyMaterialTextWithReport(jsonFence,{stripAllFenceLines:true}).text).toBe('\n{"msg":"hello\\nworld","quote":"he said \\"hi\\"","tag":"<T>","path":"C:\\\\temp\\\\new.txt","qr":"[QR Code]"}\n');

 // OCR 提示词泄漏遇空行后的真实英文合同标题须立即终止清理，不得误吞
 const afterPrompt='You are an AI assistant specialized in OCR.\n# 1. General Rules\nDo not output non-text figures/diagrams.\n\n# 2. Share Purchase Agreement\nParty A agrees to transfer 100% shares to Party B.';
 const afterPromptOut=purifyMaterialTextWithReport(afterPrompt).text;
 expect(afterPromptOut).not.toContain('AI assistant specialized');
 expect(afterPromptOut).toContain('# 2. Share Purchase Agreement');
 expect(afterPromptOut).toContain('Party A agrees to transfer 100% shares to Party B.');
});

test('unifies [code]/[json]/[xml] wrappers, [Code Image], stripAllFenceLines and purifyMaterialTextWithReport',()=>{
 const pages:ScanNoisePage[]=[{
  file_id:'f-wrap',
  page:1,
  blocks:[
   {id:'w1',kind:'paragraph',text:'[code]'},
   {id:'w2',kind:'paragraph',text:'正文行 A'},
   {id:'w3',kind:'paragraph',text:'[/code]'},
   {id:'w4',kind:'paragraph',text:'[json]\n{"k":1}\n[/json]\n[xml]\n[/xml]'},
   {id:'w5',kind:'paragraph',text:'[Code Image] [CODE_IMAGE] [Signature]'},
   {id:'f1',kind:'paragraph',text:'```json'},
   {id:'f2',kind:'paragraph',text:'{"amount":88}'},
   {id:'f3',kind:'paragraph',text:'```'},
   {id:'c1',kind:'code',text:'[code]\nconst x = 1;\n```'},
  ],
 }];
 const defaultOut=cleanScanNoisePages(pages);
 expect(defaultOut.pages[0]!.blocks[0]!.kind==='paragraph'?defaultOut.pages[0]!.blocks[0]!.text:'').toBe('');
 expect(defaultOut.pages[0]!.blocks[2]!.kind==='paragraph'?defaultOut.pages[0]!.blocks[2]!.text:'').toBe('');
 expect(defaultOut.pages[0]!.blocks[3]!.kind==='paragraph'?defaultOut.pages[0]!.blocks[3]!.text:'').toBe('\n{"k":1}\n\n\n');
 expect((defaultOut.pages[0]!.blocks[4] as any).text.trim()).toBe('[Signature]');
 expect((defaultOut.pages[0]!.blocks[5] as any).text).toBe('```json');
 expect((defaultOut.pages[0]!.blocks[7] as any).text).toBe('```');
 expect((defaultOut.pages[0]!.blocks[8] as any).text).toBe('[code]\nconst x = 1;\n```');

 const stripped=cleanScanNoisePages(pages,{stripAllFenceLines:true});
 expect((stripped.pages[0]!.blocks[5] as any).text).toBe('');
 expect((stripped.pages[0]!.blocks[6] as any).text).toBe('{"amount":88}');
 expect((stripped.pages[0]!.blocks[7] as any).text).toBe('');
 expect((stripped.pages[0]!.blocks[8] as any).text).toBe('[code]\nconst x = 1;\n```');

 const raw='[code]\r\n[Code Image]\r\n```json\r\n{"a":1}\r\n```\r\n[/code]';
 const rep=purifyMaterialTextWithReport(raw,{stripAllFenceLines:true});
 expect(rep.changed).toBe(true);
 expect(rep.edit_count).toBe(5);
 expect(rep.text).toBe('\r\n\r\n\r\n{"a":1}\r\n\r\n');
 expect(purifyMaterialText(raw,{stripAllFenceLines:true})).toBe(rep.text);
 expect(purifyMaterialTextWithReport(rep.text,{stripAllFenceLines:true}).changed).toBe(false);

 // stripAllFenceLines 剥离围栏后，合法单行与多行 JSON 再次重跑须严格幂等，且围栏外占位符仍被清理
 const jsonSingle='```json\n{"msg":"<b>100</b>","p":"a\\nb","pct":"5\\\\%","qr":"[QR Code]"}\n```\n正文<b>200</b>\n[NO TEXT]';
 const jsonSingleR1=purifyMaterialTextWithReport(jsonSingle,{stripAllFenceLines:true});
 expect(jsonSingleR1.text).toBe('\n{"msg":"<b>100</b>","p":"a\\nb","pct":"5\\\\%","qr":"[QR Code]"}\n\n正文200\n');
 const jsonSingleR2=purifyMaterialTextWithReport(jsonSingleR1.text,{stripAllFenceLines:true});
 expect(jsonSingleR2.changed).toBe(false);
 expect(jsonSingleR2.edit_count).toBe(0);

 const jsonMulti='```json\n{\n  "msg": "<b>100</b>",\n  "note": "[QR Code]",\n  "pct": "5\\\\%"\n}\n```\n[QR Code]\n结尾';
 const jsonMultiR1=purifyMaterialTextWithReport(jsonMulti,{stripAllFenceLines:true});
 expect(jsonMultiR1.text).toBe('\n{\n  "msg": "<b>100</b>",\n  "note": "[QR Code]",\n  "pct": "5\\\\%"\n}\n\n\n结尾');
 const jsonMultiR2=purifyMaterialTextWithReport(jsonMultiR1.text,{stripAllFenceLines:true});
 expect(jsonMultiR2.changed).toBe(false);
 expect(jsonMultiR2.edit_count).toBe(0);
});
