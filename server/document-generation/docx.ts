/**
 * 职责：项目无关的 DOCX 公共生成器，将调用方已核验的文本/结构渲染为文件字节。
 * 主要入口：`buildDocx()` 异步生成包含标题、段落、分页和表格的 DOCX 字节。
 * 使用场景：由材料DOCX导出和项目五件套工具调用；不读取原件或修改数据库。
 */
import {AlignmentType,TableLayoutType,Document,HeadingLevel,Packer,Paragraph,Table,TableCell,TableRow,TextRun,WidthType,ImageRun} from 'docx';
import {CommentRangeStart,CommentRangeEnd,CommentReference,type ICommentOptions} from 'docx';
import {officeReviewAuthor,officeProperties,type AttachmentInfo} from './office-properties';
import {planTableLayout} from './table-layout';
import {materialMathRuns} from './material-math-docx';
import type {DocumentBlock} from '../../shared/document-structure';

export interface DocumentStructure {
 format:'redacted-structure-v1';
 pages:{page:number;blocks:DocumentBlock[];issues?:string[]}[];
 review?:{trackChanges:boolean;comments:{blockIndex:number;text:string}[]};
}
export type RedactedDocumentStructure=DocumentStructure;
export const DOCX_RENDERER_VERSION='redacted-structure-docx-v17';
export const REDACTED_DOCX_RENDERER_VERSION=DOCX_RENDERER_VERSION;

/** 已提取页文本的保真结构：保留换行和制表符列，不推断表头或恢复不存在的合并单元格。 */
export function preparedTextDocument(text:string,id:string):RedactedDocumentStructure{
 const blocks:DocumentBlock[]=[],lines=text.split('\n');
 for(let i=0;i<lines.length;){
  const line=lines[i]!;
  if(line.includes('\t')){
   const rows=[];
   while(i<lines.length&&lines[i]!.includes('\t'))rows.push({cells:lines[i++]!.split('\t').map(text=>({text}))});
   blocks.push({id:`${id}-${i}`,kind:'table',rows});
  }else blocks.push({id:`${id}-${i}`,kind:'paragraph',text:lines[i++]!});
 }
 return{format:'redacted-structure-v1',pages:[{page:1,blocks}]};
}

