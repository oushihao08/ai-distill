/** 职责：限时生成整包ID/文本脱敏结果，按冻结字段映射回填原结构；由材料库runner调用，不自行入队或写库。 */
import {join} from 'node:path';
import {runAgent,type AgentTask,type AgentResult} from '../agent';
import {AGENT_TEXT_REDACTION_PROTOCOL,compileAgentTextMaterialPlan,type AgentRedactionPlan,type PreparationFile} from '../../shared/agent-material-plan';
import {prepareAgentRedactionArtifacts,readAgentRedactionPlan,writePrivateJson} from './agent-redaction-artifacts';
import {apiMaterialExecutor} from './api-redaction';
import type {ModelApiConfig} from '../llm-api';

type Options={directory:string;bundlePositions?:number[];files:PreparationFile[];revision_id:string;extraction_job_id:string;template:{id:string;digest:string;redaction:{prompt:string}};model:string;reasoning_effort:string;api?:ModelApiConfig;signal?:AbortSignal;timeout_ms?:number|null;previous_directory?:string;execute?:<T>(task:AgentTask<T>)=>Promise<AgentResult<T>>};
const completionSchema={type:'object',additionalProperties:false,properties:{plan_file:{type:'string',enum:['output/material-plan.json']}},required:['plan_file']};
function timeoutError(){return Object.assign(new Error('Agent脱敏达到执行预算，已停止并保留私有进度'),{reason_code:'agent_redaction_timeout'});}
export function validateAgentPlanFileDeclaration(value:unknown):{plan_file:string;parsed_plan?:AgentRedactionPlan}{
 if(!value||typeof value!=='object'||(value as any).plan_file!=='output/material-plan.json')throw Object.assign(new Error('Agent材料计划文件声明无效'),{reason_code:'agent_plan_file_declaration_invalid'});
 return value as {plan_file:string;parsed_plan?:AgentRedactionPlan};
}

export async function prepareAgentLibraryMaterials(options:Options){
 const validatorCommand=process.platform==='win32'?'node --preserve-symlinks-main --preserve-symlinks validate-plan.mjs':'bun validate-plan.mjs';
 const noTimeout=options.timeout_ms===0||options.timeout_ms===null;
 const started=performance.now(),budget=noTimeout?0:(options.timeout_ms??1200000);
 if(!noTimeout&&(!Number.isFinite(budget)||budget<=0))throw timeoutError();
 const controller=new AbortController(),timer=noTimeout?undefined:setTimeout(()=>controller.abort(timeoutError()),Math.min(2147483647,budget));
 const signal=options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal;
 const identity={revision_id:options.revision_id,extraction_job_id:options.extraction_job_id,template_id:options.template.id,template_digest:options.template.digest};
 try{
  await prepareAgentRedactionArtifacts({...options,identity});
  if(signal.aborted)throw signal.reason;
  const callTimeoutMs=noTimeout?(options.api?2147483647:0):Math.max(1,budget-(performance.now()-started));
  const output=await (options.execute??(options.api?apiMaterialExecutor(options.api):runAgent))<{plan_file:string;parsed_plan?:AgentRedactionPlan}>({task_type:'material_preparation',directory:options.directory,model:options.model,reasoning_effort:options.reasoning_effort,schema:completionSchema,
   timeout_ms:callTimeoutMs,signal,
   prompt:options.template.redaction.prompt+`

【本次执行接口：${AGENT_TEXT_REDACTION_PROTOCOL}，交付格式以本节及plan-schema.json为准】
- source.json仅包含texts，每项只有唯一id和原文text；按原顺序阅读全包，跨字段保持主体化名一致。
- 将完整结果保存为output/material-plan.json（API直接返回完整JSON）。
- 输出texts完整列表：每个输入id恰好返回一次，text为完成化名、号码遮盖及确定扫描垃圾清理后的全文；未改文本原样返回，明确删除返回空字符串。禁止改写其他业务内容。不要返回entities或edits。
- 原页、标题层级、表格行列及合并关系由宿主持有并按id回填。保持输入阅读顺序；同文不同id是不同位置，不能合并或遗漏；原空字段保持空字符串。
- 文本id为“块ID#字段路径”，#前是分册所用block_id。块ID带文件/页作用域并沿用原块标识；缺失或重复标识时由宿主补位置，不自行改ID。documents.ranges以first_block_id和last_block_id指定完整文书范围，全部块恰好归属一次；unresolved按具体字段id记录疑点。
${options.bundlePositions ? '本次整包化名，文件所在独立卷如下：'+options.bundlePositions.map((position,i)=>'f'+(i+1)+' 属卷'+position).join('，')+'。全包统一化名。同名主体须核对原文，独立卷之间不得虚构关联。每份文书的全部 ranges 必须位于同一卷，卷与卷不能合册。' : ''}
- 若有resume，先读取已有计划，沿用已确认化名并核对全包；可按需保存进度，不要求另写分项文件。
${options.api?'- API执行接口：上述文件由宿主以内联JSON完整提供，不访问本地路径、不调用shell。直接返回符合plan_schema的完整JSON计划，不返回plan_file。宿主运行同一校验器，valid:false时修正实际条目后返回完整计划，valid:true时由宿主保存文件并结束。':`- 防断流与免转义落盘：严禁在单次工具调用中手写内联整包 texts 大 JSON。完整阅读全部 source.json 条目后，可将需要化名、号码遮盖或扫描垃圾清理的条目变更及分册信息分批写入本地辅助文件（如 output/progress.json 或纯文本分片），通过简短本地脚本读取 source.json 原顺序列表无损生成完整 output/material-plan.json（未变更 id 直接沿用 source.json 原文，切勿遗漏任何输入 id）。\n- 在本次执行预算内运行${validatorCommand}。它直接接受上述计划，内部坐标转换无需你处理。返回valid:false就修正实际条目后再校验；valid:true后最终只返回{"plan_file":"output/material-plan.json"}。超时保留计划，不自行重试。`}`,
   validate:validateAgentPlanFileDeclaration,
  });
  const plan=output.result?.parsed_plan??await readAgentRedactionPlan(options.directory);
  await writePrivateJson(join(options.directory,'semantic-plan.private.json'),plan);
  if(signal.aborted)throw signal.reason;
  const compiled=compileAgentTextMaterialPlan(plan,options.files,identity);
  if(signal.aborted||(!noTimeout&&performance.now()-started>=budget))throw timeoutError();
  await writePrivateJson(join(options.directory,'exact-plan.private.json'),compiled.plan);
  return {...compiled,text_protocol:AGENT_TEXT_REDACTION_PROTOCOL,provider:output.provider,session_id:output.session_id,usage:output.usage,duration_ms:Math.round(performance.now()-started),model:output.model,requested_model:output.requested_model??options.model,returned_model:output.returned_model??null,entity_count:null,unresolved_count:plan.unresolved.length};
 }catch(error){if(controller.signal.aborted)throw timeoutError();throw error;}finally{if(timer)clearTimeout(timer);}
}
