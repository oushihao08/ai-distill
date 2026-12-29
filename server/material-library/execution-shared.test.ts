/** 验证新提取正文发布前的保守清理、原始OCR留存和精确编辑审计；使用合成文本与存储替身，不连接真实数据库或模型。 */
import {expect,test} from 'bun:test';
import {ensurePages,storeExtractedDocument,hash} from './execution-shared';
import {documentBlocksToText,type DocumentBlock} from '../../shared/document-structure';
function storage(){
 const contents:string[]=[];
 const db={query:async(_sql:string,values:any[])=>{contents.push(values[4]);return{rows:[{id:String(contents.length)}]};}} as any;
 return{db,contents};
}

test('英文整段入库前删除并保留原始OCR与精确坐标审计，中英混排与金额不变',async()=>{
 const blocks:DocumentBlock[]=[{id:'ocr',kind:'paragraph',text:'The image provided is a QR code.\nNo textual content can be extracted.'},{id:'mixed',kind:'paragraph',text:'中文 English'},{id:'table',kind:'table',rows:[{cells:[{text:'English description.',rowSpan:2},{text:'10000'}]}]}];
 const input=ensurePages([{page:1,text:documentBlocksToText(blocks),structure:blocks,method:'ocr'}],'source'),before=JSON.stringify(input),s=storage();
 const out=await storeExtractedDocument(s.db,input),saved=JSON.parse(s.contents[1]!);
 expect(s.contents[0]).toBe(before);expect(saved.cleanup.edits).toHaveLength(2);
 for(const edit of saved.cleanup.edits)expect(input.pages[0]!.text.slice(edit.start,edit.end)).toBe(edit.source_text);
 expect(out.document.pages[0]!.text).toBe('\n中文 English\n\t10000');expect(JSON.stringify(input)).toBe(before);
 expect(out.document.pages[0]!.structure![2]).toMatchObject({rows:[{cells:[{text:'',rowSpan:2},{text:'10000'}]}]});
});

test('preserves raw OCR and exact cleanup edits before publishing cleaned text without changing source or tables',async()=>{
 const blocks:DocumentBlock[]=[{id:'p',kind:'paragraph',text:'[Image]\n57660 [Barcode]\n款项10000元，日期2025年3月26日。\n**'},{id:'t',kind:'table',rows:[{cells:[{text:'$50\\%$',rowSpan:2},{text:'123456'}]},{cells:[{text:'[证据1]'}]}]}];
 const input=ensurePages([{page:1,text:documentBlocksToText(blocks),structure:blocks,method:'ocr',issues:['image_without_text']}],'source'),before=JSON.stringify(input),s=storage();
 const out=await storeExtractedDocument(s.db,input),stored=JSON.parse(s.contents[1]!);
 expect(s.contents).toHaveLength(2);expect(s.contents[0]).toBe(before);expect(stored.cleanup.raw_document_blob_id).toBe('1');expect(stored.cleanup.raw_document_sha256).toBe(hash(before));
 expect(stored.pages[0].text).toBe('\n\n款项10000元，日期2025年3月26日。\n**\n50%\t123456\n[证据1]');
 expect(stored.pages[0].issues).toEqual(['image_without_text']);expect(stored.pages[0].structure[1].rows[0].cells[0]).toEqual({text:'50%',rowSpan:2});
 for(const e of stored.cleanup.edits)expect(input.pages[0]!.text.slice(e.start,e.end)).toBe(e.source_text);
 expect(out.document.pages[0]!.text).toBe(stored.pages[0].text);expect(JSON.stringify(input)).toBe(before);
});

test('does not create a raw copy or remove ambiguous business information when nothing is confidently garbage',async()=>{
 const text='C89\n004\n本金\n10000\n元\n2025-03-26 15:20:36\n无法识别原因待核\n**';
 const input=ensurePages([{page:1,text,structure:[{id:'p',kind:'paragraph',text}],method:'text'}],'source'),s=storage();
 const out=await storeExtractedDocument(s.db,input);
 expect(s.contents).toHaveLength(1);expect(JSON.parse(s.contents[0]!).cleanup).toBeUndefined();expect(out.cleanup_edit_count).toBe(0);expect(out.document.pages[0]!.text).toBe(text);
});

test('入库清理case_L40三类真实OCR噪声并保留全大写英文抬头和标准时间戳',async()=>{
 const blocks:DocumentBlock[]=[
  {id:'b1',kind:'paragraph',text:'The image contains a barcode of the data, which is a standard graphic design and not textual content. According to the instructions, non-text figures/diagrams are to be ignored. Therefore, the correct OCR output is an empty string.'},
  {id:'b2',kind:'paragraph',text:'(No text to output)'},
  {id:'b3',kind:'paragraph',text:'2026-02 05 14-49 12'},
  {id:'b4',kind:'paragraph',text:'NATIONAL ENTERPRISE CREDIT INFORMATION PUBLICITY SYSTEM'},
  {id:'b5',kind:'paragraph',text:'2025-03-26 15:20:36'},
 ];
 const input=ensurePages([{page:1,text:documentBlocksToText(blocks),structure:blocks,method:'ocr'}],'source'),before=JSON.stringify(input),s=storage();
 const out=await storeExtractedDocument(s.db,input),saved=JSON.parse(s.contents[1]!);
 expect(s.contents).toHaveLength(2);
 expect(s.contents[0]).toBe(before);
 expect(saved.cleanup.edits).toHaveLength(3);
 for(const edit of saved.cleanup.edits)expect(input.pages[0]!.text.slice(edit.start,edit.end)).toBe(edit.source_text);
 expect(out.document.pages[0]!.text).toBe('\n\n\nNATIONAL ENTERPRISE CREDIT INFORMATION PUBLICITY SYSTEM\n2025-03-26 15:20:36');
});
