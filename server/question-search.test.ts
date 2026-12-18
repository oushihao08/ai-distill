/**
 * 职责：验证 `shared/question-search.ts` 与 `server/question-search.ts` 的字段校验与多字段 SQL 谓词生成；不连接真实数据库。
 */
import { describe, expect, test } from 'bun:test';
import { QUESTION_SEARCH_FIELDS, QUESTION_SEARCH_FIELD_OPTIONS, isQuestionSearchField } from '../shared/question-search';
import { buildQuestionSearchSql } from './question-search';

describe('question search sql builder', () => {
  const aliases = {
    param: '$1',
    workflowAlias: 'w',
    authoredAlias: 'authored',
    projectAlias: 'p',
    sourcePackageAlias: 'source_package',
    libraryPackageAlias: 'library_package',
    librarySourceAlias: 'library_source',
  } as const;

  test('field options cover every supported search field', () => {
    expect(QUESTION_SEARCH_FIELD_OPTIONS.map(o => o.value).sort()).toEqual([...QUESTION_SEARCH_FIELDS].sort());
    expect(isQuestionSearchField('task_name')).toBe(true);
    expect(isQuestionSearchField('rubric')).toBe(true);
    expect(isQuestionSearchField('unknown')).toBe(false);
  });

  test('all field covers authored content fields and materials', () => {
    const sql = buildQuestionSearchSql({ ...aliases, field: 'all' });
    for (const needle of [
      "authored.result->>'task_name'",
      "authored.result->>'task_type'",
      "authored.result->>'question'",
      "(authored.result->'rubric')::text",
      "authored.result->>'answer_approach'",
      "authored.result->>'reference_answer'",
      'ai_distill.materials search_material',
      'p.name',
      'w.title',
    ]) {
      expect(sql).toContain(needle);
    }
  });

  test('targeted fields isolate matching columns', () => {
    expect(buildQuestionSearchSql({ ...aliases, field: 'task_name' })).toContain("authored.result->>'task_name'");
    expect(buildQuestionSearchSql({ ...aliases, field: 'task_name' })).not.toContain("authored.result->>'reference_answer'");

    expect(buildQuestionSearchSql({ ...aliases, field: 'task_type' })).toContain("authored.result->>'task_type'");
    expect(buildQuestionSearchSql({ ...aliases, field: 'question' })).toContain("authored.result->>'question'");
    expect(buildQuestionSearchSql({ ...aliases, field: 'rubric' })).toContain("(authored.result->'rubric')::text");
    expect(buildQuestionSearchSql({ ...aliases, field: 'answer_approach' })).toContain("authored.result->>'answer_approach'");
    expect(buildQuestionSearchSql({ ...aliases, field: 'reference_answer' })).toContain("authored.result->>'reference_answer'");

    const attachmentsSql = buildQuestionSearchSql({ ...aliases, field: 'attachments' });
    expect(attachmentsSql).toContain('ai_distill.materials search_material');
    expect(attachmentsSql).toContain("authored.result->'input_files'");
    expect(attachmentsSql).not.toContain("authored.result->>'task_name'");
  });

  test('project-scoped builder omits project alias when not provided', () => {
    const { projectAlias: _, ...projectAliases } = aliases;
    const sql = buildQuestionSearchSql({ ...projectAliases, field: 'title' });
    expect(sql).not.toContain('p.name');
    expect(sql).toContain('w.title');
  });
});
