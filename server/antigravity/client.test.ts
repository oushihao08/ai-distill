/**
 * 职责：验证 Antigravity CLI (agy) 客户端的参数构造、NDJSON 事件流解析、普通出题文件交付、受限目录隔离、超时强杀与环境变量净化。
 * 验证边界：使用临时目录中的替身 CLI 脚本验证客户端契约，不调用真实远端模型。
 */
import {describe,expect,it,setDefaultTimeout} from 'bun:test';
import {chmod,mkdir,mkdtemp,readdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {agyLoginStatus,assembleAgyChunkedOutput,cleanupStaleEphemeralAgyAgents,createAgyStreamSessionState,ingestAgyStreamLine,parseAgyJsonResponseText,runAgy,type AgyOptions} from './client';
import {readAgyModelCatalog,resolveAgyModelAndEffort} from './models';

setDefaultTimeout(20000);

async function createAgyFixture(mode:'normal'|'fresh'|'recovered_fresh'|'recovered_structured_file'|'transient_disconnect_resume'|'unrecovered_error'|'slow'|'error'|'missing_result'='normal'){
 const root=await mkdtemp(join(tmpdir(),'agy-client-test-'));
 const directory=join(root,'role');
 await mkdir(join(directory,'input'),{recursive:true});
 await writeFile(join(directory,'input','material.md'),'public input');
 await writeFile(join(root,'AGENTS.md'),'host workspace instructions');
 const binary=join(root,'fake-agy');
 const script=`#!${process.execPath}
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const args=process.argv.slice(2);
if(args.includes('--help')){
 console.log('Usage of agy:\\n  --print Run a single prompt');
 process.exit(0);
}
const mode=${JSON.stringify(mode)};
if(mode==='slow'){
 console.log(JSON.stringify({event:'init',conversation_id:'slow-conv',init:{model:'gemini-4-argon-low'}}));
 await Bun.sleep(10000);
 process.exit(0);
}
const stdinText=await Bun.stdin.text();
const modelIdx=args.indexOf('--model');
const model=modelIdx>=0?args[modelIdx+1]:'unknown';
const effortIdx=args.indexOf('--effort');
const effort=effortIdx>=0?args[effortIdx+1]:'unknown';
const convIdx=args.indexOf('--conversation');
const resumedConv=convIdx>=0?args[convIdx+1]:null;
const ancestorAgents=existsSync(join(process.cwd(),'..','AGENTS.md'))||existsSync(join(process.cwd(),'AGENTS.md'));
const hasSkillsExclude=existsSync(join(process.cwd(),'.agents','skills.json'));
mkdirSync(join(process.cwd(),'output'),{recursive:true});
writeFileSync(join(process.cwd(),'output','probe.json'),JSON.stringify({
 args,
 stdinText,
 cwd:process.cwd(),
 model,
 effort,
 resumedConv,
 ancestorAgents,
 hasSkillsExclude,
 leakedSecrets:['DATABASE_URL','OPENAI_API_KEY','ZHIPU_API_KEY'].filter(k=>process.env[k]),
}));
if(mode==='error'){
 console.error('fatal error from fake-agy');
 process.exit(2);
}
if(mode==='transient_disconnect_resume'){
 if(!resumedConv){
  writeFileSync(join(process.cwd(),'output','partial.marker'),'step1-saved');
  console.log(JSON.stringify({event:'init',conversation_id:'agy-resume-conv-1',init:{model}}));
  console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:'agy-resume-conv-1',step_index:4,state:'DONE',step_type:'tool',tool_name:'write_file'}}));
  process.stdout.write('{\"event\":\"step_update\",\"truncated\":');
  process.exit(3);
 }
 const preserved=existsSync(join(process.cwd(),'output','partial.marker'))&&readFileSync(join(process.cwd(),'output','partial.marker'),'utf8')==='step1-saved';
 console.log(JSON.stringify({event:'init',conversation_id:resumedConv,init:{model}}));
 console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:resumedConv,step_index:5,state:'DONE',step_type:'agent_response',text_delta:'{\"ok\":true}'}}));
 console.log(JSON.stringify({
  event:'result',
  result:{
   conversation_id:resumedConv,
   status:'SUCCESS',
   response:JSON.stringify({ok:preserved}),
   structured_output:{ok:preserved},
   usage:{input_tokens:80,output_tokens:20,total_tokens:100},
  },
 }));
 process.exit(0);
}
if(mode==='fresh'||mode==='recovered_fresh'){
 writeFileSync(join(${JSON.stringify(directory)},'output','result.json'),JSON.stringify({ok:true,mode}));
}
if(mode==='recovered_structured_file'){
 writeFileSync(join(process.cwd(),'output','result.json'),JSON.stringify({ok:true}));
}
console.log(JSON.stringify({event:'init',conversation_id:'agy-session-1',init:{model}}));
if(mode==='recovered_fresh'||mode==='recovered_structured_file'){
 console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:'agy-session-1',step_index:22,state:'DONE',step_type:'agent_response',duration_seconds:473.8}}));
 console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:'agy-session-1',step_index:23,state:'DONE',step_type:'error_message',duration_seconds:0}}));
 console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:'agy-session-1',step_index:29,state:'DONE',step_type:'tool',tool_name:'write_file',duration_seconds:2.1}}));
 console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:'agy-session-1',step_index:32,state:'DONE',step_type:'agent_response',text_delta:'已完成交付'}}));
 console.log(JSON.stringify({
  event:'result',
  result:{
   conversation_id:'agy-session-1',
   status:'ERROR',
   response:'已完成本题完整题目包的设计与落盘交付。',
   error:'The stream was interrupted. Please continue the task you were working on.',
   finished_reason:'error',
   usage:{input_tokens:377763,output_tokens:85017,total_tokens:462780},
  },
 }));
 process.exit(0);
}
if(mode==='unrecovered_error'){
 console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:'agy-session-1',step_index:5,state:'DONE',step_type:'agent_response',duration_seconds:12.0}}));
 console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:'agy-session-1',step_index:6,state:'DONE',step_type:'error_message',duration_seconds:0}}));
 console.log(JSON.stringify({
  event:'result',
  result:{
   conversation_id:'agy-session-1',
   status:'ERROR',
   response:'partial response before crash',
   error:'The stream was interrupted. Please continue the task you were working on.',
   finished_reason:'error',
  },
 }));
 process.exit(0);
}
console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:'agy-session-1',step_index:1,state:'DONE',step_type:'agent_response',text_delta:'{\"ok\":true}'}}));
if(mode!=='missing_result'){
 console.log(JSON.stringify({
  event:'result',
  result:{
   conversation_id:'agy-session-1',
   status:'SUCCESS',
   response:'{\"ok\":true}',
   structured_output:{ok:true},
   usage:{input_tokens:120,output_tokens:15,total_tokens:135},
  },
 }));
}
`;
 await writeFile(binary,script);
 await chmod(binary,0o755);
 const options:AgyOptions<{ok:boolean}>={
  binary,
  directory,
  prompt:'读取材料并返回 ok=true',
  model:'agy:gemini-4-argon',
  reasoning_effort:'medium',
  timeout_ms:3000,
  schema:{type:'object',additionalProperties:false,properties:{ok:{type:'boolean'}},required:['ok']},
  validate(value){
   if(!value||typeof value!=='object'||(value as {ok?:unknown}).ok!==true)throw new Error('invalid');
   return value as {ok:boolean};
  },
 };
 return{root,directory,binary,options};
}

describe('Antigravity models & client',()=>{
 it('resolves tiered family models and efforts accurately',()=>{
  expect(resolveAgyModelAndEffort('agy:gemini-3.8-flash','medium')).toEqual({model:'gemini-3.8-flash-medium',effort:'medium'});
  expect(resolveAgyModelAndEffort('agy:gemini-4-argon','low')).toEqual({model:'gemini-4-argon-low',effort:'low'});
  expect(resolveAgyModelAndEffort('agy:gemini-4-argon','high')).toEqual({model:'gemini-4-argon-high',effort:'high'});
  expect(resolveAgyModelAndEffort('gemini-4-argon-high','ultra')).toEqual({model:'gemini-4-argon-high',effort:'max'});
  expect(resolveAgyModelAndEffort('agy:claude-sonnet-4-6','high')).toEqual({model:'claude-sonnet-4-6',effort:'high'});
  expect(readAgyModelCatalog().some(item=>item.slug==='agy:gemini-4-argon')).toBe(true);
 });

 it('checks agy CLI status and executes isolated structured tasks without leaking secrets or host AGENTS.md',async()=>{
  const f=await createAgyFixture('normal');
  const prevSecret=process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY='secret-do-not-leak';
  try{
   expect(await agyLoginStatus(f.binary)).toEqual({status:'authenticated'});
   const res=await runAgy({...f.options,isolate_context:true,developer_instructions:'严格遵守任务边界'});
   expect(res.result).toEqual({ok:true});
   expect(res.session_id).toBe('agy-session-1');
   expect(res.returned_model).toBe('gemini-4-argon-medium');
   expect(res.usage).toEqual({input_tokens:120,output_tokens:15,total_tokens:135});
   const probe=JSON.parse(await readFile(join(f.directory,'output','probe.json'),'utf8'));
   expect(probe.model).toBe('gemini-4-argon-medium');
   expect(probe.effort).toBe('medium');
   expect(probe.args).toContain('--sandbox');
   expect(probe.args).toContain('--disable-slash-commands');
   expect(probe.hasSkillsExclude).toBe(true);
   expect(probe.ancestorAgents).toBe(false);
   expect(probe.leakedSecrets).toEqual([]);
   expect(probe.stdinText).toContain('严格遵守任务边界');
   const reqSnapshot=JSON.parse(await readFile(join(f.directory,'output','request.json'),'utf8'));
   expect(reqSnapshot.resolved_model).toBe('gemini-4-argon-medium');
  }finally{
   if(prevSecret===undefined)delete process.env.OPENAI_API_KEY;
   else process.env.OPENAI_API_KEY=prevSecret;
   await rm(f.root,{recursive:true,force:true});
  }
 });

 it('supports fresh_authoring in project working_directory and reads output/result.json',async()=>{
  const f=await createAgyFixture('fresh');
  try{
   const res=await runAgy({
    ...f.options,
    model:'agy:gemini-4-argon',
    reasoning_effort:'low',
    execution_profile:'fresh_authoring',
    working_directory:f.root,
   });
   expect(res.result).toEqual({ok:true,mode:'fresh'} as any);
   expect(res.returned_model).toBe('gemini-4-argon-low');
   const probe=JSON.parse(await readFile(join(f.root,'output','probe.json'),'utf8'));
   expect(probe.args).not.toContain('--sandbox');
   expect(probe.args).toContain('--disable-slash-commands');
   expect(probe.ancestorAgents).toBe(true);
  }finally{
   await rm(f.root,{recursive:true,force:true});
  }
 });

 it('enforces timeout and records incomplete turns',async()=>{
  const slow=await createAgyFixture('slow');
  try{
   await expect(runAgy({...slow.options,timeout_ms:150})).rejects.toThrow('超时');
  }finally{
   await rm(slow.root,{recursive:true,force:true});
  }
  const missing=await createAgyFixture('missing_result');
  try{
   await expect(runAgy(missing.options)).rejects.toMatchObject({reason_code:'incomplete_turn'});
  }finally{
   await rm(missing.root,{recursive:true,force:true});
  }
 });

 it('accurately models in-turn stream interruption recovery vs unrecovered terminal error in AgyStreamSessionState',async()=>{
  const recoveredState=createAgyStreamSessionState();
  for(const event of [
   {event:'init',conversation_id:'conv-recovered',init:{model:'gemini-4-argon-medium'}},
   {event:'step_update',step_update:{conversation_id:'conv-recovered',step_index:22,state:'DONE',step_type:'agent_response',duration_seconds:473.8}},
   {event:'step_update',step_update:{conversation_id:'conv-recovered',step_index:23,state:'DONE',step_type:'error_message',duration_seconds:0}},
   {event:'step_update',step_update:{conversation_id:'conv-recovered',step_index:24,state:'DONE',step_type:'agent_response',duration_seconds:488.9}},
   {event:'step_update',step_update:{conversation_id:'conv-recovered',step_index:25,state:'DONE',step_type:'error_message',duration_seconds:0}},
   {event:'step_update',step_update:{conversation_id:'conv-recovered',step_index:29,state:'DONE',step_type:'tool',tool_name:'write_file',duration_seconds:2.1}},
   {event:'step_update',step_update:{conversation_id:'conv-recovered',step_index:32,state:'DONE',step_type:'agent_response',text_delta:'交付完成'}},
   {event:'result',result:{conversation_id:'conv-recovered',status:'ERROR',response:'已完成交付。',error:'The stream was interrupted. Please continue the task you were working on.',finished_reason:'error',usage:{total_tokens:462780}}},
  ]){
   ingestAgyStreamLine(recoveredState,JSON.stringify(event));
  }
  expect(recoveredState.session_id).toBe('conv-recovered');
  expect(recoveredState.error_step_count).toBe(2);
  expect(recoveredState.recovered_completion).toBe(true);
  expect(recoveredState.failed_event).toBe(false);
  expect(recoveredState.completed_result?.response).toBe('已完成交付。');

  const unrecoveredState=createAgyStreamSessionState();
  for(const event of [
   {event:'init',conversation_id:'conv-failed',init:{model:'gemini-4-argon-medium'}},
   {event:'step_update',step_update:{conversation_id:'conv-failed',step_index:10,state:'DONE',step_type:'agent_response'}},
   {event:'step_update',step_update:{conversation_id:'conv-failed',step_index:11,state:'DONE',step_type:'error_message'}},
   {event:'result',result:{conversation_id:'conv-failed',status:'ERROR',response:'partial output',error:'The stream was interrupted.',finished_reason:'error'}},
  ]){
   ingestAgyStreamLine(unrecoveredState,JSON.stringify(event));
  }
  expect(unrecoveredState.recovered_completion).toBe(false);
  expect(unrecoveredState.failed_event).toBe(true);
  expect(unrecoveredState.completed_result).toBeUndefined();
 });

 it('completes fresh_authoring and structured file delivery when agy recovers from mid-turn stream interruption, and rejects unrecovered turns',async()=>{
  const recoveredFresh=await createAgyFixture('recovered_fresh');
  try{
   const res=await runAgy({
    ...recoveredFresh.options,
    execution_profile:'fresh_authoring',
    working_directory:recoveredFresh.root,
   });
   expect(res.result).toEqual({ok:true,mode:'recovered_fresh'} as any);
   expect(res.usage).toEqual({input_tokens:377763,output_tokens:85017,total_tokens:462780});
   const completionText=await readFile(join(recoveredFresh.directory,'output','completion.txt'),'utf8');
   expect(completionText).toContain('已完成本题完整题目包的设计与落盘交付');
  }finally{
   await rm(recoveredFresh.root,{recursive:true,force:true});
  }

  const recoveredStructured=await createAgyFixture('recovered_structured_file');
  try{
   const res=await runAgy(recoveredStructured.options);
   expect(res.result).toEqual({ok:true});
  }finally{
   await rm(recoveredStructured.root,{recursive:true,force:true});
  }

  const unrecovered=await createAgyFixture('unrecovered_error');
  try{
   await expect(runAgy(unrecovered.options)).rejects.toMatchObject({reason_code:'incomplete_turn'});
  }finally{
   await rm(unrecovered.root,{recursive:true,force:true});
  }
 });

 it('deterministically assembles chunked _part_*.json files into result.json without loss',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'agy-chunk-test-')));
  const output=join(root,'output');
  await mkdir(output,{recursive:true});
  try{
   await writeFile(join(output,'_part_rubric.json'),JSON.stringify({
    task_name:'测试题目',
    question:'完整题面',
    rubric:[{id:'R1',criterion:'考点1'}],
   }));
   await writeFile(join(output,'_part_answer_1.json'),JSON.stringify({
    answer_approach:'完整思路',
    ref_part1:'第一阶段标答\n',
   }));
   await writeFile(join(output,'_part_answer_2.json'),JSON.stringify({
    ref_part2:'第二阶段标答',
   }));
   const resultPath=join(output,'result.json');
   const assembled=await assembleAgyChunkedOutput(output,resultPath,true);
   expect(assembled).toBe(true);
   const merged=JSON.parse(await readFile(resultPath,'utf8'));
   expect(merged).toEqual({
    task_name:'测试题目',
    question:'完整题面',
    rubric:[{id:'R1',criterion:'考点1'}],
    answer_approach:'完整思路',
    reference_answer:'第一阶段标答\n第二阶段标答',
   });
   // Existing result.json is not overwritten on second call
   expect(await assembleAgyChunkedOutput(output,resultPath,true)).toBe(false);
  }finally{
   await rm(root,{recursive:true,force:true});
  }
 });

 it('assembles plain-text _part_*.txt fragments without JSON escaping and resumes transient disconnects via --conversation',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'agy-txt-chunk-test-')));
  const output=join(root,'output');
  await mkdir(output,{recursive:true});
  try{
   await writeFile(join(output,'_part_rubric.json'),JSON.stringify({
    task_name:'纯文本分片题',
    rubric:[{id:'R1',criterion:'考点1'}],
   }));
   await writeFile(join(output,'_part_question.txt'),'题面含未转义引号"测试"与反斜杠\\n原样保留');
   await writeFile(join(output,'_part_approach.txt'),'第一段作答思路');
   await writeFile(join(output,'_part_ref_1.txt'),'## 一、意见书正文');
   await writeFile(join(output,'_part_ref_2.txt'),'## 二、起诉状正文');
   await writeFile(join(output,'result.json'),'{"corrupted_half_json":');
   const resultPath=join(output,'result.json');
   expect(await assembleAgyChunkedOutput(output,resultPath,true)).toBe(true);
   const merged=JSON.parse(await readFile(resultPath,'utf8'));
   expect(merged).toEqual({
    task_name:'纯文本分片题',
    question:'题面含未转义引号"测试"与反斜杠\\n原样保留',
    rubric:[{id:'R1',criterion:'考点1'}],
    answer_approach:'第一段作答思路',
    reference_answer:'## 一、意见书正文\n## 二、起诉状正文',
   });
  }finally{
   await rm(root,{recursive:true,force:true});
  }

  const resumed=await createAgyFixture('transient_disconnect_resume');
  try{
   const res=await runAgy(resumed.options);
   expect(res.result).toEqual({ok:true});
   expect(res.session_id).toBe('agy-resume-conv-1');
   const probe=JSON.parse(await readFile(join(resumed.directory,'output','probe.json'),'utf8'));
   expect(probe.resumedConv).toBe('agy-resume-conv-1');
  }finally{
   await rm(resumed.root,{recursive:true,force:true});
  }
 });

 it('parses newline-concatenated multi-turn JSON responses from agy CLI',()=>{
  const multi='{"plan_file":"output/material-plan.json"}\n{"plan_file":"output/material-plan.json"}\n';
  expect(parseAgyJsonResponseText(multi)).toEqual({plan_file:'output/material-plan.json'});
  expect(()=>parseAgyJsonResponseText('not json\nstill not json')).toThrow();
 });

 it('promotes privileged rules across highest (--agent + stale GC) and high (cleanroom AGENTS.md + hooks), while keeping blind eval 0-rule clean',async()=>{
  const root=await mkdtemp(join(tmpdir(),'agy-priv-tier-'));
  try{
   const agentsDir=join(root,'host-agents');
   await mkdir(agentsDir,{recursive:true});
   await writeFile(join(agentsDir,'jack-core.md'),'---\nname: jack-core\n---\nUser main agent');
   await writeFile(join(agentsDir,'ai-distill-run-999999-deadbeef.md'),'stale dead pid agent');

   const skillDir=join(root,'skill-legal');
   await mkdir(skillDir,{recursive:true});
   await writeFile(join(skillDir,'SKILL.md'),'---\nname: legal\ndescription: test\n---\n# 铁律内容\n严禁手填派生格。');

   const fakeAgy=join(root,'fake-agy-tier');
   await writeFile(fakeAgy,`#!${process.execPath}
import {existsSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const args=process.argv.slice(2);
await Bun.stdin.text();
const cwd=process.cwd();
const agentIdx=args.indexOf('--agent');
const agentName=agentIdx>=0?args[agentIdx+1]:null;
const agentsDir=${JSON.stringify(agentsDir)};
const agentBody=agentName&&existsSync(join(agentsDir,agentName+'.md'))?readFileSync(join(agentsDir,agentName+'.md'),'utf8'):null;
const agentsMd=existsSync(join(cwd,'AGENTS.md'))?readFileSync(join(cwd,'AGENTS.md'),'utf8'):null;
const hooksJson=existsSync(join(cwd,'.agents/hooks.json'))?readFileSync(join(cwd,'.agents/hooks.json'),'utf8'):null;
const out={ok:true,agentName,agentBody,agentsMd,hooksJson,agentFiles:readdirSync(agentsDir).sort()};
console.log(JSON.stringify({event:'init',conversation_id:'conv-tier',init:{model:'gemini-4-neon'}}));
console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:'conv-tier',step_index:1,state:'DONE',step_type:'agent_response'}}));
console.log(JSON.stringify({event:'result',result:{conversation_id:'conv-tier',status:'SUCCESS',structured_output:out,response:JSON.stringify(out),usage:{input_tokens:10,output_tokens:5,total_tokens:15}}}));
`);
   await chmod(fakeAgy,0o755);

   const baseOpts:AgyOptions<any>={
    binary:fakeAgy,
    directory:join(root,'t1'),
    workspace_mode:'cleanroom',
    prompt:'执行核查',
    model:'agy:gemini-4-neon',
    reasoning_effort:'high',
    schema:{type:'object'},
    validate:v=>v,
   };
   await mkdir(baseOpts.directory,{recursive:true});

   await mkdir(join(skillDir,'references'),{recursive:true});
   await writeFile(join(skillDir,'references','extra.md'),'attached rule');
   // 1) highest tier: ephemeral --agent created + dead PID GC'd + jack-core preserved + cleaned up in finally
   const highestRes=await runAgy({
    ...baseOpts,
    privilege_tier:'highest',
    developer_instructions:'红队审计边界',
    skill_dirs:[{path:skillDir,name:'legal'}],
    agy_options:{agents_dir:agentsDir,auto_resume:false},
   });
   expect(highestRes.result.agentName).toMatch(/^ai-distill-run-\d+-/);
   expect(highestRes.result.agentBody).toContain('严禁手填派生格');
   expect(highestRes.result.agentBody).toContain('references/extra.md"\nattached rule');
   expect(highestRes.result.agentBody).toContain('红队审计边界');
   expect(highestRes.result.agentBody).toContain('run_command');
   expect(highestRes.result.agentFiles).not.toContain('ai-distill-run-999999-deadbeef.md');
   expect(highestRes.result.agentFiles).toContain('jack-core.md');
   expect(highestRes.result.hooksJson).toBeNull();
   // Ephemeral file must be removed in finally
   expect(await readdir(agentsDir)).toEqual(['jack-core.md']);

   // 2) high tier: no --agent, rules inlined into cleanroom AGENTS.md
   const t2Dir=join(root,'t2');
   await mkdir(t2Dir,{recursive:true});
   const highRes=await runAgy({
    ...baseOpts,
    directory:t2Dir,
    privilege_tier:'high',
    developer_instructions:'二级规则测试',
    skill_dirs:[{path:skillDir,name:'legal'}],
    agy_options:{agents_dir:agentsDir,auto_resume:false},
   });
   expect(highRes.result.agentName).toBeNull();
   expect(highRes.result.agentsMd).toContain('# Privileged Execution Rules');
   expect(highRes.result.agentsMd).toContain('严禁手填派生格');

   // 3) blind eval (system_prompt: '' + no skill_dirs): ZERO --agent, ZERO AGENTS.md rules
   const t3Dir=join(root,'t3');
   await mkdir(t3Dir,{recursive:true});
   const blindRes=await runAgy({
    ...baseOpts,
    directory:t3Dir,
    privilege_tier:'highest',
    developer_instructions:'',
    agy_options:{agents_dir:agentsDir,auto_resume:false},
   });
   expect(blindRes.result.agentName).toBeNull();
   expect(blindRes.result.agentsMd).toBeNull();
   expect(await cleanupStaleEphemeralAgyAgents(agentsDir)).toEqual([]);

   // 4) fresh_authoring with input/project-context/skill/SKILL.md: promotes SKILL.md via --agent with inheritMcp: true & cleans up
   const freshDir=join(root,'fresh-role');
   await mkdir(join(freshDir,'input','project-context','skill'),{recursive:true});
   await writeFile(join(freshDir,'input','project-context','skill','SKILL.md'),'---\nname: ale\ndescription: d\n---\n# 出题最高特权铁律');
   const freshWork=join(root,'fresh-work');
   await mkdir(join(freshWork,'output'),{recursive:true});
   const fakeAgyFresh=join(root,'fake-agy-fresh');
   await writeFile(fakeAgyFresh,`#!${process.execPath}
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const args=process.argv.slice(2);
await Bun.stdin.text();
const agentIdx=args.indexOf('--agent');
const agentName=agentIdx>=0?args[agentIdx+1]:null;
const agentsDir=${JSON.stringify(agentsDir)};
const agentBody=agentName&&existsSync(join(agentsDir,agentName+'.md'))?readFileSync(join(agentsDir,agentName+'.md'),'utf8'):null;
writeFileSync(join(${JSON.stringify(freshDir)},'output','result.json'),JSON.stringify({ok:true,agentName,agentBody}));
console.log(JSON.stringify({event:'init',conversation_id:'conv-fresh-t1',init:{model:'gemini-4-neon'}}));
console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:'conv-fresh-t1',step_index:1,state:'DONE',step_type:'agent_response'}}));
console.log(JSON.stringify({event:'result',result:{conversation_id:'conv-fresh-t1',status:'SUCCESS',response:JSON.stringify({ok:true}),usage:{input_tokens:10,output_tokens:5,total_tokens:15}}}));
`);
   await chmod(fakeAgyFresh,0o755);
   const freshTierRes=await runAgy({
    binary:fakeAgyFresh,
    directory:freshDir,
    execution_profile:'fresh_authoring',
    working_directory:freshWork,
    prompt:'执行出题',
    model:'agy:gemini-4-neon',
    reasoning_effort:'high',
    schema:{type:'object'},
    validate:v=>v as any,
    agy_options:{agents_dir:agentsDir,auto_resume:false},
   });
   expect(freshTierRes.result.agentName).toMatch(/^ai-distill-run-\d+-/);
   expect(freshTierRes.result.agentBody).toContain('inheritMcp: true');
   expect(freshTierRes.result.agentBody).toContain('出题最高特权铁律');
   expect(await readdir(agentsDir)).toEqual(['jack-core.md']);
  }finally{
   await rm(root,{recursive:true,force:true});
  }
 });
});
