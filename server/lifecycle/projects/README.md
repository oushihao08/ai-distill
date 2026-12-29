# 项目独立生命周期注册

`doubao-projection.ts` 给普通及返修法律题提供同一标答分件属性契约，随 `doubaoReferenceVersion` 固定版本。其他项目沿用原契约。

供项目实现维护者使用。本目录是各项目在生命周期模块内的专属注册位置；公共步骤只传项目 key 和上下文，不直接导入某个项目的实现，不判断具体项目名。

| 文件 | 注册与行为 | 调用方 |
| --- | --- | --- |
| `work.ts` | Work 的身份匹配、建题/出题/转换/渲染/交付投影注册，以及原准备/五件套入口 | `../steps.ts`、`../project-delivery.ts` |
| `work-contract.ts` | Work schema、字段类型、同源投影与交付结构要求；原路径保留转出兼容 | Work 注册与既有项目交付代码 |
| `doubao.ts` | `豆包高经济价值`、`豆包高经济价值-返修` 与 `豆包高经济价值-医疗`：保留归档前脚本路径；归档后同步对应期次飞书，检查最终回执。目标仍由飞书模块按主项目分别冻结 | `../project-delivery.ts`、`../publication.ts` |
| `doubao-projection.ts` | 豆包题包与飞书共用的普通数字考点展示。法律主项目及返修 Step 4 Schema 启用轻量 `reference_files`（DOCX 段号索引 + 无样式 XLSX `sheets`，纯文本填 `[]`），与正文绑定同一题目版本，旧题无该字段保持兼容 | `../steps.ts`、[豆包人工修订](../../authoring/README.md#豆包法律的私有标答)、`../../publishing/feishu-verification.ts` |
| `skill-dependency.ts` | Skill Dependency 的逐题 Skill、平台 Metadata/Rubric、依赖检查及核验声明；扩展字段参与版本摘要，沿用通用保存且不增加保存准入 | `../steps.ts` |
| `ale-expert.ts` | `ALE专家出题` 身份识别、一包一题建题限制、步骤 4 隔离整理建议、软件实操与桥接提示词（法律方向按业务分件、从公开依据推导判据，项数按指南下限与实际覆盖确定）及统一归档下载声明 | `../steps.ts` |

## 代码边界

- 本目录维护项目 key、执行点注册、专属回调和调用依赖；不是在公共步骤里搬入新的项目判断。
- 大型专业实现仍复用已有模块。例如 Work 五件套格式保留在仓库 `projects/Work法律全场景/scripts`，飞书协议和回执保留在 `server/publishing/feishu.ts`。本目录负责连接它们，不复制它们。
- 公共步骤保留任务领取、通用输入、取消、数据库写回、通用版本绑定和失败结算。默认脚本适配保留在 `lifecycle/project-delivery.ts`；它不包含某个项目的业务规则。
- Work 出题计划从 `../default-authoring-plan.ts` 取得默认值后仅覆盖项目差异；判据格式化共用 `../default-projection.ts`，`projectRule` 保留原导出名，不维护第二份文案。
- 交付 key 来自主项目 `parent_name`；其他入口经 `resolveStepProjectKey` 兼容已有身份，规则由项目自己注册。期次 `project_id` 用于配置及身份查找，不能拿期次名称当项目 key。飞书仍独立验证固定主项目资格，key 不是授权凭证。

## 增加或修改项目

1. 在本目录新增一个项目文件，导出该项目的注册函数，注册 key 必须精确且唯一。
2. 纯策略在 `../steps.ts` 显式调用注册函数，外部交付在对应生命周期入口装配。项目文件仅 type-import 入口上下文，避免运行时循环依赖。无动态目录扫描。
3. 把专属行为放进注册的实现，公共步骤只调用 `projectStepPolicies.<执行点>.execute(resolveStepProjectKey(identity),input)` 或统一交付入口。新的步骤执行点可以实例化同一 `ProjectImplementations`，不需要改注册器枚举。
4. 编写项目隔离、顺序、失败和默认回退测试，再更新本表及该业务模块 README。

实际注册入口：Work 使用 `registerWorkSteps(registries,keys)` 和 `registerWorkDelivery()`；豆包使用 `registerDoubaoDelivery()`、`registerDoubaoPublication()`。纯策略入口统一为 `projectStepPolicies.<执行点>.execute(key,input)`；外部实现统一通过 `executeProjectDelivery()` 与 `completeProjectPublication()` 等待。

回调有依赖时必须写在一个实现中逐个 `await`，不能并行派发。项目必需实现出错向步骤传播；可选通知才使用 `LifecycleRegistry`。注册表没有自动重试和持久检查点：项目外部副作用复用现有检查点/回执，失败后按实际状态恢复。

## 状态与恢复

Work 必需交付失败时不写本地归档成功。豆包飞书要求先有本地归档，飞书失败保留该归档及独立回执，报告交付未完成、不发完整交付成功事件；显式飞书补传只补上传，不重新出题或归档。远端删除、正在同步、未启用和失败回执均不能当作本次上传成功。

测试采用 SQL、交付器及飞书替身，可验证分派和顺序；不等于真实平台验收。代码变更不自动重启服务或修改现有业务数据。

## 注册规则与维护清单

豆包沿用通用出题执行队列，通过 `registerDoubaoProjections()` 为豆包高经济价值及返修关闭历史整理建议，定制阅读稿考点编号及新题能力 schema；能力 schema 是同步纯策略，不访问数据库或发请求。需要新增项目事件时，在项目独立文件中导出注册函数，由 `lifecycle/index` 装配到公共 `LifecycleRegistry`；订阅填写 `project_key`，不用每期复制代码。

修改时核对：匹配条件、输入白名单、返回值、执行顺序、失败时机及历史输入摘要。纯策略不能访问数据库或发网络请求，必须同步返回；外部动作须逐个 `await` 并复用原检查点/回执。不把专业准入偷偷放进出题返回后的策略。类型上的 `work_legal_v1` 仍是历史数据协议，不是公共步骤中的项目分支。

新旧注册须有普通项目、豆包、旧 Work、新 Work 的隔离和回退用例。基线在 `../fixtures/flow-baseline.json`，由合成输入采集，不可为让测试通过直接重生成；行为变化必须另行明确授权。该基线不包含用户题目、凭证或业务数据库数据。

`doubao-materials.ts` 为纯材料布局注册，独立于飞书模块，由 `../material-docx.ts` 装配；默认项目及豆包高经济价值逐文书输出，仅旧名豆包高经保留历史合并兼容。新材料库选用材料快照由导出器强制逐文书，优先于项目布局；Work 无需注册重复默认值。来源顺序与文书边界见 [材料DOCX说明](../../materials/README.md#材料docx布局与来源顺序)。

豆包出题的工具需求不以本机开关或已登记工具目录为上限；schema 保留 `tools` 字符串列表，`registered_tool_names` 只帮助映射现有名称。
