/**
 * 职责：材料提取发布前及Agent计划编译中共用的确定性垃圾清理与格式还原。
 * 入口：findScanNoiseEdits生成精确编辑；cleanScanNoisePages将编辑应用到结构副本。
 * 工具边界：只使用内存中的结构、文字投影和正则，不调用Agent/OCR、网络、文件或数据库；发布和审计由调用方负责。
 * 规则与业务标签保护边界见findScanNoiseEdits注释；技术校验不代表所有语义或输入均已验证安全。
 */
import {documentBlocksToText,type DocumentBlock} from './document-structure';
import {documentBlockFields,documentFieldRanges} from './prepared-structure';
import {materialMarkupEdits} from './material-markup';
import {isEnglishOnlyParagraph} from './material-paragraph-filter';
export interface ScanNoisePage {file_id:string;page:number;blocks:DocumentBlock[]}
export interface ScanNoiseEdit {file_id:string;page:number;start:number;end:number;source_text:string;replacement_text:string}
export interface ScanNoiseOptions {englishOnlyParagraphs?:boolean;stripAllFenceLines?:boolean}
export interface PurifyMaterialTextReport {text:string;changed:boolean;edit_count:number;edits:ScanNoiseEdit[]}
export interface ExtractionResidue {file_id:string;page:number;kind:'code_fence'|'bracket_code'|'template_expression'|'markup_tag'|'json_wrapper'}
/** 清理后仍残留的技术包装只报告位置，不猜测业务正文，也不输出原文。 */
export function findExtractionResidues(pages:ScanNoisePage[]):ExtractionResidue[]{
 const patterns:Record<ExtractionResidue['kind'],RegExp>={
  code_fence:/```/u,
  bracket_code:/\[\/?(?:code|json|xml)\]/iu,
  template_expression:/\$\{[^{}\r\n]{1,200}\}/u,
  markup_tag:/<\/?[A-Za-z][\w:-]*(?:\s+[^<>]{0,200})?\s*\/?>/u,
  json_wrapper:/^\s*\{\s*"(?:text|content|result|md_results|layout_details|data_info)"\s*:/mu,
 };
 return pages.flatMap(page=>{
  const text=documentBlocksToText(page.blocks);
  return(Object.entries(patterns) as [ExtractionResidue['kind'],RegExp][]).filter(([,pattern])=>pattern.test(text)).map(([kind])=>({file_id:page.file_id,page:page.page,kind}));
 });
}
const placeholder=/\\?\[[ \t]*(?:NO[ _-]+TEXT(?:[ _-]+(?:TO[ _-]+(?:OUTPUT|EXTRACT)|DETECTED|FOUND)(?:[ _-]+IN[ _-]+IMAGE\.?)?)?|NO[ _-]+(?:READABLE|LEGIBLE)[ _-]+TEXT\.?|EMPTY[ _-]+STRING\.?|BLANK[ _-]+PAGE|QR[ _-]*CODE|CODE[ _-]*IMAGE|IMAGE|BAR[ _-]*CODE|ILLEGIBLE(?:[ _-]+(?:HANDWRITING|TEXT))?|UNREADABLE(?:[ _-]+TEXT|[ _-]+DUE[ _-]+TO[ _-]+[^\]\r\n]{1,60})?|无法识别|无文字|无文本|空白页)[ \t]*\\?\]|\([ \t]*(?:NO[ _-]+TEXT(?:[ _-]+(?:TO[ _-]+(?:OUTPUT|EXTRACT)|DETECTED|FOUND)(?:[ _-]+IN[ _-]+IMAGE\.?)?)?|NO[ _-]+(?:READABLE|LEGIBLE)[ _-]+TEXT\.?|EMPTY[ _-]+STRING\.?|BLANK[ _-]+PAGE|UNREADABLE|无法识别|无文字|无文本|空白页)[ \t]*\)|（[ \t]*(?:无法识别|无文字|无文本|空白页)[ \t]*）/giu;
const modelControlToken=/<\|(?:content_end|endoftext|im_end|im_start|eot_id|end_of_text)\|>/giu;
const ocrMetaLine=/^(?:The image (?:contains|provided is|shows|appears to be)\b.*(?:barcode|qr[ _-]*code|non-text|no textual content|no legible text|empty string|ocr output|blank page|cannot be extracted|background ruled lines|stylistic|horizontal line|should not output|output nothing).*|The image (?:is|appears) too blurry to recognize any text.*|The image provided is a graphic design and does not contain any (?:chart|data|text).*|(?:You are a set of three basic icons.*)?There is no text to extract(?: numerical data)? from the image\.?|The OCR result should be empty\b.*|The following table provides the original text:.*the text in the source image.*|According to (?:the instructions|Rule \d+),.*(?:ocr|empty string|non-text|background|stylistic|placeholder|no legible|not clearly visible|edge noise|figures\/diagrams).*|Therefore, the correct(?:ed)? OCR (?:output|text) is.*|No text or placeholder characters should be output.*|No textual content can be extracted\.?)\s*$/iu;
const ocrSystemPromptStart=/^(?:You are an?\s+AI assistant specialized in OCR\.|You are provided with the original document image\.\s*Please follow these instructions)/iu;
const emptyMdImage=/!\[\s*\]\(\s*['"]?img_url['"]?\s*\)/giu;
const asciiControlChars=/[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
// 仅匹配含完整时分秒且分隔符明显混合破损的角标时间（绝不匹配全空格流水时间或无秒位的法院保全期限 2020-2022-10-29 10-28）。
const mixedBrokenDateTime='(?:(?:19|20)\\d{2}[-\\/.]\\d{2}[ \\t]+\\d{2}[ \\t]+(?:[01]?\\d|2[0-3])[-:： \\t][0-5]\\d[-:： \\t][0-5]\\d|(?:19|20)\\d{2}[-\\/.]\\d{2}[-\\/.]\\d{2}[ \\t]+(?:[01]?\\d|2[0-3])(?:-[0-5]\\d[-:： \\t][0-5]\\d|[:：][0-5]\\d[ \\t][0-5]\\d))';
const garbledCornerTimestamp=new RegExp(`^${mixedBrokenDateTime}$`,'u');
// 仅用于非表格/列表/代码/公式块：排除年份区间前缀（如 2020-2022-）和小数点左邻（如 1.4102），且要求完整时分秒。
const garbledStampedPrefix=new RegExp(`(?<![\\p{L}\\p{N}.])(?!(?:19|20)\\d{2}-)\\d{4,10}(?:(?:\\\\?[_＿]|-)+${mixedBrokenDateTime}|[ ]+(?:19|20)\\d{2}[-\\/.]\\d{2}[ ]+\\d{2}[ ]+(?:[01]?\\d|2[0-3])[:：][0-5]\\d[:：][0-5]\\d)(?!\\d)`,'gu');
const date='(?:19|20)\\d{2}(?:[-/.]\\d{1,2}[-/.]\\d{1,2}|年\\d{1,2}月\\d{1,2}日)';
const time='(?:[01]?\\d|2[0-3])[:：][0-5]\\d(?:[:：][0-5]\\d)?(?:\\.\\d{1,3})?';
const watermark=new RegExp(`(?<![\\p{L}\\p{N}.])(?:\\d{3,10}(?:\\\\?[_＿]|[ .-])+|(?:扫描时间|扫描日期|打印时间)[ \\t]*[:：]?[ \\t]*)${date}[ Tt]+${time}(?!\\d)`,'gu');
// 表格单元格内禁止把“金额 + 空格 + 时间”当作扫描戳，仅识别显式下划线或中文扫描/打印时间标签。
const tableWatermark=new RegExp(`(?<![\\p{L}\\p{N}.])(?:\\d{3,10}\\\\?[_＿]+|(?:扫描时间|扫描日期|打印时间)[ \\t]*[:：]?[ \\t]*)${date}[ Tt]+${time}(?!\\d)`,'gu');
const numberLine=/^(?:[0-9０-９]+|[-－—][ \t]*[0-9０-９]+[ \t]*[-－—])$/u;
const scannerBrandLine=/^(?:来自[ \t]*扫描全能王(?:免费版)?|(?:CS[ \t]*)?扫描全能王(?:[ \t]*3亿人[都在要在]{2}[^\r\n]{0,16})?|3亿人[都在要在]{2}[^\r\n]{0,16})$/iu;
const openFenceLine=/^```[a-z0-9_+-]{0,20}$/i;
const openLangFenceLine=/^```[a-z0-9_+-]{1,20}$/i;
const bareFenceLine=/^```$/;
const fenceWrapperLine=/^\s*```[a-z0-9_+-]{0,20}\s*$/i;
const bracketWrapperLine=/^\s*\[\/?(?:code|json|xml)\]\s*$/iu;
function isPromptContinuationBlock(text:string):boolean{
 const trimmed=text.trim();
 if(!trimmed)return true;
 // 严禁吞掉紧随提示词的纯数字、金额或日期行。
 if(/^[\d\s,.:/\-¥￥%$€£]+$/.test(trimmed))return false;
 const cjk=(trimmed.match(/[\u4e00-\u9fff]/g)??[]).length;
 const latin=(trimmed.match(/[A-Za-z]/g)??[]).length;
 if(latin===0)return false;
 // 仅续接具备明确 Markdown 提示词格式（加粗 **、反引号、OCR 提示词分节 # 标题）或 OCR/排版指令专有词的行，避免误吞后续真实英文标题或合同条款。
 const isPromptHeading=/^#{1,6}\s/.test(trimmed)&&/\b(?:General\s+(?:Text|Rules?)|Math\s+Processing|Punctuation|Character\s+Precision|Special\s+Formatting|Formatting\s+Rules?|Output|OCR|Instructions?|Rules?|Guidelines?|Processing)\b/i.test(trimmed);
 const hasPromptMarker=isPromptHeading||/\*\*|`|\b(?:OCR|Rule\s+\d+|Source\s+Image|image\s+shows|line\s+break|cut\s+off|merge\s+it|extsuperscript|LaTeX|Unicode|Markdown|hyphen|punctuation|full-width|half-width|fill-in-the-blank|background\s+ruled|non-text\s+figures)\b/i.test(trimmed);
 if(!hasPromptMarker)return false;
 if(cjk===0)return true;
 return latin>=cjk*3;
}
/** 共用独立数字行识别；入库仍结合扫描证据/业务标签，材料DOCX仅用于独立正文段落，不清空表格单元格。 */
export function isStandaloneNumberLine(text:string):boolean{return numberLine.test(text.trim());}
interface NoiseRange {start:number;end:number}
function noiseRanges(text:string,opts:{isTable?:boolean;allowGarbledStamp?:boolean}={}):NoiseRange[]{
 const ranges:NoiseRange[]=[];
 const activeWatermark=opts.isTable?tableWatermark:watermark;
 const patterns=opts.allowGarbledStamp
  ?[placeholder,modelControlToken,activeWatermark,garbledStampedPrefix,emptyMdImage,asciiControlChars]
  :[placeholder,modelControlToken,activeWatermark,emptyMdImage,asciiControlChars];
 for(const pattern of patterns)for(const match of text.matchAll(pattern))ranges.push({start:match.index,end:match.index+match[0].length});
 for(const line of text.matchAll(/[^\r\n]+/g)){
  const visible=line[0].replace(placeholder,'').replace(activeWatermark,'').trim();
  // 编号和条码标记独占同一字段行，才将二者认定为同一个扫描对象。
  if(/^\s*\d+[ \t]+\\?\[[ \t]*BAR[ _-]*CODE[ \t]*\\?\]\s*$/iu.test(line[0])||visible==='无法识别'||ocrMetaLine.test(line[0].trim()))ranges.push({start:line.index,end:line.index+line[0].length});
 }
 return ranges;
}
/**
 * 共用规则入口：在冻结来源上识别确定扫描噪声，返回原页UTF-16坐标、原文和替换文本；本函数不修改pages。
 *
 * 调用关系（复用规则，不共用整条业务流程）：
 * - 新材料库提取/桌面结果导入：storeExtractedDocument -> cleanScanNoisePages -> 本函数。
 *   调用方发布清理后的提取正文；发生改动时另存原始OCR及cleanup编辑审计，不修改上传原件。
 * - Agent完成后：prepareAgentLibraryMaterials -> compileAgentMaterialPlan -> 本函数。
 *   编译器把这里的编辑合并进Agent计划，重算分册范围，再检查原文定位、重叠、结构和覆盖，之后才允许发布。
 *   Agent工作区的validate-plan.mjs也调用同一编译器；本地工具通过不替代宿主在Agent返回后的再次校验。
 *
 * 与Agent语义清理的分工：
 * - Agent根据正文/位置判断scan_watermark、corner_stamp、ocr_placeholder等片段；不确定的噪声应保留。
 * - 本函数补清理已知占位符、扫描时间戳、具有扫描/跨页证据的角码，以及正文中的百分比/下划线/星号转义；代码和公式不执行格式还原。
 *   不尝试用正则穷举所有乱码、页眉页脚或替Agent判断任意正文；不能为省事泛删数字、日期或符号。
 * - 后续结构/覆盖校验针对编辑后的正文，只证明编辑与结构自洽，不能证明被删片段在业务上确实无意义，
 *   也不会恢复Agent已决定删除的内容；语义判断与机械校验不是互相替代的两次审查。
 *
 * 输入/输出与保护范围：
 * - file_id/page隔离各来源；固定噪声按documentFieldRanges逐字段匹配，不拼接相邻表格单元格或列表项。
 * - 表格/列表不参与独立页角数字推断；普通数字默认保留，扫描签名/角码使用下方各自证据条件。
 * - sensitiveEdits是已有编辑的原页坐标，不是全部业务值清单；add仅对重叠的纯数字候选做避让。
 *   Agent通常不会编辑应保留的金额，因此“未命中sensitiveEdits”不等于数字可安全删除。
 * - 返回编辑包含删除和确定格式替换；调用方须沿同一来源应用/校验，不能当作已发布正文或零误删证明。
 */
export function findScanNoiseEdits(pages:ScanNoisePage[],sensitiveEdits:Pick<ScanNoiseEdit,'file_id'|'page'|'start'|'end'>[]=[],options:ScanNoiseOptions={}):ScanNoiseEdit[]{
 const entries=pages.flatMap(page=>{let cursor=0,previousText='';return page.blocks.map((block,index)=>{
  const value=documentBlocksToText([block]),start=cursor,previous_text=previousText;cursor+=value.length+1;
  if(value.trim())previousText=value.trim();
  return {...page,block,index,previous_text,projection:value,text:block.kind==='table'||block.kind==='list'?'':block.text,start};
 });});
 const stampPattern=/(?<![\p{L}\p{N}.])(\d{4,9})(?:\\?[_＿]|[ \t])*(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(?![\p{L}\p{N}])/gu;
 const candidates=entries.flatMap(entry=>[...entry.text.matchAll(stampPattern)].filter(match=>!entry.text.slice(0,match.index).replace(/[\d\s/\\_.:!\-]/g,'')).map(match=>({entry,match})));
 const groups=new Map<string,{markedPages:Set<number>}>();
 for(const {entry,match} of candidates){const key=`${entry.file_id}:${match[2]}`,group=groups.get(key)??{markedPages:new Set<number>()};if(/[_＿]/.test(match[0]))group.markedPages.add(entry.page);groups.set(key,group);}
 const stamps=candidates.filter(({entry,match})=>{const group=groups.get(`${entry.file_id}:${match[2]}`)!;return group.markedPages.size>=2;});
 const scannerIds=new Map<string,Set<string>>();
 for(const {entry,match} of stamps){const ids=scannerIds.get(entry.file_id)??new Set<string>();ids.add(match[1]!);scannerIds.set(entry.file_id,ids);}
 const edits:ScanNoiseEdit[]=[];
 const followsBusinessLabel=(entry:typeof entries[number])=>{
  const label=entry.previous_text;
  return label.length<=32&&!/[\r\n]/.test(label)&&/(?:金额|本金|利息|费用|价款|余额|合计|总计|数量|面积|期限|天数|期数|编号|账号|案号|电话|邮编)[：:\s]*$/u.test(label);
 };
 const followsTimeLabel=(entry:typeof entries[number])=>{
  const label=entry.previous_text;
  return label.length<=32&&!/[\r\n]/.test(label)&&/(?:时间|日期|开庭|宣判|签收|送达|落款|出具|签订|付款)[：:\s]*$/u.test(label);
 };
 const add=(entry:typeof entries[number],a=0,b=entry.text.length)=>{if(numberLine.test(entry.text.trim())&&followsBusinessLabel(entry))return;if(numberLine.test(entry.text.trim())&&sensitiveEdits.some(edit=>edit.file_id===entry.file_id&&edit.page===entry.page&&edit.start<entry.start+b&&edit.end>entry.start+a))return;if(b>a&&!edits.some(edit=>edit.file_id===entry.file_id&&edit.page===entry.page&&edit.start===entry.start+a&&edit.end===entry.start+b))edits.push({file_id:entry.file_id,page:entry.page,start:entry.start+a,end:entry.start+b,source_text:entry.text.slice(a,b),replacement_text:''});};
 const addProjection=(entry:typeof entries[number],a:number,b:number)=>{if(b>a&&!edits.some(edit=>edit.file_id===entry.file_id&&edit.page===entry.page&&edit.start===entry.start+a&&edit.end===entry.start+b))edits.push({file_id:entry.file_id,page:entry.page,start:entry.start+a,end:entry.start+b,source_text:entry.projection.slice(a,b),replacement_text:''});};
 // 识别整页内 VLM OCR 系统提示词泄漏段及孤立无配对的代码围栏行。
 const promptLeakBlocks=new Set<string>();
 const fenceCleanupBlocks=new Set<string>();
 for(const page of pages){
  const local=entries.filter(entry=>entry.file_id===page.file_id&&entry.page===page.page);
  let inPrompt=false;
  for(const entry of local){
   const isTextBlock=entry.block.kind!=='table'&&entry.block.kind!=='list';
   const trimmed=isTextBlock?entry.text.trim():'';
   if(isTextBlock&&ocrSystemPromptStart.test(trimmed)){
    inPrompt=true;promptLeakBlocks.add(`${entry.file_id}:${entry.page}:${entry.index}`);continue;
   }
   if(inPrompt){
    const isPromptList=entry.block.kind==='list'&&entry.block.items.every(isPromptContinuationBlock);
    const isPromptTable=entry.block.kind==='table'
     &&(entry.block.caption===undefined||isPromptContinuationBlock(entry.block.caption))
     &&(entry.block.footnotes??[]).every(isPromptContinuationBlock)
     &&entry.block.rows.every(row=>row.cells.every(cell=>isPromptContinuationBlock(cell.text)));
    if((isTextBlock&&isPromptContinuationBlock(entry.text))||isPromptList||isPromptTable){
     if(trimmed||isPromptList&&entry.block.kind==='list'&&entry.block.items.some(item=>item.trim())||isPromptTable&&entry.block.kind==='table'&&documentFieldRanges([entry.block]).some(field=>entry.projection.slice(field.start,field.end).trim()))promptLeakBlocks.add(`${entry.file_id}:${entry.page}:${entry.index}`);
     continue;
    }
    inPrompt=false;
   }
  }
  // 统计页内独占代码围栏块：stripAllFenceLines 时清除全部非 code/formula 的独占围栏行；否则仅清除相邻空围栏与孤立语言围栏。
  const fenceEntries=local.filter(entry=>entry.block.kind!=='table'&&entry.block.kind!=='list'&&entry.block.kind!=='code'&&entry.block.kind!=='formula'&&(openFenceLine.test(entry.text.trim())||bareFenceLine.test(entry.text.trim())));
  if(options.stripAllFenceLines){
   for(const entry of fenceEntries)fenceCleanupBlocks.add(`${entry.file_id}:${entry.page}:${entry.index}`);
  }else{
   const pairedEmpty=new Set<number>();
   for(let i=0;i<local.length-1;i++){
    const cur=local[i]!,nxt=local[i+1]!;
    if(cur.block.kind!=='table'&&cur.block.kind!=='list'&&cur.block.kind!=='code'&&cur.block.kind!=='formula'&&openFenceLine.test(cur.text.trim())&&nxt.block.kind!=='table'&&nxt.block.kind!=='list'&&nxt.block.kind!=='code'&&nxt.block.kind!=='formula'&&bareFenceLine.test(nxt.text.trim())){
     fenceCleanupBlocks.add(`${cur.file_id}:${cur.page}:${cur.index}`);
     fenceCleanupBlocks.add(`${nxt.file_id}:${nxt.page}:${nxt.index}`);
     pairedEmpty.add(cur.index);pairedEmpty.add(nxt.index);
    }
   }
   const remainingFences=fenceEntries.filter(entry=>!pairedEmpty.has(entry.index));
   if(remainingFences.length===1&&openLangFenceLine.test(remainingFences[0]!.text.trim())){
    fenceCleanupBlocks.add(`${remainingFences[0]!.file_id}:${remainingFences[0]!.page}:${remainingFences[0]!.index}`);
   }
  }
 }
 // AI返回后仅清理固定占位符与时间戳；普通数字保留，页角数字由下方跨页证据判断。
 for(const entry of entries){
  const entryKey=`${entry.file_id}:${entry.page}:${entry.index}`;
  const isCodeOrFormula=entry.block.kind==='code'||entry.block.kind==='formula';
  if(promptLeakBlocks.has(entryKey)){
   for(const field of documentFieldRanges([entry.block]))addProjection(entry,field.start,field.end);
   continue;
  }
  if(fenceCleanupBlocks.has(entryKey)){add(entry);continue;}
  if(!isCodeOrFormula&&entry.block.kind!=='table'&&entry.block.kind!=='list'&&bracketWrapperLine.test(entry.text.trim())){add(entry);continue;}
  // 清理独立整行的扫描软件品牌水印及常见 OCR 畸变（正文内嵌提及保留）。
  if(entry.block.kind!=='table'&&entry.block.kind!=='list'&&scannerBrandLine.test(entry.text.trim())){add(entry);continue;}
  // 固定噪声只在单个结构字段内匹配，不能拼接相邻单元格/列表项的业务值。
  for(const field of documentFieldRanges([entry.block])){
   const text=entry.projection.slice(field.start,field.end);
   // 入库显式启用；整字段删除优先于其他编辑，避免范围重叠。Agent计划默认规则不变。
   if(options.englishOnlyParagraphs&&isEnglishOnlyParagraph(text)){addProjection(entry,field.start,field.end);continue;}
   // 非 code/formula 字段内独占一行的 [code]/[json]/[xml] 及（显式启用时）``` 包装标记。
   if(!isCodeOrFormula){
    for(const line of text.matchAll(/[^\r\n]+/g)){
     if(bracketWrapperLine.test(line[0])||(options.stripAllFenceLines&&fenceWrapperLine.test(line[0])))addProjection(entry,field.start+line.index,field.start+line.index+line[0].length);
    }
   }
   // 非表格/列表字段中独立成行的破损分隔符角标时间戳（避开时间业务标签后内容）。
   if(entry.block.kind!=='table'&&entry.block.kind!=='list'&&!followsTimeLabel(entry)){
    for(const line of text.matchAll(/[^\r\n]+/g)){
     if(garbledCornerTimestamp.test(line[0].trim()))addProjection(entry,field.start+line.index,field.start+line.index+line[0].length);
    }
   }
   if(entry.block.kind==='code'||entry.block.kind==='formula')continue;
   for(const range of noiseRanges(text,{isTable:entry.block.kind==='table',allowGarbledStamp:entry.block.kind!=='table'&&entry.block.kind!=='list'&&!followsTimeLabel(entry)}))addProjection(entry,field.start+range.start,field.start+range.end);
   for(const edit of materialMarkupEdits(text,{preserveEscapes:false}))edits.push({...edit,file_id:entry.file_id,page:entry.page,start:entry.start+field.start+edit.start,end:entry.start+field.start+edit.end});
   for(const match of text.matchAll(/\$([+-]?\d+(?:\.\d+)?)\\%\$/g))edits.push({file_id:entry.file_id,page:entry.page,start:entry.start+field.start+match.index!,end:entry.start+field.start+match.index!+match[0].length,source_text:match[0],replacement_text:match[1]+'%'});
  }
 }
 for(const {entry,match} of stamps)add(entry,match.index!,match.index!+match[0].length);
 const numeric=(text:string)=>/^\d{1,3}[!Il]?$/.test(text.trim())?Number(text.trim().replace(/[!Il]$/,'1')):null;
 const margins=entries.filter(entry=>{
  if(!entry.text.trim()||!scannerIds.has(entry.file_id))return false;
  const before=entry.blocks.slice(0,entry.index),after=entry.blocks.slice(entry.index+1);
  const numericOrEmpty=(blocks:DocumentBlock[])=>blocks.every(block=>{const text=documentBlocksToText([block]);return !text.trim()||block.kind!=='table'&&block.kind!=='list'&&(numeric(text)!==null||scannerIds.get(entry.file_id)?.has(text.trim()));});
  return numericOrEmpty(after)||/^0\d{2}$/.test(entry.text.trim())&&numericOrEmpty(before);
 });
 const sequences=new Map<string,Set<number>>();
 for(const entry of margins){const value=numeric(entry.text);if(value===null||Math.abs(value-entry.page)>5)continue;const key=`${entry.file_id}:${value-entry.page}`,set=sequences.get(key)??new Set<number>();set.add(entry.page);sequences.set(key,set);}
 // 扫描号/跨页证据不能覆盖明确的业务标签；add在前一块为金额、数量等标签时保留独立数字。
 for(const entry of margins){const value=numeric(entry.text);if(scannerIds.get(entry.file_id)?.has(entry.text.trim())||value!==null&&(sequences.get(`${entry.file_id}:${value-entry.page}`)?.size??0)>=3)add(entry);}
 // C类角码仅在页边界且已有同文件重复扫描签名证据时清理，正文/表格里的同形业务值保留。
 for(const entry of entries)if(scannerIds.has(entry.file_id)&&(entry.index===0||entry.index===entry.blocks.length-1)&&/^(?:C{1,2}[. ]?\d+|\[[ \t]*C[ \t]*\]\d+)$/i.test(entry.text.trim()))add(entry);
 // 已确认扫描签名之后的短页角串，例如“00! / 1”；业务段落或表格会中断该尾部簇。
 for(const page of pages){const local=entries.filter(entry=>entry.file_id===page.file_id&&entry.page===page.page);let suffix=false;
  for(const entry of local){const isStamp=stamps.some(stamp=>stamp.entry===entry);if(isStamp){suffix=true;continue;}
   if(!entry.text.trim()&&entry.block.kind!=='table'&&entry.block.kind!=='list')continue;
   if(suffix&&numeric(entry.text)!==null&&entry.text.trim().length<=3){add(entry);continue;}
   suffix=false;
  }
 }
 const merged:ScanNoiseEdit[]=[];
 const pageTextByKey=new Map(pages.map(page=>[`${page.file_id}:${page.page}`,documentBlocksToText(page.blocks)]));
 for(const edit of edits.sort((a,b)=>a.file_id.localeCompare(b.file_id)||a.page-b.page||a.start-b.start||b.end-a.end)){
  const prior=merged.at(-1);
  if(prior&&prior.file_id===edit.file_id&&prior.page===edit.page&&edit.start<=prior.end&&prior.replacement_text===''&&edit.replacement_text===''){
   prior.end=Math.max(prior.end,edit.end);prior.source_text=(pageTextByKey.get(`${edit.file_id}:${edit.page}`)??'').slice(prior.start,prior.end);
  }else if(prior&&prior.file_id===edit.file_id&&prior.page===edit.page&&edit.start<prior.end){
   // 已覆盖的格式片段无需重复编辑；其他冲突不扩大既有范围，忽略后项。
   continue;
  }else merged.push({...edit});
 }
 return merged;
}
/**
 * 将共用规则应用到结构副本，返回{edits,pages}；保留页/块和表格形状，不写入原件或发布结果。
 * 提取发布前使用本适配器；Agent编译器直接取findScanNoiseEdits的编辑合并计划，避免另改正文导致坐标失配。
 * 本函数不调用Agent，也不做敏感信息或业务语义验收；提取原始OCR/编辑审计由storeExtractedDocument保存。
 */
export function cleanScanNoisePages(pages:ScanNoisePage[],options:ScanNoiseOptions={}){
 const edits=findScanNoiseEdits(pages,[],options),byPage=new Map<string,ScanNoiseEdit[]>();
 for(const edit of edits){const key=`${edit.file_id}:${edit.page}`,list=byPage.get(key)??[];list.push(edit);byPage.set(key,list);}
 for(const list of byPage.values())list.sort((a,b)=>b.start-a.start);
 return {edits,pages:pages.map(page=>{
  const blocks=structuredClone(page.blocks),pageEdits=byPage.get(`${page.file_id}:${page.page}`)??[];let blockStart=0;
  for(const block of blocks){
   const length=documentBlocksToText([block]).length;
   for(const field of documentBlockFields(block)){
    const start=blockStart+field.start,end=blockStart+field.end;let text=field.text;
    for(const edit of pageEdits)if(edit.start>=start&&edit.end<=end)text=text.slice(0,edit.start-start)+edit.replacement_text+text.slice(edit.end-start);
    field.set(text);
   }
   blockStart+=length+1;
  }
   return {...page,blocks};
 })};
}
/** 单轮纯文本纯净化：识别代码块/显示公式/制表符表行并按逻辑页切分以恢复跨页扫描号证据，保留原始换行符与行序。 */
function purifyMaterialTextOnce(text:string,options:ScanNoiseOptions={}):PurifyMaterialTextReport{
 const parts=text.split(/(\r\n|\r|\n)/);
 const lines:string[]=[],seps:string[]=[];
 for(let i=0;i<parts.length;i+=2){
  lines.push(parts[i]??'');
  if(i+1<parts.length)seps.push(parts[i+1]!);
 }
 const kinds:Array<'paragraph'|'code'|'formula'|'table'>=lines.map(()=>'paragraph');
 // 始终标记非空成对代码围栏内部行（即使 stripAllFenceLines=true，也仅移除外层围栏行并保护内部代码/JSON 不被反转义或去标签）。
 for(let i=0;i<lines.length;i++){
  if(!openFenceLine.test(lines[i]!.trim()))continue;
  let closeIdx=-1,hasContent=false;
  for(let j=i+1;j<lines.length;j++){
   const t=lines[j]!.trim();
   if(bareFenceLine.test(t)){closeIdx=j;break;}
   if(openLangFenceLine.test(t))break;
   if(t)hasContent=true;
  }
  if(closeIdx>i+1&&hasContent){
   for(let k=i+1;k<closeIdx;k++)kinds[k]='code';
   i=closeIdx;
  }
 }
 // 确定性保护独立合法 JSON 对象/数组行及多行块，保证 stripAllFenceLines 剥离围栏后二次重跑仍不误伤 JSON。
 const isValidJsonContainer=(candidate:string)=>{
  if(candidate.length>65536)return false;
  try{
   const parsed=JSON.parse(candidate);
   return parsed!==null&&typeof parsed==='object';
  }catch{
   return false;
  }
 };
 for(let i=0;i<lines.length;i++){
  if(kinds[i]==='code')continue;
  const t=lines[i]!.trim();
  if(((t.startsWith('{')&&t.endsWith('}'))||(t.startsWith('[')&&t.endsWith(']')))&&isValidJsonContainer(t)){
   kinds[i]='code';
   continue;
  }
  if(t==='{'||t==='['){
   const closeChar=t==='{'?'}':']';
   const maxJ=Math.min(lines.length-1,i+200);
   for(let j=i+1;j<=maxJ;j++){
    if(kinds[j]==='code')break;
    if(lines[j]!.trim()===closeChar&&isValidJsonContainer(lines.slice(i,j+1).join('\n'))){
     for(let k=i;k<=j;k++)kinds[k]='code';
     i=j;
     break;
    }
   }
  }
 }
 // 标记单行与多行 $$...$$ 显示公式。
 let inFormula=false;
 for(let i=0;i<lines.length;i++){
  if(kinds[i]==='code')continue;
  const t=lines[i]!.trim();
  if(t==='$$'){
   kinds[i]='formula';
   inFormula=!inFormula;
  }else if(inFormula){
   kinds[i]='formula';
  }else if(t.startsWith('$$')&&t.endsWith('$$')&&t.length>=4){
   kinds[i]='formula';
  }else if(lines[i]!.includes('\t')){
   kinds[i]='table';
  }
 }
 const pageBreakLine=/^(?:【(?:第\s*\d+\s*页|原附件第\s*\d+\s*页|附件\s*\d+)】|---)$/;
 const pages:ScanNoisePage[]=[{file_id:'plain',page:1,blocks:[]}];
 const positions:Array<{pageIdx:number;blockIdx:number}>=[];
 let inPromptLeak=false;
 for(let i=0;i<lines.length;i++){
  const line=lines[i]!,kind=kinds[i]!,trimmed=line.trim();
  if(kind==='paragraph'&&ocrSystemPromptStart.test(trimmed)){
   inPromptLeak=true;
  }else if(inPromptLeak){
   const stillPrompt=kind==='table'
    ?line.split('\t').every(cell=>isPromptContinuationBlock(cell))
    :(kind==='paragraph'&&isPromptContinuationBlock(line));
   if(!stillPrompt)inPromptLeak=false;
  }
  const isBreak=!inPromptLeak&&(kind==='paragraph')&&(pageBreakLine.test(trimmed)||(/^#\s+/.test(trimmed)&&pages.at(-1)!.blocks.length>=10));
  if(isBreak&&pages.at(-1)!.blocks.length>0){
   pages.push({file_id:'plain',page:pages.length+1,blocks:[]});
  }
  const pageIdx=pages.length-1,blocks=pages[pageIdx]!.blocks,blockIdx=blocks.length;
  if(kind==='table'){
   blocks.push({id:`l${i+1}`,kind:'table',rows:[{cells:line.split('\t').map(cell=>({text:cell}))}]});
  }else{
   blocks.push({id:`l${i+1}`,kind,text:line});
  }
  positions.push({pageIdx,blockIdx});
 }
 const result=cleanScanNoisePages(pages,options);
 let out='';
 for(let i=0;i<positions.length;i++){
  const {pageIdx,blockIdx}=positions[i]!;
  const block=result.pages[pageIdx]!.blocks[blockIdx]!;
  if(block.kind==='table'){
   const joined=block.rows[0]!.cells.map(c=>c.text).join('\t');
   // 若被清空的提示词 table 行原本非空且所有单元格均被清成空串，不保留孤立制表符。
   out+=lines[i]!.trim()&&joined.trim()===''&&block.rows[0]!.cells.every(c=>c.text==='')?'':joined;
  }else{
   out+=block.kind==='list'?block.items.join('\n'):block.text;
  }
  if(i<seps.length)out+=seps[i];
 }
 return {text:out,changed:out!==text,edit_count:result.edits.length,edits:result.edits};
}
/** 统一纯文本纯净化审计入口：先在保留代码围栏边界下最多执行 3 轮不动点收敛，若启用 stripAllFenceLines 再于末轮剥离围栏并继续保护其内部代码/JSON。 */
export function purifyMaterialTextWithReport(text:string,options:ScanNoiseOptions={}):PurifyMaterialTextReport{
 let current=text;
 const allEdits:ScanNoiseEdit[]=[];
 const convergeOptions=options.stripAllFenceLines?{...options,stripAllFenceLines:false}:options;
 for(let pass=0;pass<3;pass++){
  const res=purifyMaterialTextOnce(current,convergeOptions);
  if(!res.changed||res.edit_count===0)break;
  allEdits.push(...res.edits);
  current=res.text;
 }
 if(options.stripAllFenceLines){
  const finalRes=purifyMaterialTextOnce(current,options);
  if(finalRes.changed&&finalRes.edit_count>0){
   allEdits.push(...finalRes.edits);
   current=finalRes.text;
  }
 }
 return {text:current,changed:current!==text,edit_count:allEdits.length,edits:allEdits};
}
/** 统一纯文本纯净化入口：内部复用 purifyMaterialTextWithReport()，不维护第二套规则。 */
export function purifyMaterialText(text:string,options:ScanNoiseOptions={}):string{
 return purifyMaterialTextWithReport(text,options).text;
}
