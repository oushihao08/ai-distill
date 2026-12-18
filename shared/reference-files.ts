/**
 * 跨项目私有标答契约。只解析数据、文件名、引用范围和可渲染公式边界。
 * 不读写文件或数据库，不执行公式，不根据标答判断答题质量。
 */
export type ReferenceCell = string | number | boolean | null | { formula: string; cached_value: number | null };
export interface ReferenceSheet {
  name: string;
  columns: string[];
  rows: ReferenceCell[][];
}
export type ReferenceFile =
  | { name: string; pdf: boolean; paragraphs: number[] }
  | { name: string; pdf: boolean; sheets: ReferenceSheet[] };

const text = {type:'string', minLength:1};
const list = (items:unknown) => ({type:'array', items, minItems:1});
const object = (properties:Record<string,unknown>) => ({
  type:'object', additionalProperties:false, properties, required:Object.keys(properties),
});
const cell = {anyOf:[
  {type:'string'}, {type:'number'}, {type:'boolean'}, {type:'null'},
  object({formula:text, cached_value:{anyOf:[{type:'number'},{type:'null'}]}}),
]};
const sheet = object({name:text, columns:list(text), rows:list(list(cell))});
const pdf = {type:'boolean'};
export const referenceFilesSchema = {
  type:'array',
  items:{anyOf:[
    object({name:{...text,pattern:'\\.docx$'}, pdf, paragraphs:{type:'array',items:{type:'integer',minimum:1}}}),
    object({name:{...text,pattern:'\\.xlsx$'}, pdf, sheets:list(sheet)}),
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

function nonempty(value:unknown):value is string {
  return typeof value==='string' && !!value.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(value);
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
function validCell(value:unknown):value is ReferenceCell {
  if(value===null || typeof value==='boolean' || Number.isFinite(value))return true;
  if(typeof value==='string')return value.length<=30_000 && (!value.trim() || nonempty(value));
  if(!record(value,['formula','cached_value']) || !nonempty(value.formula))return false;
  if(value.cached_value!==null && !Number.isFinite(value.cached_value))return false;
  const expression=value.formula.replace(/^=/,'');
  if(!expression.trim() || expression.length>8192 || /[\x00-\x1f\[\]|\\#]/.test(expression))return false;
  const tokens=expression.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'!/g,'0');
  if(/["']/.test(tokens))return false;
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

export function parseReferenceFiles(raw:unknown,referenceAnswer:string):ReferenceFile[] {
  if(!Array.isArray(raw))throw new Error('reference_files 应为数组');
  const parts=referenceParagraphs(referenceAnswer);
  const names=new Set<string>();
  return raw.map((value):ReferenceFile=>{
    if(!record(value,['name','pdf','paragraphs']) && !record(value,['name','pdf','sheets']))throw new Error('标答文件字段无效');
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
      return {name,pdf,paragraphs};
    }
    if(!Array.isArray(value.sheets) || !value.sheets.length || value.sheets.length>200)throw new Error('标答工作簿需有 1 至 200 张工作表');
    const sheets=new Set<string>();
    return {name,pdf,sheets:value.sheets.map((s:unknown)=>parseSheet(s,sheets))};
  });
}
