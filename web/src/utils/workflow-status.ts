/**
 * 职责：将服务端步骤状态、就绪判断及可选的尝试明细转换为工作台表格状态文字。
 * 公开入口：workflowStepDisplay() 供项目材料包表、题目表和材料包详情复用；列表可用步骤活动标记显示排队，不根据历史 waiting 尝试推断排队。
 */
import type {Attempt,Step} from '../types/api';

export interface BatchStepResult {workflow_id:string;status:string;reused?:boolean;attempt_id?:string;attempt_ids?:string[];reason?:string}

export function batchStepIssue(item:BatchStepResult):string|null{
 if(['failed','not_found','not_ready','capacity_exceeded'].includes(item.status))return item.reason??'未执行，请查看任务记录';
 return null;
}

export interface WorkflowStatusView {steps:Step[];attempts?:Attempt[]}
export interface StepDisplay{label:string;color:string;reason:string;finishedAt:string|null}

export function workflowStepDisplay(view:WorkflowStatusView|undefined,ordinal:number):StepDisplay{
 if(!view)return{label:'读取中',color:'secondary',reason:'正在读取步骤状态',finishedAt:null};
 const step=view.steps.find(item=>item.ordinal===ordinal);
 if(!step)return{label:'未进入',color:'secondary',reason:'本工作流没有此步骤',finishedAt:null};
 const executions=step.executions;
 if(executions&&executions.length===0&&step.status==='running')return{label:'共享状态待核实',color:'warning',reason:'没有对应的活动尝试；本机不按共享running记录宣称正在执行',finishedAt:step.finished_at};
 if(executions?.length){
  const local=executions.filter(task=>task.scope==='local');
  const running=local.filter(task=>task.state==='running'&&task.active).length,queued=local.filter(task=>task.state==='queued'&&task.active).length;
  const other=executions.filter(task=>task.scope==='other_executor').length;
  const label=running||queued?[running?`本机执行中 ${running}`:'',queued?`排队 ${queued}`:'',other?`其他执行端 ${other}`:''].filter(Boolean).join(' · '):executions.map(task=>task.label).filter((label,index,all)=>all.indexOf(label)===index).join('；');
  return{label,color:running?'primary':queued||other?'secondary':'warning',reason:executions.map(task=>task.label).join('；'),finishedAt:step.finished_at};
 }
 const attempts=view.attempts?.filter(item=>item.ordinal===ordinal||(ordinal===1&&item.ordinal===2))??[];
 const active=attempts.find(item=>item.status==='running')??attempts.find(item=>item.status==='waiting');
 if(active?.status==='running'||step.status==='running')return{label:'执行中',color:'primary',reason:'任务正在执行',finishedAt:step.finished_at};
 if(active?.status==='waiting'||(!view.attempts&&step.active&&step.status==='waiting'))return{label:'排队',color:'primary',reason:'任务已提交，等待领取',finishedAt:step.finished_at};
 if(step.status==='failed')return{label:'失败',color:'error',reason:step.error??'请查看执行记录',finishedAt:step.finished_at};
 if(step.status==='skipped')return{label:'跳过',color:'secondary',reason:step.error??'',finishedAt:step.finished_at};
 if(ordinal!==4&&step.status==='succeeded'&&step.ready)return{label:'就绪',color:'primary',reason:'当前版本允许重新执行',finishedAt:step.finished_at};
 if(step.status==='succeeded')return{label:'成功',color:'success',reason:'',finishedAt:step.finished_at};
 return step.ready?{label:'就绪',color:'primary',reason:'可执行',finishedAt:step.finished_at}:{label:'等待',color:'secondary',reason:step.ready_reason??'等待前置步骤',finishedAt:step.finished_at};
}
