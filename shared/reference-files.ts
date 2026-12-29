/**
 * 跨项目私有标答契约。只解析数据、文件名、引用范围和可渲染公式边界。
 * 不读写文件或数据库，不执行公式，不根据标答判断答题质量。
 */
export type ReferenceCachedValue = number | string | boolean | null;
export type ReferenceCell = string | number | boolean | null | { formula: string; cached_value: ReferenceCachedValue };
export interface ReferenceSheet {
  name: string;
  columns: string[];
  rows: ReferenceCell[][];
}
interface WordReview {
  track_changes: boolean;
  comments: {paragraph:number; note_paragraph:number}[];
}
interface SheetReview {
  comments: {sheet:string; row:number; column:number; note_paragraph:number}[];
}
/** 仅含可随分件公开的业务属性。人员由交付时按题绑定，时间由文件引擎记录。 */
export type ReferenceProperties = {title:string; subject?:string; description?:string};
export type ReferenceFile = {name:string; pdf:boolean; properties?:ReferenceProperties} & (
  | { paragraphs: number[]; internal_review?:WordReview }
  | { sheets: ReferenceSheet[]; internal_review?:SheetReview }
);

const text = {type:'string', minLength:1};
const list = (items:unknown) => ({type:'array', items, minItems:1});
const object = (properties:Record<string,unknown>) => ({
  type:'object', additionalProperties:false, properties, required:Object.keys(properties),
});
const cell = {anyOf:[
  {type:'string'}, {type:'number'}, {type:'boolean'}, {type:'null'},
  object({formula:text, cached_value:{anyOf:[{type:'number'},{type:'string'},{type:'boolean'},{type:'null'}]}}),
]};
const sheet = object({name:text, columns:list(text), rows:list(list(cell))});
const position = {type:'integer',minimum:1};
const docFields = {name:{...text,pattern:'\\.docx$'},pdf:{type:'boolean'},paragraphs:{type:'array',items:position}};
const bookFields = {name:{...text,pattern:'\\.xlsx$'},pdf:{type:'boolean'},sheets:list(sheet)};
export const referenceFilesSchema = {
  type:'array',
  items:{anyOf:[object(docFields),object(bookFields)]},
};
// Only authoring plans explicitly opting into internal review expose these variants.
const reviewVariants = [
    ...referenceFilesSchema.items.anyOf,
    object({...docFields,pdf:{type:'boolean',enum:[false]},internal_review:object({
      track_changes:{type:'boolean'},
      comments:{type:'array',items:object({paragraph:position,note_paragraph:position})},
    })}),
    object({...bookFields,pdf:{type:'boolean',enum:[false]},internal_review:object({
      comments:list(object({sheet:text,row:position,column:position,note_paragraph:position})),
    })}),
];
const businessFields = {title:text,subject:text,description:text};
export const reviewReferenceFilesSchema = {
  type:'array', items:{anyOf:[
    ...reviewVariants,
    ...reviewVariants.map(variant=>object({...variant.properties,properties:object(businessFields)})),
  ]},
};

/** 一个或多个空行分节，节内保留换行和表格制表符。序号从 1 起。 */
export function referenceParagraphs(text:string):string[] {
  return text.replace(/\r\n?/g,'\n').split(/\n(?:[ \t]*\n)+/).filter(p=>p.trim().length>0);
}

function record(value:unknown, keys:string[]):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value)
    && Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key));
}

const illegalXmlChar = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u;
const formulaError = /^#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|CALC!|SPILL!)$/i;
function validTextCell(value:unknown):value is string {
  return typeof value==='string' && value.length<=30_000 && !illegalXmlChar.test(value) && !formulaError.test(value.trim());
}
function nonempty(value:unknown):value is string {
  return typeof value==='string' && !!value.trim() && !illegalXmlChar.test(value);
}