function tableCells(line:string){return line.trim().replace(/^\|/,'').replace(/\|$/,'').split('|').map(cell=>cell.trim());}
function isTableSeparator(line:string){return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);}
const inlineMarkup=/(?<!\*)\*\*(?!\*)(.+?)(?<!\*)\*\*(?!\*)|(?<!_)__(?!_)(.+?)(?<!_)__(?!_)|`([^`]+)`/g;
const controlCharacters=/[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
/** XML 1.0 禁止控制字符；来源文本可能带换页符或 OCR 控制符，渲染前统一剔除。 */
function cleanText(value:string){return value.replace(controlCharacters,'');}
function textRuns(value:string,forceBold=false,materialMath=false){
 value=cleanText(value);
 if(materialMath)return materialMathRuns(value);
 const runs:TextRun[]=[];let cursor=0;
 for(const match of value.matchAll(inlineMarkup)){
  const token=match[0],start=match.index??0;if(start>cursor)runs.push(new TextRun({text:value.slice(cursor,start),...(forceBold?{bold:true}:{})}));
  if(match[1]!==undefined||match[2]!==undefined)runs.push(new TextRun({text:match[1]??match[2]!,bold:true}));
  else runs.push(new TextRun({text:match[3]!,font:'Consolas'}));
  cursor=start+token.length;
 }
 if(cursor<value.length)runs.push(new TextRun({text:value.slice(cursor),...(forceBold?{bold:true}:{})}));
 if(!runs.length)runs.push(new TextRun({text:'',...(forceBold?{bold:true}:{})}));
 return runs;
}
function asTable(lines:string[],materialMath=false){
 const rows=lines.filter(line=>!isTableSeparator(line)).map(tableCells);
 return structuredTable({id:'markdown-table',kind:'table',rows:rows.map(row=>({cells:row.map(text=>({text}))}))},!materialMath,materialMath);
}

function plainRuns(value:string,materialMath=false){const text=cleanText(value);return materialMath?materialMathRuns(text):[new TextRun({text})];}
function withComment(runs:ReturnType<typeof plainRuns>,id?:number){
 if(id===undefined)return runs;
 return [new CommentRangeStart(id),...runs,new CommentRangeEnd(id),new TextRun({children:[new CommentReference(id)]})];
}
function structuredTable(block:Extract<DocumentBlock,{kind:'table'}>,markdown=false,materialMath=false,commentId?:number){
 const plan=planTableLayout(block);
 const rows=plan.rows.map((row,rowIndex)=>new TableRow({children:row.cells.map((cell,columnIndex)=>new TableCell({
  ...(cell.rowSpan?{rowSpan:cell.rowSpan}:{}),...(cell.columnSpan?{columnSpan:cell.columnSpan}:{}),
  width:{size:plan.columnWidth*(cell.columnSpan??1),type:WidthType.DXA},
  children:[new Paragraph({children:withComment(markdown?textRuns(cell.text,rowIndex===0):plainRuns(cell.text,materialMath),
   rowIndex===0&&columnIndex===0?commentId:undefined),spacing:{before:0,after:0,line:240}})],
 }))}));
 const table=new Table({width:{size:9360,type:WidthType.DXA},layout:TableLayoutType.FIXED,columnWidths:Array(plan.columnCount).fill(plan.columnWidth),rows});
 // 每格写一个段落。构造表格后才包含跨行合并产生的续格。
 return Object.assign(table,{paragraphs:rows.reduce((sum,row)=>sum+row.cells.length,0)});
}

type BodyBlock=Paragraph|ReturnType<typeof structuredTable>;
function bodyStructure(children:BodyBlock[]){
 return {paragraphs:children.reduce((sum,child)=>sum+(child instanceof Paragraph?1:child.paragraphs),0)};
}
/** 扫描件末页的版式提示不适用于连续重排；只隐藏独立提示段，不改来源或句内引用。 */
const isSourcePageNotice=(text:string)=>/^[(（【\[]\s*(?:此页|本页|以下)\s*(?:无正文|空白)\s*[)）】\]]$/.test(text.trim());
const isLargeTableBlock=(block:DocumentBlock|undefined)=>block?.kind==='table'&&block.rows.length>4;

function structuredPageChildren(blocks:DocumentBlock[],materialMath=false,anchors?:Map<DocumentBlock,number>):BodyBlock[]{
 const children:BodyBlock[]=[];
 const visible=blocks.filter(block=>block.kind==='table'||block.kind==='list'||(Boolean(block.text.trim())&&!isSourcePageNotice(block.text)));
 let consecutiveKeepNext=0;
 for(let i=0;i<visible.length;i++){
  const block=visible[i]!;
  if(block.kind==='table'){
   consecutiveKeepNext=0;
   if(block.caption!==undefined)children.push(new Paragraph({children:plainRuns(block.caption,materialMath),style:'Caption'}));
   children.push(structuredTable(block,false,materialMath,anchors?.get(block)));
   for(const footnote of block.footnotes??[])children.push(new Paragraph({children:plainRuns(footnote,materialMath),style:'Caption'}));
  }else if(block.kind==='list'){
   consecutiveKeepNext=0;
   for(const item of block.items.filter(item=>item.trim()))children.push(new Paragraph({children:plainRuns(item,materialMath),bullet:{level:0},spacing:{after:100}}));
  }else if(block.kind==='heading'){
   const level=Math.max(1,Math.min(3,Number.isSafeInteger(block.level)?block.level!:1));
   const heading=level===1?HeadingLevel.HEADING_1:level===2?HeadingLevel.HEADING_2:HeadingLevel.HEADING_3;
   const keepNext=!isLargeTableBlock(visible[i+1])&&consecutiveKeepNext<2;
   consecutiveKeepNext=keepNext?consecutiveKeepNext+1:0;
   children.push(new Paragraph({children:plainRuns(block.text,materialMath),heading,...(keepNext?{keepNext:true}:{})}));
  }else{
   consecutiveKeepNext=0;
   children.push(new Paragraph({children:withComment(plainRuns(block.text,materialMath),anchors?.get(block)),...(block.kind==='footnote'?{style:'Caption'}:{})}));
  }
 }
 return children;
}

function reviewOptions(source:DocumentStructure,attachment?:AttachmentInfo){
 if(!source.review)return;
 if(attachment?.role!=='标准答案-附件'||source.pages.length!==1)throw new Error('内部审改仅用于标答文稿');
 const anchors=new Map<DocumentBlock,number>();
 const comments=source.review.comments.map(({blockIndex,text},id):ICommentOptions=>{
  const target=source.pages[0].blocks[blockIndex];
  if(!target || anchors.has(target) || (target.kind!=='table' &&
     (target.kind!=='paragraph'||!target.text.trim()||isSourcePageNotice(target.text)))){
   throw new Error('批注目标未能定位到正文或表格');
  }
  anchors.set(target,id);
  return {id,author:attachment.author?.trim()||officeReviewAuthor,date:new Date(attachment.version?.modified_at??Date.now()),
   children:text.split('\n').map(line=>new Paragraph({text:line}))};
 });
 return {anchors,options:{
  ...(comments.length?{comments:{children:comments}}:{}),
  ...(source.review.trackChanges?{features:{trackRevisions:true}}:{}),
 }};
}

/** 来源定位也属于可见内容，导出缓存和 Office 属性使用相同的版本输入。 */
export function docxContentSource(source:string|DocumentStructure,sourcePageLabels?:readonly string[]){
 return sourcePageLabels?{source,sourcePageLabels}:source;
}

/** Render supplied text/structure only; caller owns source-mode verification, this function never opens original material. */
export async function buildDocx(source:string|RedactedDocumentStructure,options:{attachment?:AttachmentInfo;style?:'legal';pagination?:'flow'|'source';sourcePageLabels?:readonly string[];materialMath?:boolean;imagesByPage?:Map<number,Array<{data:Uint8Array;type:'png'|'jpg';width:number;height:number}>>}={}):Promise<Uint8Array>{
 if(typeof source==='string')return buildMarkdownRedactedDocx(source,options);
 if(!source||source.format!=='redacted-structure-v1'||!Array.isArray(source.pages)||!source.pages.length||source.pages.some(page=>!Number.isSafeInteger(page.page)||!Array.isArray(page.blocks)))throw new Error('脱敏文档结构无效');
 const children:BodyBlock[]=[];
 const review=reviewOptions(source,options.attachment);
 if(options.sourcePageLabels && options.sourcePageLabels.length!==source.pages.length)
  throw new Error('来源页标与结构页数不一致');
 for(const [pageIndex,page] of source.pages.entries()){
  const content=structuredPageChildren(page.blocks,options.materialMath,review?.anchors);
  // 空页不造正文，后续页标按冻结索引取值。长页允许自然续页。
  const images=options.imagesByPage?.get(page.page)??[];
  if(!content.length&&!images.length)continue;
  const label=options.sourcePageLabels?.[pageIndex];
  if(label){
   children.push(new Paragraph({children:[new TextRun({text:label,size:18,color:'666666'})],
    pageBreakBefore:children.length>0,keepNext:true}));
  }else if(options.pagination==='source'&&children.length)children.push(new Paragraph({text:'',pageBreakBefore:true}));
  children.push(...content);
  for(const image of images){
   // 同一来源页可能连续有两张影像；限制单张高度，避免Office转PDF时第二张被挤到下一页并留下大片空白。
   const scale=Math.min(380/image.width,300/image.height,1);
   children.push(new Paragraph({children:[new ImageRun({type:image.type,data:Buffer.from(image.data),transformation:{width:Math.max(1,Math.round(image.width*scale)),height:Math.max(1,Math.round(image.height*scale))}})]}));
  }
 }
 if(!children.length)throw new Error('脱敏文本为空');
 const document=new Document({...review?.options,creator:'',lastModifiedBy:'',revision:0,styles:{default:{document:{run:{font:{ascii:'Times New Roman',hAnsi:'Times New Roman',eastAsia:'宋体'},size:22,color:'000000'},paragraph:{spacing:{line:280,after:80}}}},paragraphStyles:[{id:'Heading1',name:'Heading 1',basedOn:'Normal',next:'Normal',run:{color:'000000',size:28,bold:true},paragraph:{spacing:{before:160,after:120}}},{id:'Heading2',name:'Heading 2',basedOn:'Normal',next:'Normal',run:{color:'000000',size:25,bold:true},paragraph:{spacing:{before:120,after:80}}},{id:'Heading3',name:'Heading 3',basedOn:'Normal',next:'Normal',run:{color:'000000',size:23,bold:true},paragraph:{spacing:{before:100,after:80}}}]},sections:[{properties:{page:{margin:{top:1134,right:1134,bottom:1134,left:1134}}},children}]});
 const properties=options.attachment ? officeProperties(options.attachment,docxContentSource(source,options.sourcePageLabels),bodyStructure(children),options.imagesByPage).parts : [];
 return new Uint8Array(await Packer.toBuffer(document,undefined,properties));
}

async function buildMarkdownRedactedDocx(markdown:string,options:{attachment?:AttachmentInfo;style?:'legal';pagination?:'flow'|'source';materialMath?:boolean}={}):Promise<Uint8Array>{
 if(typeof markdown!=='string'||!markdown.trim())throw new Error('脱敏文本为空');
 const lines=markdown.replace(/\r\n?/g,'\n').split('\n'),children:BodyBlock[]=[];let seenPage=false,pendingPageBreak=false,consecutiveKeepNext=0;
 const peekNextNonEmptyTableRows=(startIdx:number)=>{
  let k=startIdx;
  while(k<lines.length){
   const trimmed=lines[k]!.trim();
   if(!trimmed||isSourcePageNotice(trimmed)||/^【(?:附件\s+\d+(?:\s+结束)?|原附件第\s+\d+\s+页)】$/.test(trimmed)){k++;continue;}
   if(!trimmed.startsWith('|'))return 0;
   let dataRows=0;
   while(k<lines.length&&lines[k]!.trim().startsWith('|')){if(!isTableSeparator(lines[k]!.trim()))dataRows++;k++;}
   return dataRows;
  }
  return 0;
 };
 for(let index=0;index<lines.length;){
  const line=lines[index]!.trim();if(isSourcePageNotice(line)){index++;continue;}if(!line){index++;continue;}
  if(/^【附件\s+\d+(?:\s+结束)?】$/.test(line)){index++;continue;}
  if(/^【原附件第\s+\d+\s+页】$/.test(line)){if(seenPage&&options.pagination==='source')pendingPageBreak=true;seenPage=true;index++;continue;}
  if(line.startsWith('|')){consecutiveKeepNext=0;const rows=[line];index++;while(index<lines.length&&lines[index]!.trim().startsWith('|'))rows.push(lines[index++]!.trim());if(pendingPageBreak){children.push(new Paragraph({text:'',pageBreakBefore:true}));pendingPageBreak=false;}children.push(asTable(rows,options.materialMath));continue;}
  const heading=/^(#{1,3})\s+(.+)$/.exec(line);if(heading){const level=heading[1]!.length,headingLevel=level===1?HeadingLevel.HEADING_1:level===2?HeadingLevel.HEADING_2:HeadingLevel.HEADING_3;const keepNext=peekNextNonEmptyTableRows(index+1)<=4&&consecutiveKeepNext<2;consecutiveKeepNext=keepNext?consecutiveKeepNext+1:0;children.push(new Paragraph({children:textRuns(heading[2]!,false,options.materialMath),heading:headingLevel,...(keepNext?{keepNext:true}:{}),...(pendingPageBreak?{pageBreakBefore:true}:{})}));pendingPageBreak=false;index++;continue;}
  const block=[line];index++;
  while(index<lines.length&&lines[index]!.trim()&&!/^【(?:附件\s+\d+(?:\s+结束)?|原附件第\s+\d+\s+页)】$/.test(lines[index]!.trim())&&!isSourcePageNotice(lines[index]!.trim())&&!lines[index]!.trim().startsWith('|')&&!/^#{1,3}\s+/.test(lines[index]!.trim()))block.push(lines[index++]!.trim());
  const paragraphs=options.style==='legal'?block:[block.join(' ')];
  for(const [lineIndex,value] of paragraphs.entries()){
   const isDocTitle=options.style==='legal'&&children.length===0&&block.length===1;
   const keepTitle=isDocTitle&&peekNextNonEmptyTableRows(index)<=4;
   consecutiveKeepNext=keepTitle?1:0;
   children.push(new Paragraph({children:textRuns(value,false,options.materialMath),...(isDocTitle?{style:'Title',...(keepTitle?{keepNext:true}:{})}:{}),...(pendingPageBreak&&lineIndex===0?{pageBreakBefore:true}:{})}));
  }
  pendingPageBreak=false;
 }
 const styles=options.style==='legal'?{
  default:{document:{run:{font:{ascii:'Times New Roman',hAnsi:'Times New Roman',eastAsia:'宋体',cs:'Times New Roman'},size:24,color:'000000'},paragraph:{spacing:{line:360,after:120}}}},
  paragraphStyles:[
   {id:'Title',name:'Title',basedOn:'Normal',next:'Normal',run:{font:{ascii:'Times New Roman',hAnsi:'Times New Roman',eastAsia:'黑体'},size:32,bold:true,color:'000000'},paragraph:{alignment:AlignmentType.CENTER,spacing:{before:160,after:240}}},
   {id:'Heading1',name:'Heading 1',basedOn:'Normal',next:'Normal',run:{font:{ascii:'Times New Roman',hAnsi:'Times New Roman',eastAsia:'黑体'},size:32,bold:true,color:'000000'},paragraph:{alignment:AlignmentType.CENTER,spacing:{before:160,after:240}}},
   {id:'Heading2',name:'Heading 2',basedOn:'Normal',next:'Normal',run:{size:28,bold:true,color:'000000'},paragraph:{spacing:{before:180,after:120}}},
   {id:'Heading3',name:'Heading 3',basedOn:'Normal',next:'Normal',run:{size:24,bold:true,color:'000000'},paragraph:{spacing:{before:140,after:100}}},
  ],
 }:undefined;
 const document=new Document({creator:'',lastModifiedBy:'',revision:0,...(styles?{styles}:{}),sections:[{properties:{page:{margin:{top:1134,right:1134,bottom:1134,left:1134}}},children}]});
 const properties=options.attachment ? officeProperties(options.attachment,markdown,bodyStructure(children)).parts : [];
 return new Uint8Array(await Packer.toBuffer(document,undefined,properties));
}
