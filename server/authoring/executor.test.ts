/** 验证出题分文件输入、目标与手册分离、指令顺序、标答保密及返修边界；使用注入执行器，不调用真实模型。 */
import {test,expect} from 'bun:test';
import {mkdtemp,rm,mkdir,writeFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runAuthoring,renderPrivateQuestionPackage} from './executor';

const draft={task_name:'合同金额核算',task_type:'金额计算',header:{industry_l1:'待确认',industry_l2:'待确认',task_form:'single_round' as const,occupation_l1:'待确认',occupation_l2:'待确认'},question:'合同金额是多少？',attachment_ids:['artifact-1'],rubric:[{id:'amount',criterion:'准确写明100元；错误得零分',max_score:1}],answer_approach:'核对合同金额条款',reference_answer:'内部标答：合同金额100元',answer_requirements:{input_mode:'text' as const,output_mode:'text' as const,tools:[]}};

test('本地作者实跑批读和跨进程底稿，失败项保留且同名写入不覆盖', async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-work-'));
 try{
  const task=options(root,async call=>{
   const input=join(call.directory,'input');
   const run=(...args:string[])=>Bun.spawnSync(['python3','-B',...args],{cwd:input,stdout:'pipe',stderr:'pipe'});
   const read=run('author_work.py','2:2-','3','1','2:1');
   expect(read.exitCode).toBe(1);
   expect(read.stdout.toString()).toBe('[附件2 2-3/3]\n乙\n丙\n[附件1 1-1/1]\n合同金额100元\n[附件2 1-1/3]\n甲\n');
   expect(read.stderr.toString()).toContain('附件序号越界');
   const save=run('-c',`import author_work as w
parts = w.batch(first=lambda: 9 * 3, second=lambda: 1 / 0)
assert parts["first"]["value"] == 27 and not parts["second"]["ok"]
w.save("v1", {"amount": parts["first"]["value"], "source": "2:2"})`);
   expect(save.stderr.toString()).toBe('');
   expect(save.exitCode).toBe(0);
   expect(run('-c','import author_work as w; w.save("v1", 0)').exitCode).not.toBe(0);
   expect(run('-c','import author_work as w; w.save("../x", 0)').exitCode).not.toBe(0);
   expect(run('-c','import author_work as w; w.save("other", {1: 5, "1": 4})').exitCode).not.toBe(0);
   const load=run('-c','import author_work as w; assert w.load("v1") == {"amount":27,"source":"2:2"}');
   expect(load.exitCode).toBe(0);
   return {result:draft,session_id:'fixture',usage:null,duration_ms:1};
  });
  task.materials.push({id:'artifact-2',sha256:'c'.repeat(64),text:'甲\n乙\n丙'});
  const result=await runAuthoring(task);
  expect(result.draft).toEqual(draft);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('网页作者不接收本地工具或调用提示', async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-web-local-'));
 try{
  const task=options(root,async call=>{
   expect(await Bun.file(join(call.directory,'input','author_work.py')).exists()).toBe(false);
   expect(call.prompt).not.toContain('author_work.py');
   return {result:draft,session_id:'fixture',usage:null,duration_ms:1};
  });
  await runAuthoring({...task,provider:'web'});
 }finally{await rm(root,{recursive:true,force:true});}
});
async function finish(call:any,result:any){
 if(call.execution_profile==='fresh_authoring'&&result?.result){
  const input=await Bun.file(join(call.directory,'input/input.json')).json();
  await mkdir(join(call.directory,'output'),{recursive:true});
  await writeFile(join(call.directory,'output/result.json'),JSON.stringify(result.result));
  await writeFile(join(call.directory,'output/题目.md'),renderPrivateQuestionPackage({question:input.task,question_id:input.question_id,source_files:input.source_files},result.result));
 }
 return result;
}
const options=(root:string,execute:(options:any)=>Promise<any>)=>({root,workspace_path:root,question:'合同金额是多少？',materials:[{id:'artifact-1',sha256:'a'.repeat(64),text:'合同金额100元'}],rules:{version_id:'rules-1',source_digest:'b'.repeat(64),files:[{path:'skill/SKILL.md',text:'根据材料和本期规则出题，不得编造规则。'}, {path:'skill/assets/template.docx',bytes:new Uint8Array([80,75,3,4])}]},model:'fixture-model',reasoning_effort:'medium',execute:async(call:any)=>finish(call,await execute(call))});
test('本地出题把冻结入口原文作为独立目标，Codex 超限在调用前拒绝',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-native-'));
 try{
  const objective='# 目标\n\n使用给定材料。\n';
  const task=options(root,async call=>{
   expect(call.authoring_session).toEqual({mode:'goal',objective});
   expect(await Bun.file(join(call.directory,'input','author_work.py')).exists()).toBe(true);
   expect(await Bun.file(join(call.directory,'input','_ooxml_verifier_core.py')).exists()).toBe(true);
   expect(call.prompt).toContain('author_work.py');
   // 静态工具说明必须在每题专属路径之前，保证跨题前缀缓存对齐
   expect(call.prompt.indexOf('author_work.py')).toBeLessThan(call.prompt.indexOf('输入清单：'));
   const delivery=await Bun.file(join(call.directory,'input/delivery.json')).json();
   expect(delivery.schema).toBeDefined();
   return {result:draft,session_id:'fixture',usage:null,duration_ms:1,diagnostic_path:'private',provider:'codex',model:'gpt-6.3-astra'};
  });
  const input={...task,provider:'codex',model:'gpt-6.3-astra',authoring_mode:'goal' as const};
  const entry=task.rules.files[0]!;
  entry.text=objective;
  await runAuthoring(input);
  entry.text='字'.repeat(4001);
  await expect(runAuthoring(input)).rejects.toThrow('4000');
  await runAuthoring({...input,root:join(root,'separate-goal'),goal_text:objective});
  await expect(runAuthoring({...input,goal_text:' '})).rejects.toThrow('GOAL.md');
  await expect(runAuthoring({...input,goal_text:'字'.repeat(4001)})).rejects.toThrow('4000');
 }finally{await rm(root,{recursive:true,force:true});}
});
test('上传附件没有目录清单时，索引和真实渲染器使用附件原文件名',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-upload-name-'));
 try{
  const task=options(root,async()=>{throw new Error('unexpected');});
  const result=await runAuthoring({...task,materials:[{...task.materials[0]!,source_names:['上传判决.docx']}],execute:async call=>{
   const input=await Bun.file(join(call.directory,'input/input.json')).json();
   expect(input.source_files).toEqual([{name:'上传判决.docx'}]);
   const contract=await Bun.file(join(call.directory,'input/delivery.json')).json();
   expect(contract.input_files).toBeUndefined();
   await Bun.write(contract.result_path,JSON.stringify(draft));
   expect(await Bun.spawn(contract.render_command,{stdout:'pipe',stderr:'pipe'}).exited).toBe(0);
   return {result:call.validate(draft),session_id:'fixture',usage:null,duration_ms:1,diagnostic_path:'private',provider:'fixture',model:'fixture'};
  }});
  expect(result.package_text).toContain('输入附件：\n上传判决.docx');
  expect(result.package_text).not.toContain('项目目录未登记');
 }finally{await rm(root,{recursive:true,force:true});}
});
test('新契约出题执行、实际渲染脚本与返回题包保留扣分规则',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-model-report-'));
 try{
  const value={...draft,rubric:[{id:'deduct',criterion:'金额错误',rule:'金额错误扣7分；否决独立判断',metadata:{score:-7}}]};
  const task=options(root,async()=>{throw new Error('unexpected');});
  const result=await runAuthoring({...task,scoring_policy:{contract:'model_report_v1',rules_text:'按项目规则判断加扣分，否决独立记录',reference_answer:'calibration'},execute:async(call:any)=>{
   expect(call.schema.properties.rubric.items.properties).toHaveProperty('rule');
   expect(call.schema.properties.rubric.items.properties).not.toHaveProperty('max_score');
   expect(call.prompt).toContain('按项目规则判断加扣分，否决独立记录');
   const contract=await Bun.file(join(call.directory,'input/delivery.json')).json();
   await writeFile(contract.result_path,JSON.stringify(value));
   const child=Bun.spawn(contract.render_command,{stdout:'pipe',stderr:'pipe'});
   expect(await child.exited).toBe(0);
   return {result:call.validate(value),session_id:'fixture',usage:null,duration_ms:1,diagnostic_path:'private',provider:'fixture',model:'fixture'};
  }});
  expect(result.draft.rubric).toEqual(value.rubric);
  expect(result.package_text).toContain(value.rubric[0].rule);
  expect(result.package_text).not.toContain('undefined分');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('ordinary authoring cannot silently accept a historical feedback package',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-feedback-'));let called=false;
 try{await expect(runAuthoring({...options(root,async()=>{called=true;return{result:draft};}),evaluation_feedback:{previous_question:{question:'旧题'}}} as any)).rejects.toThrow('历史反馈');expect(called).toBe(false);}
 finally{await rm(root,{recursive:true,force:true});}
});
test('Work 法律全场景缺少 model_report_v1 时不启动出题模型',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-work-contract-'));let called=false;
 try{
  const task=options(root,async()=>{called=true;return{result:draft};});
  await expect(runAuthoring({...task,project_name:'Work法律全场景 - 首批筹备'})).rejects.toThrow('必须配置 model_report_v1');
  expect(called).toBe(false);
 }finally{await rm(root,{recursive:true,force:true});}
});
test('Work 出题保留提示说明但不因缺少Harbor映射拒收',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-work-harbor-'));let prompt='';
 const value={...draft,rubric:[{id:'amount',criterion:'准确核算',rule:'按材料核算',metadata:{score:3}}]};
 try{
  const task=options(root,async()=>{throw new Error('unexpected');});
  await expect(runAuthoring({...task,project_name:'Work法律全场景 - 首批筹备',scoring_policy:{contract:'model_report_v1',rules_text:'保留正负分规则',reference_answer:'calibration'},execute:(async(call:any)=>{prompt=call.prompt;return{result:value,session_id:'fixture',usage:null,duration_ms:1,diagnostic_path:'private',provider:'fixture',model:'fixture'};}) as any})).resolves.toMatchObject({draft:value});
  expect(prompt).toContain('未提供可省略或为 null');
 }finally{await rm(root,{recursive:true,force:true});}
});
test.each(['missing','mismatch','symlink'])('ordinary authoring accepts %s Markdown without reading it',async(mode)=>{
 const root=await mkdtemp(join(tmpdir(),'author-document-'));
 try{
  const task=options(root,async()=>{throw new Error('unexpected');});
  // Bypass the successful fixture's file writer to exercise missing and invalid artifacts.
  await expect(runAuthoring({...task,execute:async(call:any)=>{
   await mkdir(join(call.directory,'output'),{recursive:true});
   if(mode==='mismatch')await writeFile(join(call.directory,'output/题目.md'),'另一道题');
   if(mode==='symlink'){const fs=await import('node:fs/promises');await writeFile(join(root,'foreign.md'),'外部文件');await fs.symlink(join(root,'foreign.md'),join(call.directory,'output/题目.md'));}
   return{result:call.validate(draft),session_id:'fixture',usage:null,duration_ms:1,diagnostic_path:'private',provider:'fixture',model:'fixture'};
  }})).resolves.toMatchObject({draft});
  expect(await Bun.file(join(root,'draft.json')).json()).toEqual(draft);
 }finally{await rm(root,{recursive:true,force:true});}
});
test('ordinary authoring delivery renderer works in an actual local process',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-renderer-'));
 try{
  const task=options(root,async()=>{throw new Error('unexpected');});
  const result=await runAuthoring({...task,execute:async(call:any)=>{
   const contract=await Bun.file(join(call.directory,'input/delivery.json')).json();
   expect(contract.note).toContain('可选阅读稿');expect(contract.note).toContain('不阻止保存');
   expect(call.prompt).toContain('result.json');expect(contract.result_path).toBe(join(call.directory,'output/result.json'));
   await writeFile(contract.result_path,JSON.stringify(draft));
   const child=Bun.spawn(contract.render_command,{stdout:'pipe',stderr:'pipe'});
   expect(await child.exited).toBe(0);expect(await new Response(child.stderr).text()).toBe('');
   return{result:call.validate(draft),session_id:'renderer',usage:null,duration_ms:1,diagnostic_path:'private',provider:'fixture',model:'fixture'};
  }});
  expect(result.draft).toEqual(draft);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('authoring writes a private complete draft and public package omits private answers',async()=>{
 const root=await mkdtemp(join(tmpdir(),'authoring-executor-'));let authorDirectory='';
 try{
  const author=await runAuthoring(options(join(root,'author'),async(call:any)=>{
   authorDirectory=call.directory;
   const input=await Bun.file(join(call.directory,'input','input.json')).text();
   expect(new Uint8Array(await Bun.file(join(call.directory,'input','rules','skill','assets','template.docx')).arrayBuffer())).toEqual(new Uint8Array([80,75,3,4]));
   expect(input).not.toContain('合同金额100元');
   expect(await Bun.file(join(call.directory,'input/attachments/附件1.txt')).text()).toBe('合同金额100元');
   return {result:call.validate(draft),session_id:'author-session',usage:{input_tokens:10},events_path:join(call.directory,'events.jsonl'),duration_ms:1};
  }));
  expect(author).toMatchObject({question_version:expect.any(String),rubric_version:expect.any(String)});
  expect(author.package_text).not.toContain('内部标答：合同金额100元');expect(author.package_text).not.toContain('作答思路');
  expect(await Bun.file(join(authorDirectory,'input/attachments/附件1.txt')).exists()).toBe(false);
  expect(await Bun.file(join(authorDirectory,'input/input.json')).exists()).toBe(true);
  expect(await Bun.file(join(authorDirectory,'output/result.json')).exists()).toBe(true);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('出题记事本仅挂载给开启的作者，按卡恢复、保护冻结版本并隔离修订去向',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-anchors-'));
 try{
  // 每次派发独立保存 draft.json，关闭场景另用一个尝试目录。
  const task=options(join(root,'enabled'),async call=>{
   const tool=join(call.directory,'input/solution_anchors.py');
   const delivery=await Bun.file(join(call.directory,'input/delivery.json')).json();
   expect(delivery.solution_anchors).toBe(true);
   expect(delivery.schema.required).toContain('reference_answer');
   expect(delivery.schema.properties).toHaveProperty('reference_files');
   expect(delivery.schema.required).toContain('reference_files');
   const python=Bun.which('python3');
   if(!python)throw new Error('记事本需要 python3');
   expect(await Bun.file(tool).bytes()).toEqual(await Bun.file(new URL('./solution_anchors.py',import.meta.url)).bytes());
   const read=async(action:string,payload?:unknown,exitCode=0,...ids:string[])=>{
    const proc=Bun.spawn([python,'-I','-B',tool,action,...ids],{
     // 与作者工具保持相同的本机边界，不把项目服务环境带入 Python。
     env:{PATH:process.env.PATH??'',HOME:process.env.HOME??'',LANG:'en_US.UTF-8'},
     cwd:call.directory,stdin:'pipe',stdout:'pipe',stderr:'pipe',
    });
    if(payload!==undefined)proc.stdin.write(JSON.stringify(payload));
    proc.stdin.end();
    const [status,stdout,stderr]=await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()]);
    if(status!==exitCode)throw new Error(python+' '+tool+' '+action+' exit='+status+' signal='+proc.signalCode+' '+stderr+stdout);
    return status===0?JSON.parse(stdout):null;
   };
   const {memo}=await read('save',{notes:{legacy:1},brief:{id:'B'}});
   const first=await Bun.file(memo).json();
   expect(first.notes).toEqual({legacy:1});
   await read('save',{notes:{notes:{legacy:2}}},2);
   // 模拟旧版仅在根写入的私记，增量保存后可按 notes 原样读回。
   delete first.notes;
   await writeFile(memo,JSON.stringify(first));
   const saved=await read('save',{notes:{位置:'卷二第 8 页'}});
   expect(saved).not.toHaveProperty('notes');
   expect(await read('index')).not.toHaveProperty('notes');
   expect(await read('focus')).not.toHaveProperty('notes');
   expect(await read('focus')).toMatchObject({cards:{},links:{},next:expect.any(String)});
   const other={依据:{原文:'source',位置:'p2'},条件:['x'],结果:2,例外:['y']};
   await read('save',{desk:{active:['A']},cards:{A:{x:1},B:other}});
   expect((await read('focus')).cards).toEqual({A:{x:1}});
   expect((await read('freeze')).frozen).toBe(true);
   await read('save',{cards:{A:{x:2}}},2);
   await read('save',{desk:{active:[]},links:{A:{id:'R1'},B:{id:'R2'}}});
   expect(await read('focus')).toMatchObject({cards:{},links:{},next:expect.any(String)});
   expect(await read('brief')).toEqual({version:1,frozen:true,brief:{id:'B'}});
   await read('save',{links:{B:{实证:{位置:'p3',原文:'value'}}}});
   const group=await read('focus',undefined,0,'B');
   expect(group.cards).toEqual({B:other});
   expect(group.links).toEqual({B:{id:'R2',实证:{位置:'p3',原文:'value'}}});
   expect((await read('revise')).version).toBe(2);
   await read('save',{desk:{active:['A']},cards:{A:{x:3}}});
   const stored=await Bun.file(memo).json();
   expect(stored.legacy).toBe(1);
   expect(stored.notes).toEqual({legacy:1,位置:'卷二第 8 页'});
   expect(stored.位置).toBe('卷二第 8 页');
   expect(stored.solution_anchors[0]).toMatchObject({cards:{A:{x:1}},links:{A:{id:'R1'}}});
   expect(await read('focus')).toMatchObject({cards:{A:{x:3}},links:{},frozen:false});
   return {result:call.validate(draft),session_id:'fixture',usage:{},duration_ms:1};
  });
  await runAuthoring({...task,project_name:'豆包高经济价值 - 第一期'});
  await runAuthoring({...options(join(root,'disabled'),async call=>{
   expect(await Bun.file(join(call.directory,'input/solution_anchors.py')).exists()).toBe(false);
   expect(await Bun.file(join(call.directory,'input/delivery.json')).json()).not.toHaveProperty('solution_anchors');
   return {result:call.validate(draft),session_id:'fixture',usage:{},duration_ms:1};
  }),project_name:'豆包高经济价值',solution_anchors:false});
 }finally{await rm(root,{recursive:true,force:true});}
});

test('ordinary authoring removes temporary attachment text after execution fails',async()=>{
 const root=await mkdtemp(join(tmpdir(),'authoring-cleanup-'));let authorDirectory='';
 try{
  await expect(runAuthoring(options(root,async(call:any)=>{
   authorDirectory=call.directory;
   expect(await Bun.file(join(authorDirectory,'input/attachments/附件1.txt')).text()).toBe('合同金额100元');
   throw new Error('fixture author failed');
  }))).rejects.toThrow('fixture author failed');
  expect(await Bun.file(join(authorDirectory,'input/attachments/附件1.txt')).exists()).toBe(false);
  expect(await Bun.file(join(authorDirectory,'input/input.json')).exists()).toBe(true);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('foreign attachment references are preserved for downstream handling',async()=>{
 const root=await mkdtemp(join(tmpdir(),'authoring-invalid-'));let calls=0;
 try{
  await expect(runAuthoring(options(root,async(call:any)=>({result:call.validate({...draft,attachment_ids:['foreign']}),session_id:'author',usage:null,events_path:'private',duration_ms:1})))).resolves.toMatchObject({draft:{attachment_ids:['foreign']}});
  calls++;expect(calls).toBe(1);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('business answer capabilities do not block saving an authored question',async()=>{
 const root=await mkdtemp(join(tmpdir(),'authoring-capability-'));
 try{
  await expect(runAuthoring(options(root,async(call:any)=>({result:call.validate({...draft,answer_requirements:{input_mode:'text',output_mode:'file',tools:[]}}),session_id:'author',usage:null,events_path:'private',duration_ms:1})))).resolves.toMatchObject({draft:{answer_requirements:{output_mode:'file'}}});
 }finally{await rm(root,{recursive:true,force:true});}
});

test('ordinary authoring schema only allows capabilities supported by the answer runner',async()=>{
 const root=await mkdtemp(join(tmpdir(),'authoring-answer-capabilities-'));
 try{
  await runAuthoring(options(root,async(call:any)=>{
   const requirements=call.schema.properties.answer_requirements.properties;
   expect(requirements.input_mode.enum).toEqual(['text']);
   expect(requirements.output_mode.enum).toEqual(['text']);
   expect(requirements.tools.maxItems).toBe(0);
   return{result:call.validate(draft),session_id:'author',usage:null,events_path:'private',duration_ms:1};
  }));
 }finally{await rm(root,{recursive:true,force:true});}
});


test('project task inputs preserve skill files and put task instructions before skill and attachment paths',async()=>{
 const root=await mkdtemp(join(tmpdir(),'project-authoring-'));
 const files=[{path:'skill/SKILL.md',text:'入口：读取 references/method.md'}, {path:'skill/references/method.md',text:'当前项目方法'}];
 const {rules:_rules,...base}=options(root,async()=>{throw new Error('unexpected executor');});
 const task={...base,project_name:'测试期项目',question_id:'题目1',source_files:[{name:'原件.pdf',path:join(root,'original.pdf')}],project_context:{source_digest:'c'.repeat(64),files}};
 try{
  const author=await runAuthoring({...task,step_prompt:'本次重点检查金额口径',execute:async(call:any)=>{
   const input=await Bun.file(join(call.directory,'input/input.json')).json();
   expect(input).toMatchObject({project_name:'测试期项目',question_id:'题目1',step:'出题',project_authoring_prompt:'本次重点检查金额口径',materials:[{id:task.materials[0].id,sha256:task.materials[0].sha256,name:'附件1',path:'input/attachments/附件1.txt'}]});
   expect(input.system_authoring_prompt).toContain('<固定通用出题规则>');
   expect(await Bun.file(join(call.directory,input.materials[0].path)).text()).toBe(task.materials[0].text);
   expect(input.source_files).toEqual([{name:'原件.pdf'}]);
   expect(await Bun.file(join(call.directory,'input/render-package.cjs')).text()).not.toContain(join(root,'original.pdf'));
   expect(JSON.stringify(input)).not.toContain(root);
   expect(call.prompt.startsWith(input.system_authoring_prompt+'\n\n<项目可配置出题提示词>')).toBe(true);
   expect(call.prompt).toContain('本次重点检查金额口径');
   expect(call.execution_profile).toBe('fresh_authoring');expect(call.working_directory).toBe(await realpath(root));
   expect(call.prompt.indexOf('skill：')).toBeLessThan(call.prompt.indexOf('附件（'));
   expect(call.prompt).toContain(`skill：${join(call.directory,'input/project-context/skill/SKILL.md')}`);
   expect(call.prompt).toContain(`"path":"${join(call.directory,'input/attachments/附件1.txt')}"`);
   expect(call.prompt).not.toContain('只修有证据支持');expect(call.prompt).toContain('允许按skill导航读取其引用的案例卡');
   expect(call.prompt.match(/skill\/SKILL\.md/g)).toHaveLength(1);
   for(const file of files)expect(await Bun.file(join(call.directory,'input/project-context',file.path)).text()).toBe(file.text);
   return finish(call,{result:call.validate(draft),session_id:'author',usage:null,duration_ms:1,diagnostic_path:'private',provider:'codex' as const,model:'fixture'});
  }});
  const privatePackage=await Bun.file(join(root,'draft-package.txt')).text();
  for(const section of ['表头','任务名称','任务类型','prompt','考点rubric','作答思路','标准答案-文本'])expect(privatePackage).toContain(`\n\n${section}\n`);
  expect(privatePackage).not.toContain('脱敏附件记录ID');
  expect(author.package_text).not.toContain(draft.reference_answer);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('library question accepts relative source manifest paths used only as display metadata',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-library-source-path-'));
 try{
  const task=options(root,async()=>{throw new Error('unexpected');});
  const result=await runAuthoring({...task,source_files:[{name:'(2023)渝0104民初2679号.pdf',path:'91239d42/redacted_markdown.md'}],execute:async call=>finish(call,{result:call.validate(draft),session_id:'fixture',usage:null,duration_ms:1})});
  expect(result.package_text).toContain('(2023)渝0104民初2679号.pdf');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('ordinary authoring cannot include unrelated project materials as task inputs',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-skill-only-'));let called=false;
 try{const task=options(root,async()=>{called=true;throw new Error('unexpected');});await expect(runAuthoring({...task,project_context:{source_digest:'a'.repeat(64),files:[{path:'materials/old-question.md',text:'历史题目'}]}})).rejects.toThrow('仅接受指定skill');expect(called).toBe(false);}
 finally{await rm(root,{recursive:true,force:true});}
});

test('Work交付说明冻结附件映射名称，作者不依赖不存在的模板',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-work-input-map-'));
 try{
  const task=options(root,async()=>{throw new Error('unexpected');});
  await expect(runAuthoring({...task,content_contract:'work_legal_v1',scoring_policy:{contract:'model_report_v1',rules_text:'保留正负分规则',reference_answer:'calibration'},execute:async(call:any)=>{
   const contract=await Bun.file(join(call.directory,'input/delivery.json')).json();
   expect(contract.input_files).toEqual([{attachment_id:'artifact-1',name:'附件1',description:'由作者依据本份材料填写完整用途说明'}]);
   expect(call.prompt).toContain('原文件名只作显示，不替换映射名称');
   expect(call.prompt).toContain('若有模板则按其导航读取');
   expect(call.prompt).not.toContain('完整读取指定Skill中的题目模板');
   throw new Error('fixture-inspected');
  }})).rejects.toThrow('fixture-inspected');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('豆包法律及返修、ALE专家出题及 B 组直调旧快照时隔离整理文件、提示路径和组合选择，保留附件与交办',async()=>{
 const scope={preparation_id:'prep',result:{format:'material-preparation-v2' as const,package_summary:'摘要',documents:[],combinations:[],warnings:[]},used_combinations:[{direction:'方向',scene:'场景'}]};
 for(const project_name of ['豆包高经济价值 - 第九期','豆包高经济价值-返修 - 第六期二次返修','ALE专家出题','ALE专家出题-B组对照 - 第一期']){
  const root=await mkdtemp(join(tmpdir(),'author-no-advice-'));
  try{
   const task=options(root,async call=>{
    const input=await Bun.file(join(call.directory,'input/input.json')).json();
    const delivery=await Bun.file(join(call.directory,'input/delivery.json')).json();
    expect(await Bun.file(join(call.directory,'input/material-scope.json')).exists()).toBe(false);
    expect(input).not.toHaveProperty('material_scope');
    expect(call.prompt).not.toContain('material-scope.json');
    expect(call.schema.properties).not.toHaveProperty('material_scope_selection');
    expect(delivery.schema.required).not.toContain('material_scope_selection');
    expect(input.authoring_direction).toBe('明确交办');
    expect(await Bun.file(join(call.directory,input.materials[0].path)).text()).toBe(task.materials[0]!.text);
    return{result:draft,session_id:'fixture',usage:null,duration_ms:1};
   });
   await runAuthoring({...task,project_name,material_scope:scope,authoring_direction:'明确交办'});
  }finally{await rm(root,{recursive:true,force:true});}
 }
});

test('内部设计选择元数据不进入公开或完整题包正文',async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-scope-'));
 const scope={preparation_id:'prep',result:{format:'material-preparation-v2' as const,package_summary:'摘要',documents:[],combinations:[],warnings:[]},used_combinations:[]};
 try{
  const value={...draft,material_scope_selection:{direction:'内部方向标记',party:'内部主体标记',scenes:[],deliverables:[],core_work:'内部工作标记'}};
  const result=await runAuthoring({...options(root,async(call:any)=>{
   expect(await Bun.file(join(call.directory,'input/batch-context.json')).exists()).toBe(false);
   expect(await Bun.file(join(call.directory,'input/material-scope.json')).json()).toEqual(scope);
   expect(call.prompt).not.toContain('本期设计记录');
   const delivery=await Bun.file(join(call.directory,'input/delivery.json')).json();expect(delivery.schema.properties.material_scope_selection.properties).toHaveProperty('core_work');
   return{result:value,session_id:'fixture',usage:null,duration_ms:1};
  }),material_scope:scope});
  expect(result.draft.material_scope_selection).toEqual(value.material_scope_selection);
  expect(result.package_text).not.toContain('内部方向标记');expect(renderPrivateQuestionPackage({question:'题'},result.draft)).not.toContain('内部工作标记');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('豆包法律主项目及返修隐藏作答端配置，保留工具名和必填的需求及标答附件',async()=>{
 const file={name:'意见.docx',pdf:true,paragraphs:[1],properties:{title:'意见',subject:'核对',description:'供当事人核对'}};
 for(const project_key of ['豆包高经济价值','豆包高经济价值-返修']){
  const root=await mkdtemp(join(tmpdir(),'author-doubao-ref-'));
  try{
   const task=options(root,async call=>{
    const input=await Bun.file(join(call.directory,'input/input.json')).json();
    const delivery=await Bun.file(join(call.directory,'input/delivery.json')).json();
    expect(input).not.toHaveProperty('answer_capabilities');
    expect(delivery).not.toHaveProperty('answer_capabilities');
    expect(delivery).not.toHaveProperty('capability_scope');
    expect(delivery.registered_tool_names).toContain('artifact_write');
    expect(delivery.schema.required).toContain('answer_requirements');
    expect(delivery.schema.properties.answer_requirements.properties.output_mode.enum).toEqual(['text','file']);
    expect(delivery.schema.properties).toHaveProperty('reference_files');
    expect(delivery.schema.required).toContain('reference_files');
    expect(call.prompt).toContain('reference_files');
    const withRefs={...draft,reference_files:[file]};
    return{result:call.validate(withRefs),session_id:'fixture',usage:null,duration_ms:1};
   });
   const res=await runAuthoring({...task,project_key,answer_capabilities:{server_tools:[],local_tools:[]}});
   expect(res.draft as any).toBeDefined();
   expect((res.draft as any).reference_files).toEqual([file]);
  }finally{await rm(root,{recursive:true,force:true});}
 }
});

test('author_work 支持 init、clean 无损精简、check/recalc/probe/verify/assemble 及 solution_anchors save --focus', async()=>{
 const root=await mkdtemp(join(tmpdir(),'author-work-v2-'));
 try{
  const repeatedLine='这是一段用于验证重扫去重功能的完全相同长文本行内容，包含金额12345.67元与2026年1月15日。';
  const htmlMat=[
   '第一页标题',
   '<table><tr><th>项目</th><th>金额</th></tr><tr><td>工程款</td><td>100000</td></tr></table>',
   repeatedLine,
   '中间唯一事实：付款日2026-02-01。',
   repeatedLine,
  ].join('\n');
  const task=options(root,async call=>{
   expect(call.prompt).not.toContain('research-sources');
   const input=join(call.directory,'input');
   const run=(...args:string[])=>Bun.spawnSync(['python3','-B',...args],{cwd:input,stdout:'pipe',stderr:'pipe'});

   // 1. init 合并返回清单、契约、附件行数与 HTML 表格标记
   const initRes=run('author_work.py','init');
   expect(initRes.exitCode).toBe(0);
   const initJson=JSON.parse(initRes.stdout.toString());
   expect(initJson.attachments[0]).toMatchObject({index:1,lines:5,has_html_table:true});
   expect(initJson.delivery.solution_anchors).toBe(true);
   expect(initJson.delivery.memo_path).toContain('design-memo-');
   expect('research_sources_readme' in initJson).toBe(false);
   expect(await Bun.file(join(input,'research-sources','README.md')).exists()).toBe(false);

   // 2. clean 展开 HTML 表并折叠完全同文重扫，保留全部物理行号与唯一事实
   const cleanRes=run('author_work.py','clean','1:1-5');
   expect(cleanRes.exitCode).toBe(0);
   const cleanOut=cleanRes.stdout.toString();
   expect(cleanOut).toContain('| 项目 | 金额 |');
   expect(cleanOut).toContain('| 工程款 | 100000 |');
   expect(cleanOut).toContain('中间唯一事实：付款日2026-02-01。');
   expect(cleanOut).toContain('L3 == L5');
   expect(cleanOut).not.toContain('<table');

   // 3. assemble + verify（含 check + recalc + probe）与 internal_review 自引用拦截
   const badDoc={
    ...draft,
    rubric:[{id:'R1',criterion:'主计算',max_score:100}],
    reference_answer:'第一段正文\n\n第二段正文\n\n第三段意见',
    reference_files:[
     {name:'审改稿.docx',pdf:false,paragraphs:[1,2,3],internal_review:{track_changes:true,comments:[{paragraph:1,note_paragraph:3}]}},
    ],
   };
   const badPath=join(call.directory,'output','bad.json');
   await writeFile(badPath,JSON.stringify(badDoc));
   const badChk=run('author_work.py','check',badPath);
   expect(badChk.exitCode).toBe(1);
   expect(JSON.parse(badChk.stdout.toString()).errors.join('\n')).toContain('note_paragraph=3');

   const goodDoc={
    ...draft,
    rubric:[{id:'R1',criterion:'主计算',max_score:100}],
    reference_answer:'第一段正文\n\n第二段正文\n\n第三段意见',
    reference_files:[
     {name:'审改稿.docx',pdf:false,paragraphs:[1,2],properties:{title:'审改稿',subject:'核算',description:'内部复核'},
      internal_review:{track_changes:true,comments:[{paragraph:1,note_paragraph:3}]}},
     {name:'台账.xlsx',pdf:false,sheets:[
      {name:'明细',columns:['项目','本金','已付','余额'],rows:[
       ['工程款',1000,200,{formula:'=B2-C2',cached_value:800}],
       ['合计',{formula:'=SUM(B2:B2)',cached_value:1000},{formula:'=SUM(C2:C2)',cached_value:200},{formula:'=SUM(D2:D2)',cached_value:800}],
      ]},
     ]},
    ],
   };
   const partPath=join(call.directory,'output','parts.json');
   await writeFile(partPath,JSON.stringify(goodDoc));
   const probeSpec=JSON.stringify([{name:'增付100',file:'台账.xlsx',overrides:{'明细!C2':300},watch:['明细!D2','明细!D3']}]);
   const asmRes=run('author_work.py','assemble','--parts',partPath,'--verify','--probe',probeSpec);
   expect(asmRes.exitCode).toBe(0);
   const asmJson=JSON.parse(asmRes.stdout.toString());
   expect(asmJson.ok).toBe(true);
   expect(asmJson.check.summary.rubric.items).toEqual([{id:'R1',max_score:100}]);
   expect(asmJson.check.summary.reference_files[1].sheet_headers).toEqual([{name:'明细',columns:['项目','本金','已付','余额'],rows:2}]);
   expect(asmJson.recalc.workbooks[0]).toMatchObject({formula_count:4,matched:4,mismatch_count:0,error_count:0});
   expect(asmJson.probe.cases[0].results[0]).toMatchObject({target:'明细!D2',before:800,after:700,delta:-100,changed:true});
   expect(asmJson.probe.cases[0].watch).toEqual(asmJson.probe.cases[0].results);
   const probe=run('author_work.py','probe','--spec',probeSpec);
   expect(probe.exitCode).toBe(0);
   expect(JSON.parse(probe.stdout.toString()).cases[0].watch[1].after).toBe(700);
   const direct=run('-c',`import author_work as w, json
case = w.probe_result(json.loads('${probeSpec}'))['cases'][0]
assert case['watch'] is case['results']
assert case['watch'][0]['after'] == 700`);
   expect(direct.exitCode).toBe(0);

   // 4. recalc 检出缓存错值，--write-cache 自动同步
   const staleDoc=structuredClone(goodDoc);
   (staleDoc.reference_files[1] as any).sheets[0].rows[0][3].cached_value=999;
   await writeFile(join(call.directory,'output','result.json'),JSON.stringify(staleDoc));
   const staleRecalc=run('author_work.py','recalc');
   expect(staleRecalc.exitCode).toBe(1);
   expect(JSON.parse(staleRecalc.stdout.toString()).workbooks[0].mismatch_count).toBe(1);
   const fixRecalc=run('author_work.py','recalc','--write-cache');
   expect(fixRecalc.exitCode).toBe(0);
   expect(JSON.parse(fixRecalc.stdout.toString()).updated_cells).toBe(1);

   // 5. solution_anchors.py save --focus 一次保存并回读，非法 focus ID 原子拒绝
   const runAnchor=(args:string[],payload?:unknown)=>{
    const p=Bun.spawnSync(['python3','-B','solution_anchors.py',...args],{
     cwd:input,stdin:payload!==undefined?new TextEncoder().encode(JSON.stringify(payload)):undefined,
    });
    return p;
   };
   const sf=runAnchor(['save','--focus','C1'],{brief:{q:'demo'},cards:{C1:{v:1},C2:{v:2}},desk:{active:['C1']}});
   expect(sf.exitCode).toBe(0);
   const sfJson=JSON.parse(sf.stdout.toString());
   expect(sfJson.cards).toEqual({C1:{v:1}});
   expect(sfJson.memo).toContain('design-memo-');
   const sfBad=runAnchor(['save','--focus','NO_SUCH'],{cards:{C3:{v:3}}});
   expect(sfBad.exitCode).not.toBe(0);
   // 验证失败未污染已保存文件
   const idxRes=runAnchor(['index']);
   expect(Object.keys(JSON.parse(idxRes.stdout.toString()).index)).toEqual(['C1','C2']);

   // 6. 6 模块套装：pages/tables/grep/guide + 数学原语 + w.book/fill_cache + w.DocPack
   expect(initJson.toolkit_quickstart['1_read']).toContain('pages');
   const guideOut=run('author_work.py','guide').stdout.toString();
   expect(guideOut).toContain('w.book(name: str');
   expect(guideOut).toContain('p.add_doc(name: str');
   expect(guideOut).toContain('probe.json 格式');
   const tblRes=run('author_work.py','tables','1','--json');
   expect(tblRes.exitCode).toBe(0);
   expect(JSON.parse(tblRes.stdout.toString())[0].rows).toEqual([['项目','金额'],['工程款','100000']]);
   const grepRes=run('author_work.py','grep','100000');
   expect(grepRes.exitCode).toBe(0);
   expect(JSON.parse(grepRes.stdout.toString()).count).toBe(1);

   const pySuite=run('-c',`import author_work as w
assert w.round_half_up('1.005', 2) == 1.01
seg = w.date_segments(100000, '2024-01-01', '2024-01-11', [('2023-01-01', 0.0365)], basis=365)
assert seg['total_days'] == 10 and seg['sum_then_round'] == 100.0
assert w.tiered_fee(20000, [(10000, 0, 50), (100000, 0.025, 0)]) == 300.0
wf = w.waterfall(1000, [{'date':'2024-01-10','accrued_interest':50,'payment':200}])
assert wf['final_balance'] == {'fee': 0.0, 'interest': 0.0, 'principal': 850.0}
wb = w.book('自动表', w.sheet('明细', '项 本金 已付 余额', [['甲', 500, 120, w.F('B2-C2')]]))
fc = w.fill_cache(wb)
assert fc['filled_formulas'] == 1 and wb['sheets'][0]['rows'][0][3]['cached_value'] == 380
pack = w.DocPack().add_doc('意见', '段一\\n\\n段二', track_changes=True, comments=[(2, '核对金额')]).add_trailing_note('工作簿说明')
ans, docs = pack.build()
assert docs[0]['paragraphs'] == [1, 2] and docs[0]['internal_review']['comments'] == [{'paragraph': 2, 'note_paragraph': 3}]
assert len(w.reference_paragraphs(ans)) == 4
`);
   expect(pySuite.stderr.toString()).toBe('');
   expect(pySuite.exitCode).toBe(0);

   return {result:call.validate(goodDoc),session_id:'fixture',usage:null,duration_ms:1};
  });
  task.materials=[{id:'artifact-1',sha256:'a'.repeat(64),text:htmlMat}];
  await runAuthoring({...task,project_name:'豆包高经济价值 - 第一期'});
 }finally{await rm(root,{recursive:true,force:true});}
});
