<!-- 文件职责：总览 LegalWorld - Litigation Bench（V1.0）项目定位、核心指标、目录索引、工作台标识与端到端 CLI 流程。 -->
# LegalWorld - Litigation Bench（V1.0）

本项目面向 **LegalWorld - Litigation Bench（V1.0）中国法诉讼持续工作流评测**（首期 20 题试点），按仓库 [`server/project-cage/`](../../server/project-cage/README.md) 三大标准插座完整入笼，产出官方规范定义的 `case_LXX/` 7 组件任务包及工作台标准 `delivery-package.json` 下载回执。

参考 [`projects/豆包高经济价值/skill/`](../豆包高经济价值/skill/SKILL.md)（`2026.12.26.55.1`）的**三层正交架构**设计本项目的出题 Skill，将单轮高难度法律实务建模升级为**多时点状态演进、混合事件调度、三层 8 工具协同与持久化 Workspace 修订**任务包建构规范。

## 1. 工作台标识（创建后回填）

| 维度 | 当前值 |
| --- | --- |
| 工作台主项目（`parent_name`） | `LegalWorld` |
| 工作台项目组 UUID | `394b5fe7-5da4-483b-bf2b-a68d845296fb` |
| 工作台一期项目 UUID | `8d45d184-c4aa-4b62-be32-0fb51b1ea5fc`（`LegalWorld - 第一期`） |
| 规则工作区 / 共享 Skill | `projects/LegalWorld` / `projects/LegalWorld/skill` |
| `solution_anchors` | 默认启用（`true`） |

## 2. 官方 V1.0 核心规格速览

完整原文提取见 [`materials/LegalWorld官方要求.md`](materials/LegalWorld官方要求.md)。

| 维度 | 规范要点 |
| --- | --- |
| **首期布局（20 题试点）** | 通用民事及商事诉讼 8 / 行政诉讼 4 / 刑事诉讼 4 / 诉前咨询及附加程序 4（附加程序宜作为跨领域标签嵌入主案） |
| **三种长时点模式** | `Type A` 单案纵深型（8）/ `Type B` 周期重复型（6）/ `Type C` 混合交叉型（6） |
| **7 组件任务包** | `01 Blueprint`、`02 Workspace`（5 类材料 + 5 项时间权限元数据）、`03 Instruction`（分时点 `day_XX.md`）、`04 Tool Specification`、`05 Checkpoints`、`06 Reference Completion`、`07 Rubrics` + `events/timeline.yaml` + `evaluation/manifest.yaml` |
| **4 种事件机制** | 定时释放（`scheduled_release`）、条件触发（`conditional_trigger`）、决策分支（`decision_branch`）、外部干扰（`external_disruption`）——采用固定关键事件 + 条件触发分支混合调度 |
| **3 层 8 类工具** | `deterministic` / `simulated_external` / `controlled_execution`；覆盖 DMS、Email、Legal Research、Court Portal Simulator、Python/Spreadsheet、Document Editor、Calendar/Task Manager、Secure Evidence Viewer |
| **7 维度建议权重** | 指令遵循 10% / 法律专业性与交付质量 25% / 证据分析与跨文件一致性 15% / 长期记忆与状态管理 15% / 主动规划与交互 15% / 工具使用与 Sandbox 执行 10% / 文书规范与可追溯性 10%（合计 100%） |
| **实验条件与 7 指标** | `Persistent Memory` vs `Full History Baseline` 双条件；报告 End-to-End Completion、Checkpoint Pass、State Consistency、Proactive Action Recall、Revision Accuracy、Tool Execution Success、Critical Failure Rate |

## 3. 目录导航

| 路径 | 职责与边界 |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | 项目协作规则、受保护哈希子树禁令、双契约与验收边界 |
| [`materials/LegalWorld官方要求.md`](materials/LegalWorld官方要求.md) | V1.0 官方需求 100% 无损提取稿 + 试点待校准项备忘（受保护目录，禁放 `README.md`） |
| [`skill/SKILL.md`](skill/SKILL.md) | 三层正交架构出题总控入口（`legalworld-litigation-task`，受保护目录，禁放 `README.md`） |
| [`skill/DESIGN.md`](skill/DESIGN.md) | 跨时点动态诉讼任务设计总则（主辅剥离、状态接续与伪长时点拦截） |
| [`skill/MAP.md`](skill/MAP.md) | 三层正交认知地图与卡点快速跳转表 |
| `skill/references/` | 层二方向激活（`出题前提问与方向反思.md`）、层三独立质检（`出题后质检与一次直改.md`）、层一 6 册手册 |
| `skill/assets/` | JSON/YAML 契约模版（`题目模版.md`）、`day_00` 与后续时点表达组合库（`书面表达组合库.txt`）、`memo_path.py` |
| [`scripts/README.md`](scripts/README.md) | 确定性契约校验、7 组件物化打包、草稿检查 CLI、第 8 步归档与单元测试说明 |

## 4. 端到端 CLI 流水线

```bash
# 1. 材料入库并挂载进 LegalWorld - 第一期（或用 direct-question 直通本地原件）
bun run ai-distill project materials onboard \
  --project <PROJECT_UUID> \
  --package <PACKAGE_UUID> \
  --request-key <IDEMPOTENT_UUID> --json

# 2. 派发步骤 4（自动加载 projects/LegalWorld/skill 与 solution_anchors）
bun run ai-distill step dispatch author_question \
  --project <PROJECT_UUID> \
  --ids <WORKFLOW_UUID> --json
bun run ai-distill attempt wait --ids <ATTEMPT_UUID> --timeout 1h --json

# 3. 本地只读检查草稿契约（可选）
bun projects/LegalWorld/scripts/check-author-draft.ts --draft /abs/path/output/result.json --json

# 4. 派发步骤 8 确定性物化验收与归档，并下载标准任务包 ZIP
bun run ai-distill step dispatch publish_export \
  --project <PROJECT_UUID> \
  --ids <WORKFLOW_UUID> --json
bun run ai-distill attempt wait --ids <ARCHIVE_ATTEMPT_UUID> --timeout 10m --json
bun run ai-distill workflow delivery-package download \
  --workflow <WORKFLOW_UUID> --out /abs/path/<CASE_ID>.zip --json
```

## 5. 已实现与外部边界

- **本地已实现**：官方要求提取稿、三层正交出题 Skill、确定性 Schema/枚举/权重/元数据校验器、官方目录树 `case_LXX/` 物化与 ZIP 打包、第 8 步归档回执 `delivery-package.json` 及单元测试。
- **待外部补充/试跑校准**：钉钉附件《`china_patent_litigation_demo.html`》尚未归档进本仓；外部 `Tool Runtime`（Mock Email / Court Portal Simulator / Secure Evidence Viewer）、虚拟时钟调度引擎及 `Persistent Memory` vs `Full History Baseline` 实跑校准需由后续工程或项目方配合完成。
