/**
 * 职责：构造题目与成果列表的多字段 SQL 搜索条件，覆盖基础标题、材料包、输入附件及步骤 4 出题结果字段。
 * 入口：buildQuestionSearchSql() 根据已校验的 QuestionSearchField 枚举返回静态参数化 SQL 布尔表达式。
 * 调用方：server/app.ts 的 `/api/results` 与 `/api/projects/:id/questions`；不拼接用户输入。
 */
import type { QuestionSearchField } from '../shared/question-search';

export interface QuestionSearchSqlAliases {
  field: QuestionSearchField;
  param: string;
  workflowAlias: string;
  authoredAlias: string;
  projectAlias?: string;
  sourcePackageAlias: string;
  libraryPackageAlias: string;
  librarySourceAlias: string;
}

function ilikeAny(parts: string[], param: string): string {
  return `concat_ws(' ',${parts.join(',')}) ILIKE '%'||${param}||'%'`;
}

export function buildQuestionSearchSql(options: QuestionSearchSqlAliases): string {
  const {
    field,
    param,
    workflowAlias: w,
    authoredAlias: a,
    projectAlias: p,
    sourcePackageAlias: sp,
    libraryPackageAlias: lp,
    librarySourceAlias: ls,
  } = options;

  const titleParts = [
    `${w}.id::text`,
    ...(p ? [`${p}.name`] : []),
    `${w}.title`,
    `${w}.source_key`,
    `${sp}.title`,
    `${lp}.name`,
    `${ls}.snapshot_manifest#>>'{bundle,name}'`,
    `${w}.scenario`,
    `${w}.role_perspective`,
    `${w}.authoring_direction`,
    `${w}.target_level`,
    `array_to_string(${w}.question_tags,' ')`,
  ];
  const taskNameParts = [`${a}.result->>'task_name'`, `${a}.result#>>'{task_metadata,task_name}'`];
  const taskTypeParts = [`${a}.result->>'task_type'`, `${a}.result#>>'{task_metadata,task_type}'`];
  const questionParts = [
    `${a}.result->>'question'`,
    `${a}.result->>'question_id'`,
    `(${a}.result->'header')::text`,
    `(${a}.result->'task_metadata')::text`,
    `(${a}.result->'task_requirements')::text`,
  ];
  const attachmentTextParts = [
    `${sp}.title`,
    `${lp}.name`,
    `${ls}.snapshot_manifest#>>'{bundle,name}'`,
    `(${ls}.snapshot_manifest->'files')::text`,
    `(${a}.result->'input_files')::text`,
  ];
  const attachmentExistsSql = `EXISTS (SELECT 1 FROM ai_distill.materials search_material WHERE search_material.workflow_id=${w}.id AND search_material.deleted_at IS NULL AND search_material.original_name ILIKE '%'||${param}||'%')`;
  const rubricParts = [`(${a}.result->'rubric')::text`];
  const approachParts = [`${a}.result->>'answer_approach'`];
  const referenceParts = [
    `${a}.result->>'reference_answer'`,
    `(${a}.result->'reference_outputs')::text`,
    `(${a}.result->'deliverables')::text`,
    `(${a}.result->'research_records')::text`,
  ];

  switch (field) {
    case 'title':
      return ilikeAny(titleParts, param);
    case 'task_name':
      return ilikeAny(taskNameParts, param);
    case 'task_type':
      return ilikeAny(taskTypeParts, param);
    case 'question':
      return ilikeAny(questionParts, param);
    case 'attachments':
      return `(${ilikeAny(attachmentTextParts, param)} OR ${attachmentExistsSql})`;
    case 'rubric':
      return ilikeAny(rubricParts, param);
    case 'answer_approach':
      return ilikeAny(approachParts, param);
    case 'reference_answer':
      return ilikeAny(referenceParts, param);
    case 'all':
      return `(${ilikeAny([
        ...titleParts,
        ...taskNameParts,
        ...taskTypeParts,
        ...questionParts,
        `(${ls}.snapshot_manifest->'files')::text`,
        `(${a}.result->'input_files')::text`,
        ...rubricParts,
        ...approachParts,
        ...referenceParts,
      ], param)} OR ${attachmentExistsSql})`;
  }
}
