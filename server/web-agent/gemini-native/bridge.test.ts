/** 离线验证两种 Skill 的版本登记、派发隔离、原包恢复及重复发送保护。使用真实项目目录，临时根与模拟浏览器。 */
import {test,expect} from 'bun:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {createHash} from 'node:crypto';
import type {Draft} from '../../authoring/receive';
import {runAuthoring} from '../../authoring/executor';
import {scanProjectPrompt,readProjectPrompt} from '../../rule-files';
import {resolveRepositoryPath} from '../../paths';
import {buildZip} from '../../document-generation/xlsx';
import {profiles,syncSkill,boundProject} from './skills';
import {geminiAuthoringExecutor,inspectTask} from './bridge';

test('按版本登记、从独立会话取回原包，恢复只用相同冻结输入',async()=>{
  const root=await mkdtemp(join(tmpdir(),'native-author-'));
  try{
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
    const snapshot=snapshots[1]!;
    const draft:Draft={question:'x',attachment_ids:['material'],task_name:'测试',task_type:'法律',
      header:{task_form:'single_round',industry_l1:'a',industry_l2:'b',occupation_l1:'c',occupation_l2:'d'},
      answer_approach:'a',reference_answer:'b',answer_requirements:{input_mode:'text',output_mode:'text',tools:[]},
      rubric:[{id:'R1',criterion:'c',max_score:1}]};
    let sent=0;
    const run=geminiAuthoringExecutor(binding,root,{
      async egoSend({files,skill}){
        sent++;
        expect(files.map(f=>basename(f))).toEqual(['卷.txt','authoring-contract.txt']);
        expect(skill).toBe('da-company-legal-task');
        const contract=await Bun.file(files[1]!).json();
        expect(contract.project_rules.registered_tool_names).toBeArray();
        expect(contract.materials).toEqual([{id:'material',filename:'卷.txt',sha256}]);
        return {url:'https://gemini.google.com/app/example',space:1,page:'p1'};
      },
      async egoPoll(_,path){
        await writeFile(path,buildZip([{name:'result.json',data:JSON.stringify(draft)},
          {name:'input_material_manifest.json',data:JSON.stringify([{filename:'卷.txt',sha256}])}]));
        return 'complete';
      }
    });
    const task={root,workspace_path:root,question:'x',provider:'web',native_web_author:true,project_name:'豆包高经济价值',
      project_context:{source_digest:snapshot.source_digest,files:await readProjectPrompt(snapshot)},
      materials:[{id:'material',text:'abc',sha256}],raw_files:[{name:'卷.txt',sha256,bytes:Buffer.from('abc')}],
      model:'web:gemini',reasoning_effort:'none',execute:run};
    const response=await runAuthoring(task);
    expect(response.draft).toEqual(draft);
    expect(response.question_version).toHaveLength(64);
    expect(response.rubric_version).toHaveLength(64);
    expect((await inspectTask(binding,false,undefined,root)).status.phase).toBe('received');
    await expect(inspectTask({...binding,digest:'changed'},true,undefined,root)).rejects.toThrow('不匹配');
    expect((await inspectTask(binding,true,undefined,root)).draft).toEqual(draft);
    await expect(runAuthoring(task)).rejects.toThrow('EEXIST');
    expect(sent).toBe(1);
  }finally{await rm(root,{recursive:true,force:true});}
});
