/**
 * 职责：过滤英文说明段及较长的纯英文OCR截断段，保留网址、邮箱、编号、单位及中英混排。
 * 入口：isEnglishOnlyParagraph()供入库审计使用；filterEnglishOnlyBlocks()/filterEnglishOnlyText()供材料导出及旧提取使用。
 * 只操作内存副本，不判断英文是否具有业务价值；数字、标点及中英混合段落保留。
 */
import type {DocumentBlock} from './document-structure';
import {documentBlockFields} from './prepared-structure';

// 完整英文句至少两词；无句末标点时，至少八词且含小写字母才视为OCR说明残片，避免删除全大写英文标题。
// 允许单词间斜杠（如 figures/diagrams、and/or），排除制表符分隔表头、URL（:// 或 //）和首尾斜杠路径。
const englishOnlyCharacters=/^[A-Za-z \n\r,.;:!?"'“”‘’()\[\]—–\-\/]+$/u;
const englishSentenceEnding=/[.!?]["'“”‘’)]*$/u;
const englishTrailingAbbrev=/\b(?:Co|Ltd|Inc|Corp|LLC|No|St|Rd|Ave|Dr|Mr|Mrs|Ms|Dept|Tel|Ref|P\.R\.C)\.(?:["'“”‘’)]*)$/iu;
const englishTrailingInitials=/(?:\b[A-Za-z]\.){2,}["'“”‘’)]*$/u;
const englishEntityTerms=/\b(?:Co\.?,?\s*Ltd\.?|Limited|Corporation|Law\s+Firm|Law\s+Offices|Republic\s+of\s+China|Ministry\s+of|Certificate\b|Registered\s+Real\s+Estate\s+Appraiser|Institute\s+of\s+CPAs)\b/iu;
export function isEnglishOnlyParagraph(text:string):boolean{
 const normalized=text.trim();
 if(!englishOnlyCharacters.test(normalized))return false;
 if(normalized.includes('://')||normalized.includes('//')||normalized.startsWith('/')||normalized.endsWith('/'))return false;
 const words=normalized.match(/\b[A-Za-z]+\b/g)??[];
 if(words.length<2)return false;
 // 先保护含公司/机构/官方双语证照术语的英文段落，避免句末标点分支误删官方双语证书正文。
 if(englishEntityTerms.test(normalized))return false;
 if(englishSentenceEnding.test(normalized)){
  if(englishTrailingAbbrev.test(normalized)||englishTrailingInitials.test(normalized))return false;
  return true;
 }
 if(words.length>=8&&/[a-z]/.test(normalized)){
  const rest=words.slice(1);
  const capitalized=rest.filter(word=>/^[A-Z]/.test(word)).length;
  if(capitalized/rest.length>=0.4)return false;
  return true;
 }
 return false;
}

/** 一个结构字段视为一个段落；换行仍属于该段，表格逐单元格、列表逐项处理，保留ID和合并关系。 */
export function filterEnglishOnlyBlocks(blocks:DocumentBlock[]):DocumentBlock[]{
 const result=structuredClone(blocks);
 for(const block of result)for(const field of documentBlockFields(block))if(isEnglishOnlyParagraph(field.text))field.set('');
 return result;
}

/** 无结构的材料导出与现有Markdown渲染器一致，每行是一个段落；制表符字段分别判定。 */
export function filterEnglishOnlyText(text:string):string{
 return text.split(/(\r\n|\r|\n)/).map(part=>part.split('\t').map(field=>isEnglishOnlyParagraph(field)?'':field).join('\t')).join('');
}
