/**
 * 送测导出。复用正式交付的合册、文件名和 PDF 缓存，只输出题面与公开卷。
 * 会按正常材料导出路径生成或复用输入件，不启动模型、不归档、不上传。
 */
import type {Pool} from 'pg';
import {HTTPException} from 'hono/http-exception';
import {readCurrentAuthoringResult} from '../authoring/current-result';
import {buildZip} from '../document-generation/xlsx';
import {exportCurrentMaterialDocx} from '../materials/redacted-docx-export';
import {readFeishuDeliveryConfig} from './feishu-targets';
import {COMBINED_MATERIAL_PDF_STEM,materialPdfAttachments} from './material-pdf';

export function combinedPdfSource(files:Array<{bytes:Uint8Array}>){
  if(files.length!==1)throw new HTTPException(409,{message:'合册输入与交付要求不一致'});
  return [{filename:COMBINED_MATERIAL_PDF_STEM+'.docx',bytes:files[0]!.bytes}];
}

export function publicInputZip(prompt:string,files:Array<{name:string;bytes:Uint8Array}>){
  if(!prompt.trim()||!files.length)throw new HTTPException(409,{message:'公开输入缺少题面或案卷'});
  return buildZip([
    {name:'题面.txt',data:prompt},
    ...files.map(file=>({name:'案卷/'+file.name,data:file.bytes})),
  ]);
}

export async function exportPublicInput(pool:Pool,workflowId:string,storageRoot:string,assetRoot:string){
  const [author,project]=await Promise.all([
    readCurrentAuthoringResult(pool,workflowId),
    pool.query("SELECT project_id FROM ai_distill.workflows WHERE id=$1 AND workflow_kind='question' AND deleted_at IS NULL",[workflowId]),
  ]);
  if(!author?.input||!project.rows[0]||typeof author.result?.question!=='string'){
    throw new HTTPException(409,{message:'当前题目没有有效出题结果'});
  }
  const settings=await readFeishuDeliveryConfig(pool,project.rows[0].project_id);
  if(!settings)throw new HTTPException(409,{message:'未找到交付配置'});
  const exported=await exportCurrentMaterialDocx(pool,workflowId,storageRoot,assetRoot,undefined,{
    expectedAuthoringInput:author.input,deliveryLayout:'combined',
  });
  const sources=combinedPdfSource(exported.files);
  const files=settings.attachment_format==='pdf'
    ?await materialPdfAttachments(sources,workflowId,storageRoot)
    :[{name:'材料.docx',bytes:sources[0]!.bytes}];
  const current=await readCurrentAuthoringResult(pool,workflowId);
  if(current?.id!==author.id||current.result.question_version!==author.result.question_version){
    throw new HTTPException(409,{message:'出题版本已变化，请按当前版本重新导出'});
  }
  return publicInputZip(author.result.question,files);
}
