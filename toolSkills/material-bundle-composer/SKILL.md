---
name: material-bundle-composer
description: 当单份材料包体量或复杂度不足以支撑目标项目门槛（如初牛 L4 的 256K 上下文与 30 轮长程要求、ALE 多跳核查），需要判断能否及如何将多份独立材料组合出题、设计真实上层统筹业务场景与跨包联动约束，并通过系统一等公民【材料包组合】（library_bundles）或原件直通建题时使用。
---

# 多材料包组合立意与【材料包组合】建题规范（`material-bundle-composer`）

解决“单个材料包太薄不够出高难长程题时，如何用系统一等公民**【材料包组合】（`library_bundles`）**把多个原本互不相干的独立材料包合法组合成一道真实业务大题，同时不物理拼接污染原单包、锁定全部成员永久占用、并在出题时强制让作者 Agent 围绕组合语义设计任务”。

<context_hierarchy>
条件优先级：用户当前指令 > 目标主项目规则（`projects/<项目>/AGENTS.md` 与 `SKILL.md`） > 项目加载准入策略（`material_load_policy`） > 本 Skill 固定边界 > 候选材料真实内容
</context_hierarchy>

---

## 一、五条固定红线（`<fixed_boundaries>`）

<fixed_boundaries>
  <rule id="project_load_policy">
    先核对目标期次的 `material_load_policy`（`GET /api/projects/:id/material-load-policy` 或 CLI `project materials policy --project UUID`）：
    - `Work法律全场景` 与 `ALE专家出题` 默认 `allow_bundle: false`（固定 1 包 1 题，禁止组合）；
    - `豆包高经济价值` 默认 `effective_required_stage: 'prepared'`（要求提取+脱敏+整理全完成）且默认 `allow_bundle: false`；
    - `初牛`、`ALE` 默认 `allow_bundle: true`（`aliases` 下要求 `redacted`，`original` 下要求 `extracted`）。
  </rule>
  <rule id="no_physical_concatenation">
    **不物理拼接合并底层单包**：优先使用系统原生【材料包组合】（`library_bundles`）引用 2–12 个独立单包版本；建题冻结为 `snapshot_manifest.version = 4`，向作者、被测模型与 Project Cage（`初牛`/`ALE`）投射独立的 `附件1..附件K`（对应 `附件1.docx .. 附件K.docx`），保留真实多卷案卷形态。
  </rule>
  <rule id="external_link_only">
    **材料里各过各的，题面算总账时绑死**：严禁修改或捏造跨包人物亲属、股权代持、母子公司或同一底层合同关系。跨包联系**只能**通过上层统筹岗位（`blueprint.unifying_role`）与共享决策约束（`blueprint.shared_constraint`）建立。
  </rule>
  <rule id="alias_override_without_summarization">
    **只做冲突换名，严禁缩写正文**：本系统 `aliases` 为保姓同音换字，跨包偶发重名或重遮盖尾号（如两包都有 `**38号`）时，仅在组合包的 `alias_overrides` 声明 `{ member_position, before, after }`——建题时由服务端纯函数同步更新块结构、页正文、分册标题与 `hidden_texts`，**0 字节损毁原包数据、0 缩写损耗 Token**。
  </rule>
  <rule id="member_permanent_use_and_one_way_isolation">
    - 加载组合包到某期次会自动按 `package_id ASC` 锁死**全部成员单包**在该主项目的 `project_material_uses` 永久占用，严禁拿同主项目其他期次已占用的老包混拼；
    - Step 4 出题沙盒会自动收到 `input/material-bundle.json` 与 `<材料包组合出题契约>`，但“材料包组合 / 组合材料包 / 跨包联动 / material-bundle”等内部词**严禁**写入公开 `question` / `instruction.md`、`task_name` 或交付文件名（接收器硬拦截）。
  </rule>
</fixed_boundaries>

---

## 二、内置参考模板与自由探索空间（不锁死固定套路）

可通过 `bun run ai-distill library bundle templates --json` 读取内置参考模板；`template_key` 与 `blueprint` 均为开放结构，鼓励 Agent 结合材料真实行业自由探索：

| `template_key` | 上层统筹原型 | 跨包硬耦合机制（错一卷连累全局） |
| --- | --- | --- |
| `budget_pool_competition` | 共享预算池 / 执行款顺位分配（垫资投决会、集团专项拨款、大区整改总额度） | 任一卷漏剔虚增基数或错判顺位，直接挤占并算错后续各卷分配额 |
| `asset_pack_valuation` | 不良债权包收购尽调 / 多标的组合并购估值定价 | 逐卷核销时效与瑕疵后汇总整包报价上限与风险准备金 |
| `handover_audit_triage` | 离任交接积案清查 / 监管飞检前专项内审排雷分级 | 按统一红线矩阵跨卷筛出隐蔽违约与超期项，在受限工时/额度内排定优先级 |
| `vendor_bid_comparison` | 多候选供应商标书 / 平行工厂产能方案全周期成本寻优 | 拉齐含税/返利/违约金异构口径，求解满足硬约束的最优组合 |
| `cross_entity_reconciliation` | 多分支机构 / 多工段独立台账合并抵销与异常追踪 | 统一币种、税率、截账日口径重编合并总表并定位超容差项 |
| `custom` | Agent 按真实行业自主立意（如 ALE 跨实验批次生信/财务/运筹联合建模） | 在 `blueprint` 自由写明 `unifying_role`、`shared_constraint`、`cross_pack_coupling`、`ale_software_plan` |

