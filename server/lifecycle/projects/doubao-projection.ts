/** 豆包法律作者契约、私有标答版本与阅读稿考点投影；供步骤策略、修订和飞书导出使用，不生成文件。 */
import {DOUBAO_LEGAL_PROJECT_KEYS} from './doubao';
import {reviewReferenceFilesSchema} from '../../../shared/reference-files';
import {ANSWER_LOCAL_TOOLS,OPENROUTER_SERVER_TOOLS} from '../../../shared/types';
import {canonicalJson} from '../../../shared/workflow-config';
import type {AuthoringPlan,StepRegistries} from '../step-types';

/** 只替换外层展示标签；正文、显式计分规则与历史非1分权重原样保留。 */
export function formatDoubaoRubric(rubric:unknown,includeMetadata=false):string {
 if(!Array.isArray(rubric))return '';
 return rubric.map((item:any,index:number)=>{
  if(typeof item==='string')return item;
  const score=item.max_score==null||item.max_score===1?'':`（${item.max_score}分）`;
  const rule=item.rule?`\n计分规则：${item.rule}`:'';
  const metadata=includeMetadata&&item.metadata?`\n业务信息：${JSON.stringify(item.metadata)}`:'';
  return `${index+1}、${score}${item.criterion??''}${rule}${metadata}`;
 }).join('\n\n');
}

/** 补入标答分件时绑定正文与结构，纯文本题沿用原摘要输入。 */
export function doubaoReferenceVersion(draft:Record<string,unknown>):Record<string,unknown> {
  if(draft.reference_files===undefined)return {};
  return JSON.parse(canonicalJson({reference_answer:draft.reference_answer,reference_files:draft.reference_files}));
}

function doubaoAuthoringPlan({base}:{base:Record<string,any>}):AuthoringPlan {
  const schema=structuredClone(base);
  schema.properties.answer_requirements={type:'object',additionalProperties:false,properties:{input_mode:{type:'string',enum:['text']},output_mode:{type:'string',enum:['text','file']},tools:{type:'array',uniqueItems:true,items:{type:'string',minLength:1}}},required:['input_mode','output_mode','tools']};
  schema.properties.reference_files=reviewReferenceFilesSchema;
  if(Array.isArray(schema.required)&&!schema.required.includes('reference_files'))schema.required.push('reference_files');
  const taskInstruction=[
    '题面须站在交办人真实知情边界向作答者交办可实际使用的文件；主备方案抉择、全量业务范围、收件人用途与客观口径由本案决定，不写脱离交办人岗位的系统操作或评测术语。',
    '作者在私有 reference_answer（即“标准答案-文本”）中只写纯正书面法律文书正文与配套表格说明，严禁在文本中排布电子表格、制表符分列表格或竖线表：一切电子表格、多列台账、逐笔流水/查控/计息核销表与矩阵一律单独做成独立的 .xlsx 附件（唯一写入 reference_files.sheets），并在 reference_answer 末尾按本案业务自然拟题（不跨题复用固定标题）单起一节自然书面工作簿使用与交接说明，供接手人交代各表用途、基准日核定数、卷内真实分歧实算、双层守恒核对总数、续录办理规则、保持项与异常处置（专供评审测试公式的人造多步剧本与断言只留存私有核验记录与 rubric，严禁写入标答正文、作答思路或预填工作簿；该尾节严禁选入任何 .docx 的 paragraphs）；各份 .docx 均按真实文种礼仪与分项论述段写足完整可签发正文（法定未决权利按惯例写权利保留，不写反向辩白未主张事项的段落，严禁出现 None、批量占位词、Excel 日期序列裸整数、其余从略或电报缩写）。同步在 reference_files 中声明全部标答附件：DOCX 填 paragraphs 精确段号索引（1 起，含多件/内部意见/末尾工作簿说明节时禁传空数组 []），XLSX 填无样式 sheets（表名、列名、单元格值或 65 函数白名单公式对象 {formula,cached_value}，cached_value 填对应实算数值、文本【留空公式填 ""】或布尔值，展示日期的公式须用 IF 判空配合 TEXT(...,"yyyy-mm-dd") 输出日期字符串防显示序列裸整数，仅无缓存结果时填 null），pdf 标明是否同步导出同版印本；纯文本无附件时填 []，禁填二进制、Base64 或本地路径。',
    '需定位审改意见的内部稿可用 internal_review 引用正文意见段，pdf 为 false。清稿单独选段。批注、修订开关及版本由系统生成。',
    '标答定稿后，在每个 reference_files 分件上填写 properties（title 正式标题、subject 事项、description 用途，均为非空单行）。这些属性随文件公开，只取该件收件人可见的内容。人员署名和操作记录在交付时单独处理。',
    '保存前按指定 Skill 对照已冻结的题面与标答实件只读萃取 rubric 和 answer_requirements，确保零超纲、零核心缺项（卷内已定数与真实分歧实算须在实件落地，动态功能的评审副本验证输入由冻结前核验记录提取，无须在标答文本重复）。文本试算与实际文件核验分别据实记录。',
  ].join('\n');
  return{
    schema,validation_options:{requireHarborMetadata:false},
    omit_answer_capabilities:true,
    delivery_fields:{
      registered_tool_names:[...OPENROUTER_SERVER_TOOLS,...ANSWER_LOCAL_TOOLS],
    },
    scoring_instruction:'',contract_prefix:'',
    runner_instruction:'按业务实际需要填写 answer_requirements。交付文件时声明 output_mode=file，tools 包含 artifact_write 和 artifact_render。registered_tool_names 仅供统一工具名称，未登记的能力按实际需要填写。',
    task_instruction:taskInstruction,prompt_suffix:'',
  };
}

export function registerDoubaoProjections(registries:StepRegistries){
 for(const project of DOUBAO_LEGAL_PROJECT_KEYS){
  // 材料层仍负责划定可见卷宗，作者从卷内事实和明确交办中立意。
  registries.includePreparationAdvice.register(project,()=>false);
  registries.authoringPlan.register(project,doubaoAuthoringPlan);
  registries.authoringVersion.register(project,({draft})=>doubaoReferenceVersion(draft));
  registries.packageProjection.register(project,({draft})=>({
   rubric:formatDoubaoRubric(draft.rubric,true),private_sections:[],reference_answer:draft.reference_answer,
  }));
 }
}
