/** 离线验证 ALE 原生 Skill 的版本登记、派发隔离、原包恢复及重复发送保护。使用真实项目目录，临时根与模拟浏览器。 */
import {test,expect} from 'bun:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {createHash} from 'node:crypto';
import {runAuthoring} from '../../authoring/executor';
import {scanProjectPrompt,readProjectPrompt} from '../../rule-files';
import {resolveRepositoryPath} from '../../paths';
import {buildZip} from '../../document-generation/xlsx';
import {profiles,syncSkill,boundProject} from './skills';
import {geminiAuthoringExecutor,inspectTask} from './bridge';

test('按版本登记、从独立会话取回原包，恢复只用相同冻结输入，豆包项目拒绝原生网页出题',async()=>{
  const root=await mkdtemp(join(tmpdir(),'native-author-'));
  try{
    await expect(syncSkill('豆包高经济价值',undefined,false,root)).rejects.toThrow('尚未接入');
    const snapshots=await Promise.all(profiles.map(async profile=>{
      const base=resolveRepositoryPath('projects/'+profile.project);
      const snapshot=await scanProjectPrompt(base,join(base,profile.path));
      await syncSkill(profile.project,profile.skill,false,root,async(name,path)=>{
        expect((await Bun.file(path).slice(0,2).text())).toBe('PK');
        return {name,account:'jac',installed:true};
      });
      expect(await boundProject(snapshot.files,root)).toBe(profile.project);
      return snapshot;
    }));
    await expect(boundProject(snapshots[0]!.files.slice(1),root)).rejects.toThrow('未登记');
    const binding={workflow:'wf',attempt:'att',digest:'original'};
    const sha256=createHash('sha256').update('abc').digest('hex');
    const snapshot=snapshots[0]!;
    const refSha=createHash('sha256').update('ref').digest('hex');
    const items=Array.from({length:20},(_,i)=>({
      id:'R'+i,score:5,target_and_points:'对象',pass_criteria:'标准',professional_rationale:'依据',
      source_location:'位置',numeric_and_tolerance:'容差',acceptable_alternatives:'替代',failure_candidates:'失败',
    }));
    const pkg={
      schema_version:'ale_expert_v1',domain_l1:'法律',domain_l2_code:'LEG-03',domain_l2_name:'法律研究与合规',
      task_name:'测试',estimated_duration:'2h',task_overview:'说明',detailed_requirements:'要求',
      software_version:'Office',software_license:'商业软件',os:'Windows',hidden_difficulties:['难点'],
      input_material_manifest:[{id:'material',filename:'卷.txt',sha256,index:1,content_summary:'摘要',business_usage:'用途',source_and_redaction_note:'来源'}],
      reference_files:[{path:'output/附件.txt',sha256:refSha,content_base64:Buffer.from('ref').toString('base64')}],
      rubric_items:items,
    };
    const aleDraft={
      task_name:pkg.task_name,task_type:'法律',
      header:{task_form:'single_round',industry_l1:'a',industry_l2:'b',occupation_l1:'c',occupation_l2:'d'},
      question:{任务说明:'说明',具体要求:'要求',attachment_ids:['卷.txt']},
      rubric:items.map(item=>({id:item.id,criterion:item.pass_criteria,max_score:item.score})),
      answer_approach:'说明\n<<<ALE_EXPERT_PACKAGE_JSON\n'+JSON.stringify(pkg)+'\nALE_EXPERT_PACKAGE_JSON>>>',
      reference_answer:'正文',
      answer_requirements:{input_mode:'text',output_mode:'text',tools:[]},
    };
    let sent=0;
    const run=geminiAuthoringExecutor(binding,root,{
      async egoSend({files,skill}){
        sent++;
        expect(files.map(f=>basename(f))).toEqual(['case.zip']);
        expect(skill).toBe('da-ale-expert-legal-authoring');
        return {url:'https://gemini.google.com/app/example',space:1,page:'p1'};
      },
      async egoPoll(_,path){
        await writeFile(path,buildZip([
          {name:'04_package_manifest/ale_expert_package.json',data:JSON.stringify(aleDraft)},
          {name:'01_public_task/input/卷.txt',data:'abc'},
          {name:'02_reference_answer/reference_files/附件.txt',data:'ref'},
          {name:'02_reference_answer/reference_answer.md',data:'正文'},
          {name:'03_rubric/rubric_8col.json',data:JSON.stringify(items)},
        ]));
        return 'complete';
      }
    });
    const task={root,workspace_path:root,question:'x',provider:'web',native_web_author:true,project_name:'ALE专家出题',
      project_context:{source_digest:snapshot.source_digest,files:await readProjectPrompt(snapshot)},
      materials:[{id:'material',text:'abc',sha256}],raw_files:[{name:'卷.txt',sha256,bytes:Buffer.from('abc')}],
      model:'web:gemini',reasoning_effort:'none',execute:run};
    const response=await runAuthoring(task);
    expect(response.draft.task_name).toBe('测试');
    expect(response.question_version).toHaveLength(64);
    expect(response.rubric_version).toHaveLength(64);
    expect((await inspectTask(binding,false,undefined,root)).status.phase).toBe('received');
    await expect(inspectTask({...binding,digest:'changed'},true,undefined,root)).rejects.toThrow('不匹配');
    expect((await inspectTask(binding,true,undefined,root)).draft?.task_name).toBe('测试');
    await expect(runAuthoring(task)).rejects.toThrow('EEXIST');
    expect(sent).toBe(1);
  }finally{await rm(root,{recursive:true,force:true});}
});
