/**
 * Gemini 项目 ZIP 收件回归。仅在临时目录构造离线题包，覆盖输入绑定、载荷转换、附件及 ZIP 边界。
 * 不依赖账号、现网任务或历史输出，不判断题目质量。
 */
import {afterAll, expect, test} from 'bun:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sha256Hex} from '../../../projects/ALE专家出题/scripts/contracts';
import {readGeminiPackage} from './package';

const work = mkdtempSync(join(tmpdir(), 'gemini-package-'));
afterAll(() => rmSync(work,{recursive:true,force:true}));

const material = {id:'local-id',name:'卷宗.txt',sha256:sha256Hex('input')};
const manifest = [{id:material.id,filename:material.name,sha256:material.sha256}];
const doubao = '豆包高经济价值';
const ale = 'ALE专家出题';
const entry = '04_package_manifest/ale_expert_package.json';

function zip(files:Record<string,string>) {
  const path = join(work,crypto.randomUUID()+'.zip');
  execFileSync('python3',['-I','-X','utf8','-c',`
import json,sys,zipfile
with zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED) as archive:
    for name, data in json.loads(sys.argv[2]).items():
        archive.writestr(name,data)
`,path,JSON.stringify(files)]);
  return path;
}

function aleFixture() {
  const items = Array.from({length:20},(_,i) => ({
    id:'R'+i, score:5, target_and_points:'对象',pass_criteria:'标准',professional_rationale:'依据',
    source_location:'位置',numeric_and_tolerance:'容差',acceptable_alternatives:'替代',failure_candidates:'失败',
  }));
  const pkg = {
    schema_version:'ale_expert_v1',domain_l1:'法律',domain_l2_code:'LEG-03',domain_l2_name:'法律研究与合规',
    task_name:'题名',estimated_duration:'2h',task_overview:'说明',detailed_requirements:'要求',
    software_version:'Office',software_license:'商业软件',os:'Windows',hidden_difficulties:['难点'],
    input_material_manifest:[{...manifest[0],index:1,content_summary:'摘要',business_usage:'用途',source_and_redaction_note:'来源'}],
    reference_files:[{path:'output/附件.txt',sha256:sha256Hex('ref'),content_base64:Buffer.from('ref').toString('base64')}],
    rubric_items:items,
  };
  const draft = {
    task_name:pkg.task_name,task_form:'single_round',header:{},reference_answer:'正文',
    question:{任务说明:'说明',具体要求:'要求',attachment_ids:[material.name]},
    rubric:items.map(item=>({id:item.id,max_score:item.score,criterion:item.pass_criteria})),
    answer_approach:'说明\n<<<ALE_EXPERT_PACKAGE_JSON\n'+JSON.stringify(pkg)+'\nALE_EXPERT_PACKAGE_JSON>>>',
  };
  return {
    [entry]:JSON.stringify(draft),
    '01_public_task/input/卷宗.txt':'input',
    '02_reference_answer/reference_files/附件.txt':'ref',
    '02_reference_answer/reference_answer.md':'正文',
    '03_rubric/rubric_8col.json':JSON.stringify(items),
  };
}

test('ALE 分目录题包按系统题面、任务形式、真实附件 ID 归一化',async()=>{
  const draft = await readGeminiPackage(zip(aleFixture()),ale,[material]);
  expect(draft.question).toBe('任务说明\n说明\n\n具体要求\n要求');
  expect(draft.header.task_form).toBe('single_round');
  expect(draft.attachment_ids).toEqual([material.id]);
  expect(draft).not.toHaveProperty('task_form');
});

test('拒绝 ALE 替换附件、评分表错位、项目串用和多入口',async()=>{
  const original = aleFixture();
  const mismatch = zip({...original,'02_reference_answer/reference_files/附件.txt':'changed'});
  await expect(readGeminiPackage(mismatch,ale,[material])).rejects.toThrow('SHA-256');
  const rubric = zip({...original,'03_rubric/rubric_8col.json':'[]'});
  await expect(readGeminiPackage(rubric,ale,[material])).rejects.toThrow('评分表');
  await expect(readGeminiPackage(mismatch,doubao,[material])).rejects.toThrow('未登记该项目的 Gemini 收件格式');
  await expect(readGeminiPackage(zip({...original,'result.json':'{}'}),ale,[material])).rejects.toThrow('多个题包入口');
});

test('豆包高经济价值已切换回系统 Worker 出题，拒绝 Gemini 原生 ZIP 收件并保留不安全 ZIP 拦截',async()=>{
  const result = {'result.json':JSON.stringify({question:'题面',reference_answer:'标答'})};
  await expect(readGeminiPackage(zip({...result,'input_material_manifest.json':JSON.stringify(manifest)}),doubao,[material])).rejects.toThrow('未登记该项目的 Gemini 收件格式');
  await expect(readGeminiPackage(zip({'../result.json':'{}'}),ale,[material])).rejects.toThrow('unsafe ZIP path');
  await expect(readGeminiPackage(zip({'result.json':'{}','RESULT.json':'{}'}),ale,[material])).rejects.toThrow('duplicate ZIP path');
});
