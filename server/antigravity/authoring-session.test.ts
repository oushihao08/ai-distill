/**
 * AGY 出题协议回归。以本地临时进程模拟 print/ACP 传输，只核对输入、会话身份、
 * 终态与落盘契约，不调用计费服务，不评判模型内容。
 */
import {expect,it} from 'bun:test';
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runAgy} from './client';

async function runFixture(mode:'goal'|'fork',failure=''){
 const root=await mkdtemp(join(tmpdir(),'agy-author-session-'));
 const agents=join(root,'agents');
 const skill=join(root,'input','project-context','skill');
 const objective='---\nname: example\n---\n任务原文\n';
 try{
  await mkdir(skill,{recursive:true});
  await writeFile(join(skill,'SKILL.md'),objective);
  await writeFile(join(skill,'asset.txt'),'reference');
  const binary=join(root,'fake-agy.mjs');
  await writeFile(binary,`#!${process.execPath}
import {createInterface} from 'node:readline';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const failure=${JSON.stringify(failure)};
const agents=${JSON.stringify(agents)};
const args=process.argv.slice(2);
const agent=args[args.indexOf('--agent')+1];
const role=readFileSync(join(agents,agent+'.md'),'utf8');
const send=event=>console.log(JSON.stringify(event));
const save=payload=>writeFileSync('output/result.json',JSON.stringify({...payload,args,role}));
const history=[];
const commands=[];
for await(const line of createInterface({input:process.stdin})){
 const {id,method,params,message}=JSON.parse(line);
 if(args[0]!=='acp'){
  save({prompt:message.content});
  send({event:'init',conversation_id:'test-goal',init:{model:'gemini-4-neon-medium'}});
  send({event:'result',result:{conversation_id:'test-goal',status:'SUCCESS',response:failure?'incomplete':'<!-- GOAL_COMPLETE -->'}});
  break;
 }
 let result={};
 commands.push([method,params.sessionId]);
 if(method==='initialize')result={protocolVersion:1,agentCapabilities:{sessionCapabilities:{fork:{},close:{}}}};
 if(method==='session/new'||method==='session/fork'){
  result={sessionId:method==='session/new'||failure==='alias'?'root':'branch',models:{availableModels:[{modelId:'gemini-4-neon-medium'}]}};
 }
 if(method==='session/set_config_option')result={configOptions:[
  {id:'model',currentValue:'gemini-4-neon'},{id:'thought_level',currentValue:failure==='wrong-effort'?'high':params.value}
 ]};
 if(method==='session/prompt'){
  history.push([params.sessionId,params.prompt[0].text]);
  if(history.length===4)save({history,commands});
  send({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:params.sessionId}}}});
  result={stopReason:failure==='cancelled'?'cancelled':'end_turn',_meta:{antigravity:{turnUsage:{inputTokens:1,cachedReadTokens:2,outputTokens:3,thoughtTokens:1,totalTokens:6}}}};
 }
 send({jsonrpc:'2.0',id,result});
}
`,{mode:0o700});
  const result=await runAgy({
   binary,directory:root,working_directory:root,execution_profile:'fresh_authoring',
   model:'agy:gemini-4-neon',reasoning_effort:'medium',prompt:'delivery-location',
   authoring_session:{mode,objective},agy_options:{agents_dir:agents},schema:{type:'object'},validate:value=>value as any,
  });
  const events=await readFile(result.events_path,'utf8');
  return {result,objective,events};
 }finally{
  try{expect(await readdir(agents)).toEqual([]);}
  finally{await rm(root,{recursive:true,force:true});}
 }
}

it('delivers the exact frozen Goal via slash command and binds paths in an ephemeral role',async()=>{
 const {result,objective,events}=await runFixture('goal');
 expect(result.result.prompt).toBe('/goal '+objective);
 expect(result.result.args).not.toContain('--disable-slash-commands');
 expect(result.result.role).toContain('delivery-location');
 expect(result.result.role).toContain('reference');
 expect(result.session_id).toBe('test-goal');
 expect(events).toContain('distill.goal_completed');
});

it('never recovers a valid file when the Goal completion receipt is absent',async()=>{
 await expect(runFixture('goal','missing')).rejects.toThrow('未确认目标完成');
});

it('branches the current ACP session and collects only the parent result',async()=>{
 const {result,objective,events}=await runFixture('fork');
 expect(result.result.args[0]).toBe('acp');
 expect(result.result.commands).toContainEqual(['session/fork','root']);
 expect(result.result.commands).toContainEqual(['session/close','branch']);
 expect(result.result.history.map(([id]:string[])=>id)).toEqual(['root','branch','root','root']);
 expect(result.result.history[3][1]).toContain('"branch"');
 expect(result.result.history[3][1].endsWith(objective)).toBe(true);
 expect(result.session_id).toBe('root');
 expect(result.telemetry?.model_turns).toBe(4);
 expect(result.telemetry?.input_tokens).toBe(12);
 expect(result.telemetry?.uncached_input_tokens).toBe(4);
 expect(result.telemetry?.cached_input_tokens).toBe(8);
 expect(result.telemetry?.output_tokens).toBe(12);
 expect(result.telemetry?.reasoning_output_tokens).toBe(4);
 expect(events).toContain('distill.session_fork');
});

it('fails closed on rejected, mismatched or incomplete ACP sessions',async()=>{
 await expect(runFixture('fork','alias')).rejects.toThrow('身份无效');
 await expect(runFixture('fork','wrong-effort')).rejects.toThrow('推理档位不一致');
 await expect(runFixture('fork','cancelled')).rejects.toThrow('轮次未正常结束');
});
