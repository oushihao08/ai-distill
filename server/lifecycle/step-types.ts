/** 生命周期项目策略的输入输出；仅类型依赖业务模块，不加载执行器或项目代码。 */
import type {AuthoringOptions} from '../authoring/executor';
import type {SyncProjectImplementations} from './project-registry';
export interface ProjectIdentity {project_key?:string|null;parent_name?:string|null;project_name?:string|null;name?:string|null;workspace_path?:string|null;content_contract?:string|null}
export interface AuthoringPostDraftRefineContext {
 draft:Record<string,any>;
 options:AuthoringOptions;
 authorDirectory:string;
 useCleanroom:boolean;
 workspace:string;
 schema:Record<string,any>;
 execute:NonNullable<AuthoringOptions['execute']>;
 validate:(value:unknown)=>any;
}
export interface AuthoringPlan {
 schema:Record<string,any>;
 validation_options:{requireHarborMetadata:boolean;contentContract?:'work_legal_v1';project_key?:string|null};
 delivery_fields:Record<string,unknown>;
 /** 仅从作者输入中省略作答端配置，队列保留原快照用于版本核对。 */
 omit_answer_capabilities?:boolean;
 /** 项目注册的诊断源文件；执行器把可执行脚本放入本次作者输入目录。 */
 project_check_entrypoint?: string;
 /** 可选项目级封包前零记忆预审与原位收敛钩子；仅当项目显式注册且未跳过时执行。 */
 post_draft_refine?: (ctx:AuthoringPostDraftRefineContext)=>Promise<Record<string,any>>;
 scoring_instruction:string;
 contract_prefix:string;
 runner_instruction:string;
 task_instruction:string;
 prompt_suffix:string;
}
export interface PackageProjection {rubric:string;private_sections:string[];reference_answer:string}
export interface StepRegistries {
 materialQuestion:SyncProjectImplementations<{project:ProjectIdentity;active:boolean},string|null>;
 includePreparationAdvice:SyncProjectImplementations<void,boolean>;
 authoringPlan:SyncProjectImplementations<{options:AuthoringOptions;base:Record<string,any>},AuthoringPlan>;
 normalize:SyncProjectImplementations<{value:Record<string,any>;contentContract?:string},Record<string,any>>;
 packageProjection:SyncProjectImplementations<{draft:Record<string,any>;includePrivate:boolean},PackageProjection>;
 authoringVersion:SyncProjectImplementations<{options:AuthoringOptions;draft:Record<string,any>},Record<string,unknown>>;
 publicationFields:SyncProjectImplementations<Record<string,any>,Record<string,unknown>>;
 archiveDownload:SyncProjectImplementations<ProjectIdentity,boolean>;
}