---

## 三、标准 CLI / API 四步落地流（推荐 Agent 直接执行）

### 第 1 步：轻量检视候选单包（免拉全文，秒算 Token 与跨包重名冲突）
```sh
bun run ai-distill library bundle inspect \
  --packages <PKG_UUID_1>,<PKG_UUID_2>,<PKG_UUID_3> \
  --project <目标期次UUID> --json
```
核对返回结果中的 4 项核心指标：
1. `candidates[].used_in_project_group === false`（确认全部成员未在该买方主项目其他期次占用）；
2. `totals.total_estimated_tokens` 与 `total_estimated_pages`：按目标项目验收门控配置成员包数量与体量。针对**初牛 L4**（实跑硬门控：`uncached_input_tokens >= 262,144` 且 `peak_call_input_tokens >= 262,144`），通过增减或替换完整候选单包将 `totals.total_estimated_tokens` 控制在 **`380,000–500,000` tokens（约 `45–60 万` 字符）安全带**内即止——既为 `gpt-6-sol` 等精简读取模型留足高于 `262,144` 的余量防整波报废，又避免叠入 `700K–900K` tokens 巨包引发每场 `4–6` 次上下文自动压缩风暴；严禁删减或缩写任何成员单包内部原文；
3. `candidates[].documents` 分册标题/摘要（确认同属同一统筹岗位可同批经手的业务域，设定异构雷点）；
4. `cross_package_collisions`（若存在跨包同名企业/遮盖尾号，生成 `alias_overrides` 消歧规则）。

### 第 2 步：编写组合 JSON 并创建【材料包组合】落库
写入临时配置（如 `.storage/tmp-bundle.json`）：
```json
{
  "name": "华东区三宗执行积案专项清收组合-L4",
  "description": "3份独立执行卷组合，合计约48页",
  "material_mode": "redacted",
  "template_key": "budget_pool_competition",
  "blueprint": {
    "unifying_role": "集团法务风控部执行清收负责人",
    "business_scenario": "季度专项垫资追偿立项评审（总额度上限 80 万元）",
    "shared_constraint": "按可回收净值折现比排序分配 80 万专项执行费预算，单卷超限或失权即触发顺位重排",
    "cross_pack_coupling": "附件1存在电子送达顺延差错，附件2存在旧法股转不可追加股东，附件3存在查封顺位劣后扣减",
    "ale_software_plan": "如用于ALE可在此声明绑定的非黑名单专业软件与求解步骤"
  },
  "alias_overrides": [
    { "member_position": 2, "before": "**38号", "after": "**52号", "reason": "避免与附件1遮盖案号尾号撞车" }
  ],
  "members": [
    { "package_id": "<PKG_1>", "revision_id": "<REV_1>", "redaction_id": "<RED_1>", "member_label": "甲项目执行卷", "member_role": "核查送达期间与利息重算" },
    { "package_id": "<PKG_2>", "revision_id": "<REV_2>", "redaction_id": "<RED_2>", "member_label": "乙公司追偿卷", "member_role": "核查未届期股转追加要件" },
    { "package_id": "<PKG_3>", "revision_id": "<REV_3>", "redaction_id": "<RED_3>", "member_label": "丙仓储合同卷", "member_role": "核查轮候查封优先受偿净额" }
  ]
}
```
落库命令：
```sh
bun run ai-distill library bundle create --file .storage/tmp-bundle.json --request-key <UUID> --json
```

### 第 3 步：加载【材料包组合】到目标期次并创建组合题目
```sh
# 1) 加载组合到期次（自动按 package_id 升序锁死全部成员包的 project_material_uses 永久占用）
bun run ai-distill project materials load-bundle --project <期次UUID> --bundle <BUNDLE_UUID> --json

# 2) 从已加载组合关系创建题目（冻结 version=4 多成员独立附件快照 附件1..附件K）
bun run ai-distill project materials bundle-question \
  --project <期次UUID> --link <BUNDLE_LINK_UUID> --version 1 \
  --title "季度专项清收预算核定与顺位分配" \
  --level L4 --request-key <UUID> --json
```
（也可在批次调度清单 `dispatch start` 的 `author` 任务中直接传 `"load_bundle_id": "<BUNDLE_UUID>"` 一步完成加载+建题+出题！）

### 第 4 步：派发出题与门禁标定
```sh
bun run ai-distill step dispatch author_question --project <期次UUID> --ids <WORKFLOW_UUID> [--skill-path ...] --json
```
派发后，Step 4 出题沙盒会自动写入 `input/attachments/附件1.txt .. 附件K.txt`、`input/material-bundle.json` 及 `<材料包组合出题契约>`（初牛/ALE 前置锁与交付钩子同步生成字节级一致的 `附件1.docx .. 附件K.docx`），出题完成后按项目满槽并发规范立即衔接 `verify-gate` 与实跑标定。
