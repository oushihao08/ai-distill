/** 豆包法律作者契约、私有标答版本与阅读稿考点投影；供步骤策略、修订和飞书导出使用，不生成文件。 */
import {referenceFilesSchema} from '../../../shared/reference-files';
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
  schema.properties.reference_files=referenceFilesSchema;
  if(Array.isArray(schema.required)&&!schema.required.includes('reference_files'))schema.required.push('reference_files');
  const taskInstruction=[
    '题面须向作答者交办可实际使用的文件。文件用途、专业判断和验收条件由本案决定。',
    '作者在私有 reference_answer 中写足文本标答（含必要明细、计算依据、实算结果及续办条件），并同步在 reference_files 中按共享轻量契约声明全部标答附件：DOCX 仅填 paragraphs 段号索引（按空行分节，1 起，制表符列自动成表，无样式），XLSX 仅填无样式 sheets（表名、列名、单元格值或允许白名单内的公式对象 {formula,cached_value}），pdf 标明是否同步导出同版印本；纯文本无附件时填 []，禁填二进制、Base64 或本地路径。',
    '保存前按指定 Skill 对照题面、标答、rubric 和 answer_requirements。文本试算与实际文件核验分别据实记录。',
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
 for(const project of ['豆包高经济价值','豆包高经济价值-返修']){
  // 材料层仍负责划定可见卷宗，作者从卷内事实和明确交办中立意。
  registries.includePreparationAdvice.register(project,()=>false);
  registries.authoringPlan.register(project,doubaoAuthoringPlan);
  registries.authoringVersion.register(project,({draft})=>doubaoReferenceVersion(draft));
  registries.packageProjection.register(project,({draft})=>({
   rubric:formatDoubaoRubric(draft.rubric,true),private_sections:[],reference_answer:draft.reference_answer,
  }));
 }
}
