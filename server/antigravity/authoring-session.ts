/**
 * 普通出题的 AGY 原生会话。Goal 按 print 协议收口；Fork 用独立 ACP 子进程，
 * 只允许分叉本次新建的父会话，将可见答复与回执交回 runAgy，不负责题包入库。
 */
import {runForkAuthoring} from '../agent/authoring-session';
import {withSessionRpc} from '../agent/session-rpc';
import type {AgyStreamSessionState} from './client';

export function assertAgyGoalCompleted(code:number|null,state:AgyStreamSessionState):void{
 const result=state.completed_result;
 // GOAL_COMPLETE 是 AGY 目标终止协议标记。单独的 SUCCESS 仅能证明本轮正常结束。
 if(code!==0||state.failed_event||state.malformed_event||!state.session_id||result?.status!=='SUCCESS'||
    typeof result.response!=='string'||!result.response.trimEnd().endsWith('<!-- GOAL_COMPLETE -->')){
  throw Object.assign(new Error('Antigravity 未确认目标完成'),{reason_code:'agy_goal_incomplete'});
 }
}

interface AgyForkOptions {
 binary:string;
 args:string[];
 cwd:string;
 env:NodeJS.ProcessEnv;
 signal?:AbortSignal;
 onProcess?:(pid:number|null)=>void;
 onKillCleanup?:()=>void;
 model:string;
 effort:string;
 objective:string;
 record:(event:object)=>Promise<void>;
}

export async function runAgyFork(options:AgyForkOptions){
 let activeId='';
 let response='';
 let turns=0;
 let tools=0;
 const usage:Record<string,number>={};
 // ACP 将输入和缓存分别计数；转为与 AGY print 相同的原始回执字段。
 const usageFields:Record<string,string>={
  inputTokens:'input_tokens',outputTokens:'output_tokens',cachedReadTokens:'cache_read_tokens',
  cachedWriteTokens:'cache_write_tokens',thoughtTokens:'thinking_tokens',totalTokens:'total_tokens',
 };
 return withSessionRpc({
  ...options,
  onNotification(method,params){
   if(method!=='session/update'||!activeId||params.sessionId!==activeId)return;
   const update=params.update;
   if(update?.sessionUpdate==='agent_message_chunk'&&update.content?.type==='text'){
    response+=update.content.text;
   }else if(update?.sessionUpdate==='tool_call'){
    tools++;
   }
  },
 },async rpc=>{
  const init=await rpc.call('initialize',{
   protocolVersion:1,clientCapabilities:{},clientInfo:{name:'ai-distill',version:'1'},
  });
  const features=init?.agentCapabilities?.sessionCapabilities;
  if(init?.protocolVersion!==1||!features?.fork||!features?.close){
   throw new Error('Antigravity ACP 缺少分支或关闭能力');
  }
  const workspace={cwd:options.cwd,mcpServers:[]};
  const open=async(parentId?:string):Promise<string>=>{
   const session=parentId
    ?await rpc.call('session/fork',{...workspace,sessionId:parentId})
    :await rpc.call('session/new',workspace);
   const sessionId=session?.sessionId;
   if(typeof sessionId!=='string'||!sessionId||sessionId===parentId)throw new Error('Antigravity ACP 会话身份无效');
   await options.record({type:parentId?'distill.session_fork':'distill.session_start',session_id:sessionId,parent_id:parentId});
   if(!session.models?.availableModels?.some((m:{modelId:string})=>m.modelId===options.model)){
    throw new Error('Antigravity ACP 无可用的指定模型');
   }
   await rpc.call('session/set_model',{sessionId,modelId:options.model});
   const configured=await rpc.call('session/set_config_option',{sessionId,configId:'thought_level',value:options.effort});
   const current=(id:string)=>configured?.configOptions?.find((c:{id:string})=>c.id===id)?.currentValue;
   const model=current('model');
   if(current('thought_level')!==options.effort||!(model===options.model||model+'-'+options.effort===options.model)){
    throw new Error('Antigravity ACP 返回的模型或推理档位不一致');
   }
   return sessionId;
  };
  const parentId=await open();
  const turn=async(sessionId:string,text:string):Promise<string>=>{
   activeId=sessionId;
   response='';
   const result=await rpc.call('session/prompt',{sessionId,prompt:[{type:'text',text}]});
   activeId='';
   const turnUsage=result?._meta?.antigravity?.turnUsage??result?.usage;
   if(turnUsage){
    for(const [key,value] of Object.entries(turnUsage)){
     const field=usageFields[key];
     if(field&&typeof value==='number')usage[field]=(usage[field]??0)+value;
    }
   }
   await options.record({
    type:'distill.acp_turn',session_id:sessionId,stop_reason:result?.stopReason,
    model:options.model,effort:options.effort,usage:turnUsage,
   });
   if(result?.stopReason!=='end_turn')throw new Error('Antigravity ACP 轮次未正常结束');
   turns++;
   if(sessionId!==parentId)await rpc.call('session/close',{sessionId});
   return response;
  };
  await runForkAuthoring(parentId,turn,open,options.objective);
  await rpc.call('session/close',{sessionId:parentId});
  return {parentId,response,turns,tools,usage:Object.keys(usage).length?usage:null};
 });
}