// 仅允许工作簿内常用函数，禁止外部工作簿、DDE、宏及网络调用。
const functions = new Set([
  'ABS','AND','AVERAGE','AVERAGEIF','AVERAGEIFS','CEILING','CHOOSE','COUNT','COUNTA','COUNTBLANK',
  'COUNTIF','COUNTIFS','DATE','DATEDIF','DAY','DAYS','EDATE','EOMONTH','EXACT','FALSE','FLOOR',
  'HLOOKUP','IF','IFERROR','IFNA','INDEX','INT','ISBLANK','ISERROR','ISNA','ISNUMBER','ISTEXT',
  'LEFT','LEN','LOOKUP','MATCH','MAX','MID','MIN','MOD','MONTH','NETWORKDAYS','NOT','OR','POWER',
  'PRODUCT','RIGHT','ROUND','ROUNDDOWN','ROUNDUP','SIGN','SUBTOTAL','SUM','SUMIF','SUMIFS',
  'SUMPRODUCT','TEXT','TRUE','TRUNC','VALUE','VLOOKUP','WEEKDAY','WORKDAY','YEAR','YEARFRAC',
]);
function validCachedValue(value:unknown):value is ReferenceCachedValue {
  return value===null || typeof value==='boolean' || Number.isFinite(value) || validTextCell(value);
}
function validCell(value:unknown):value is ReferenceCell {
  if(value===null || typeof value==='boolean' || Number.isFinite(value))return true;
  if(typeof value==='string')return validTextCell(value);
  if(!record(value,['formula','cached_value']) || !nonempty(value.formula))return false;
  if(!validCachedValue(value.cached_value))return false;
  const expression=value.formula.replace(/^=/,'');
  if(!expression.trim() || expression.length>8192 || /[\x00-\x1f\[\]]/.test(expression))return false;
  const tokens=expression.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'!/g,'0');
  if(/["'|\\#]/.test(tokens))return false;
  for(const call of tokens.matchAll(/([^\s()+\-*\/^&,=<>%;:]+)\s*\(/gu)){
    if(!functions.has(call[1]!.toUpperCase()))return false;
  }
  return true;
}

function parseSheet(value:unknown,names:Set<string>):ReferenceSheet {
  if(!record(value,['name','columns','rows']))throw new Error('标答工作表字段无效');
  const {name,columns,rows}=value;
  if(!nonempty(name) || name.length>31 || name!==name.trim() || /[\\/?*\[\]:\x00-\x1f]|^'|'$/.test(name)
    || names.has(name.normalize().toLowerCase()))throw new Error('标答工作表名称无效或重名');
  names.add(name.normalize().toLowerCase());
  if(!Array.isArray(columns) || !columns.length || columns.length>16_384
    || !columns.every(c=>nonempty(c) && c.length<=30_000) || new Set(columns).size!==columns.length){
    throw new Error('标答表列名无效或重复');
  }
  if(!Array.isArray(rows) || !rows.length || rows.length>=1_048_576)throw new Error('标答表行结构无效');
  for(const [index,row] of rows.entries()){
    if(!Array.isArray(row) || row.length!==columns.length || !row.every(validCell)){
      throw new Error('标答工作表 '+name+' 第 '+(index+2)+' 行宽度、数据类型或公式不支持');
    }
  }
  return {name,columns,rows};
}

function indexIn(value:unknown,length:number):value is number {
  return typeof value==='number' && Number.isInteger(value) && value>=1 && value<=length;
}

function noteIndex(value:unknown,parts:string[]) {
  if (!indexIn(value,parts.length) || !nonempty(parts[value-1])) throw new Error('审改意见段号或文本无效');
  return value;
}

function wordReview(raw:unknown,parts:string[],selected:number[]):WordReview {
  if (!record(raw,['track_changes','comments']) || typeof raw.track_changes!=='boolean' ||
      !Array.isArray(raw.comments) || (!raw.comments.length && !raw.track_changes)) throw new Error('内部审改稿声明无效');
  const targets=new Set<number>();
  const comments=raw.comments.map((item:unknown)=>{
    if (!record(item,['paragraph','note_paragraph']) || !indexIn(item.paragraph,parts.length)) {
      throw new Error('批注目标段号无效');
    }
    const paragraph=item.paragraph;
    if ((selected.length && selected.indexOf(paragraph)<0) ||
        selected.indexOf(paragraph)!==selected.lastIndexOf(paragraph) || targets.has(paragraph)) {
      throw new Error('批注须对应本件唯一选中段落，每段一条');
    }
    targets.add(paragraph);
    const note_paragraph=noteIndex(item.note_paragraph,parts);
    if (paragraph===note_paragraph) throw new Error('批注应引用单独的意见段');
    return {paragraph,note_paragraph};
  });
  return {track_changes:raw.track_changes,comments};
}

function sheetReview(raw:unknown,parts:string[],sheets:ReferenceSheet[]):SheetReview {
  if (!record(raw,['comments']) || !Array.isArray(raw.comments) || !raw.comments.length) {
    throw new Error('工作簿内部批注声明无效');
  }
  const targets=new Set<string>();
  const comments=raw.comments.map((item:unknown)=>{
    if (!record(item,['sheet','row','column','note_paragraph'])) throw new Error('单元格批注字段无效');
    const sheet=sheets.find(s=>s.name===item.sheet);
    if (!sheet || !indexIn(item.row,sheet.rows.length+1) || !indexIn(item.column,sheet.columns.length)) {
      throw new Error('批注表名或行列越界');
    }
    const key=JSON.stringify([sheet.name,item.row,item.column]);
    if (targets.has(key)) throw new Error('单元格批注重复');
    targets.add(key);
    const note_paragraph=noteIndex(item.note_paragraph,parts);
    if (parts[note_paragraph-1].length>32767) throw new Error('单元格批注过长');
    return {sheet:sheet.name,row:item.row,column:item.column,note_paragraph};
  });
  return {comments};
}

function publicProperties(value:unknown):ReferenceProperties {
  if(value!==null && typeof value==='object' && !Array.isArray(value)){
    const keys=Object.keys(value);
    const allowed=new Set(Object.keys(businessFields));
    if(keys.every(k=>allowed.has(k)) && Object.hasOwn(value,'title')){
      const obj=value as Record<string,unknown>;
      const validLine=(v:unknown)=>nonempty(v) && !/[\p{C}\p{Zl}\p{Zp}]/u.test(v);
      if(validLine(obj.title)){
        const result:ReferenceProperties={title:obj.title.trim()};
        for(const opt of ['subject','description'] as const){
          if(Object.hasOwn(obj,opt) && obj[opt]!==undefined){
            if(!validLine(obj[opt]))throw new Error('标答 properties 只接受非空单行 title，可选 subject、description');
            result[opt]=obj[opt].trim();
          }
        }
        return result;
      }
    }
  }
  throw new Error('标答 properties 只接受非空单行 title，可选 subject、description');
}

export function parseReferenceFiles(raw:unknown,referenceAnswer:string):ReferenceFile[] {
  if(!Array.isArray(raw))throw new Error('reference_files 应为数组');
  const parts=referenceParagraphs(referenceAnswer);
  const names=new Set<string>();
  return raw.map((value):ReferenceFile=>{
    const review=value!=null && Object.hasOwn(value,'internal_review');
    const fields=review?['name','pdf','internal_review']:['name','pdf'];
    if(value!=null && Object.hasOwn(value,'properties'))fields.push('properties');
    if(!record(value,[...fields,'paragraphs']) && !record(value,[...fields,'sheets']))throw new Error('标答文件字段无效');
    const metadata=Object.hasOwn(value,'properties')?{properties:publicProperties(value.properties)}:{};
    if(review && value.pdf!==false) throw new Error('内部审改件不直接输出 PDF，请另列清稿');
    const doc=Object.hasOwn(value,'paragraphs');
    const {name,pdf}=value;
    if(!nonempty(name) || typeof pdf!=='boolean' || name!==name.trim() || name.startsWith('.')
      || name.startsWith('~$') || /[\\/:*?"<>|\x00-\x1f]/.test(name) || new TextEncoder().encode(name).length>255
      || !name.endsWith(doc?'.docx':'.xlsx'))throw new Error('标答文件名、扩展名或 PDF 选项无效');
    for(const filename of pdf?[name,name.slice(0,-5)+'.pdf']:[name]){
      const key=filename.normalize().toLowerCase();
      if(names.has(key))throw new Error('标答文件或印本重名');
      names.add(key);
    }
    if(doc){
      const {paragraphs}=value;
      if(!parts.length || !Array.isArray(paragraphs)
        || !paragraphs.every(i=>Number.isInteger(i) && i>=1 && i<=parts.length))throw new Error('标答正文段号越界');
      return {name,pdf,paragraphs,...metadata,...(review?{internal_review:wordReview(value.internal_review,parts,paragraphs)}:{})};
    }
    if(!Array.isArray(value.sheets) || !value.sheets.length || value.sheets.length>200)throw new Error('标答工作簿需有 1 至 200 张工作表');
    const sheetNames=new Set<string>();
    const sheets=value.sheets.map((s:unknown)=>parseSheet(s,sheetNames));
    return {name,pdf,sheets,...metadata,...(review?{internal_review:sheetReview(value.internal_review,parts,sheets)}:{})};
  });
}
