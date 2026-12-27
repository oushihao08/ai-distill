/**
 * Worker 单次出题使用的 JSON-RPC 行协议。每次启动独占 stdio 子进程，
 * 只接收本次响应和通知，取消时连同工具子进程一起退出。环境由各驱动净化。
 */
import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';

export interface SessionRpc {
 call(method:string,params:unknown):Promise<any>;
 notify(method:string,params?:unknown):void;
}

interface SessionOptions {
 binary:string;
 args:string[];
 cwd:string;
 env:NodeJS.ProcessEnv;
 signal?:AbortSignal;
 onProcess?:(pid:number|null)=>void;
 onKillCleanup?:()=>void;
 onNotification:(method:string,params:any)=>void|Promise<void>;
}

export async function withSessionRpc<T>(options:SessionOptions,work:(rpc:SessionRpc)=>Promise<T>):Promise<T>{
 options.signal?.throwIfAborted();
 const detached=process.platform!=='win32';
 const child=spawn(options.binary,options.args,{cwd:options.cwd,env:options.env,detached,stdio:'pipe'});
 const pending=new Map<number,{method:string;resolve:(value:any)=>void;reject:(error:Error)=>void}>();
 const closed=new Promise<void>(resolve=>child.once('close',()=>resolve()));
 let rejectSession!:(error:Error)=>void;
 const failure=new Promise<never>((_,reject)=>{rejectSession=reject;});
 let finished=false;
 let sequence=0;
 const fail=(error:Error)=>{
  if(!finished)rejectSession(error);
 };
 const abort=()=>fail(new Error('作者会话已取消'));
 child.once('error',()=>fail(new Error('作者协议进程启动失败')));
 child.once('exit',code=>fail(new Error('作者协议进程意外退出，退出码 '+String(code))));
 child.stdin.on('error',()=>fail(new Error('作者协议输入流中断')));
 child.stdout.on('error',()=>fail(new Error('作者协议输出流中断')));
 // 不把协议端可能夹带案件原文或凭证的 stderr、错误消息写到业务日志。
 child.stderr.on('error',()=>fail(new Error('作者协议诊断流中断')));
 child.stderr.resume();
 const send=(data:object)=>{
  if(finished||!child.stdin.writable)throw new Error('作者会话已关闭');
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n');
 };
 const rpc:SessionRpc={
  call(method,params){
   const id=++sequence;
   return new Promise((resolve,reject)=>{
    pending.set(id,{method,resolve,reject});
    send({id,method,params});
   });
  },
  notify(method,params){send({method,params});},
 };
 function receive(line:string){
  if(!line.trim())return;
  const msg=JSON.parse(line);
  if(typeof msg.method==='string'){
   if(msg.id!=null){
    // 不同协议端的权限请求不能互认，也不代用户批准。
    send({id:msg.id,error:{code:-32601,message:'Unsupported client request'}});
    return;
   }
   Promise.resolve(options.onNotification(msg.method,msg.params??{})).catch(fail);
   return;
  }
  const request=pending.get(msg.id);
  if(!request)return;
  pending.delete(msg.id);
  if(msg.error){
   const code=Number.isInteger(msg.error.code)?msg.error.code:'unknown';
   request.reject(new Error(request.method+' 调用失败 ('+code+')'));
  }else if(Object.hasOwn(msg,'result'))request.resolve(msg.result);
  else request.reject(new Error(request.method+' 缺少 result'));
 }
 let buffer='';
 const decoder=new StringDecoder('utf8');
 child.stdout.on('data',(chunk:Buffer)=>{
  try{
   buffer+=decoder.write(chunk);
   const lines=buffer.split('\n');
   buffer=lines.pop()!;
   if(buffer.length>64*1024*1024)throw new Error('作者协议帧超限');
   for(const line of lines)receive(line);
  }catch{
   fail(new Error('作者协议响应格式无效'));
  }
 });
 child.stdout.once('end',()=>fail(new Error('作者协议在完成前断开')));
 options.signal?.addEventListener('abort',abort,{once:true});
 let success=false;
 try{
  if(child.pid)options.onProcess?.(child.pid);
  options.signal?.throwIfAborted();
  const value=await Promise.race([failure,work(rpc)]);
  success=true;
  return value;
 }finally{
  finished=true;
  options.signal?.removeEventListener('abort',abort);
  for(const request of pending.values())request.reject(new Error('作者会话已关闭'));
  pending.clear();
  child.stdin.end();
  if(child.pid&&child.exitCode===null&&child.signalCode===null){
   try{
    if(detached)process.kill(-child.pid,'SIGKILL');
    else child.kill('SIGKILL');
   }catch{child.kill('SIGKILL');}
  }
  await closed;
  options.onProcess?.(null);
  if(!success)options.onKillCleanup?.();
 }
}
