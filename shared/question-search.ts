/**
 * 职责：定义前后端与 CLI 共用的题目搜索字段枚举、选项标签及校验工具。
 * 入口：QUESTION_SEARCH_FIELDS、QUESTION_SEARCH_FIELD_OPTIONS、QUESTION_SEARCH_MAX_LENGTH、isQuestionSearchField()。
 * 调用方：server/question-search.ts、server/app.ts、cli/commands.ts 与工作台搜索组件。
 */
export const QUESTION_SEARCH_FIELDS = [
  'all',
  'title',
  'task_name',
  'task_type',
  'question',
  'attachments',
  'rubric',
  'answer_approach',
  'reference_answer',
] as const;

export type QuestionSearchField = (typeof QUESTION_SEARCH_FIELDS)[number];

export const QUESTION_SEARCH_FIELD_OPTIONS: ReadonlyArray<{ value: QuestionSearchField; label: string }> = [
  { value: 'all', label: '全部字段' },
  { value: 'task_name', label: '任务名称' },
  { value: 'task_type', label: '任务类型' },
  { value: 'question', label: 'prompt / 题面' },
  { value: 'attachments', label: '输入附件' },
  { value: 'rubric', label: '考点 rubric' },
  { value: 'answer_approach', label: '作答思路' },
  { value: 'reference_answer', label: '标准答案-文本' },
  { value: 'title', label: '题目 / 材料包' },
];

export const QUESTION_SEARCH_MAX_LENGTH = 500;

export function isQuestionSearchField(value: string): value is QuestionSearchField {
  return (QUESTION_SEARCH_FIELDS as readonly string[]).includes(value);
}
