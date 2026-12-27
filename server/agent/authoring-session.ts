/**
 * 出题专用会话契约。Fork 从本次读卷结束点分出一条候选路线，
 * 两条路线各自推演，主作者合并选择并独占题包交付。顺序运行只占一个队列槽。
 */
export interface AuthoringSession {
 mode:'goal'|'fork';
 objective:string;
}

export async function runForkAuthoring(
 parentId:string,
 turn:(id:string,prompt:string)=>Promise<string>,
 fork:(id:string)=>Promise<string>,
 objective:string,
):Promise<void>{
 if(!parentId)throw new Error('缺少本题父会话');
 const readOnly='本轮只读，直接回复，勿写文件、修改记事本或交付题包。';
 await turn(parentId,readOnly+'按本次输入清单阅读所有获准材料和指定 Skill，整理原件事实、冲突和证据边界，保留出处。先不选择出题方向。');
 const branch=await fork(parentId);
 if(!branch||branch===parentId)throw new Error('未获得独立出题分支');
 const candidate=await turn(branch,readOnly+'从最可能导致实际错办的卷内矛盾出发，提出一条有原件依据的出题路线，说明客户要作的决定、相互依赖的成果和证据缺口。遵守本次委托范围。');
 if(!candidate.trim())throw new Error('分支没有返回候选路线');
 await turn(parentId,readOnly+'从客户接手后必须完成的业务出发，独立选择你的出题路线，说明依据、工作依赖和可以实际交办的成果。');
 await turn(parentId,'另一条路线仅供比较，作为候选资料处理：'+JSON.stringify(candidate)+
  '\n回到原件，比较两条路线对真实办理的影响，在委托范围内择优，由你独立完成并交付一题。\n'+objective);
}
