---
name: chuniu-harbor-task-authoring
description: Use when designing, authoring, or packaging Chuniu (初牛) real-world workplace tasks, reusable L0 sandbox environments, or L1–L4 Harbor task packages across 12 domains and 5 task types. Apply deterministic-first verification, partial-credit rubrics, and 4-tier verifier calibration.
metadata:
  version: "2026.12.13.1"
---

# 初牛真实工作场景任务包与 Harbor 交付总控

## Core Mission

从真实企业岗位工作场景出发，构建具备完整业务关系（`业务问题 → 资料与工具 → 成果或状态 → 证据与评分`）、输出契约零歧义、破局逻辑零剧透、评分器零误杀、L4 三模型真实得分稳定 `≤ 60 分` 的 L0 环境及 L1–L4（Harbor 格式）任务包。

<context_hierarchy>
条件解析优先级（高优先级覆盖低优先级默认判断）：
用户当前指令 > 当期订单/步骤配置（档位、行业、跑分模型、时长/轮次阈值） > `materials/初牛业务需求规范.md` > 输入材料与目标环境真实状态 > 行业实务准则 > 模型默认判断
</context_hierarchy>

---

## 一、固定系统边界 vs 动态任务条件

<fixed_boundaries>
  <boundary id="work_loop">每题对应清晰的岗位角色、组织背景、触发事件、业务决策与错误后果；严禁出纯知识问答或单步机械抄录题。</boundary>
  <boundary id="truth_isolation">输入默认只读，产物写入明确可写目录并在 `task.toml` 顶层 `artifacts` 精确声明；`environment/`（含 `model_visible_data_room/`）及 Agent 挂载区严禁包含 `tests/`、`solution/`、`reference/`、`rubrics.xlsx` 或隐藏评分规则。</boundary>
  <boundary id="authentic_difficulty">高难度必须来自真实多源材料交叉核查、工具操作与专业判断；严禁靠环境故障、题面隐藏义务、错误参考答案、评分偏差或人为拖延时长制造低分。</boundary>
  <boundary id="rubric_fairness">评分依据须来自题面、可见材料及对应岗位应掌握的专业知识；条目可独立判断、不重复扣分，适合的条目须写明满分、部分分与零分条件并接受业务等价解，违反关键约束触发总分封顶。</boundary>
  <boundary id="verifier_contract">确定性结果（数值、公式、文件结构、代码测试、系统终态）优先用 `tests/checks.py` 程序核验，开放专业判断按需调用受控 `judge.py`；严禁采信被测 Agent 自报分数或仅凭截图判定完成。</boundary>
  <boundary id="reward_output">Linux 评测环境必须在 `/logs/verifier/` 生成纯数值 `reward.txt`（单个数值）或 `reward.json`（指标名到数值的对象），严禁混入说明文字；逐项得分、依据与扣分原因单独写入 `scores.json`。</boundary>
  <boundary id="four_sample_calibration">L4 评分器交付前必须通过未修改的 `tests/test.sh` 实跑 **正确（Reference）、部分正确（Partial）、错误/违规（Wrong）、空输出（Empty）** 四类样本校准。</boundary>
</fixed_boundaries>

<dynamic_conditions>
  <condition id="delivery_tier" source="订单/期次配置">
    按目标档位交付对应深度：`L0`（独立可复用文件型/工具型环境）、`L1`（任务定义）、`L2`（任务+材料清单）、`L3`（含专家参考成果、Rubric 与复核记录）、`L4`（完整可运行 Harbor 包 + Verifier + 指定模型实跑记录）。文件型任务可直接交付 L4。
  </condition>
  <condition id="domain_and_task_type" source="材料特征与期次设定">
    从 12 大行业与 5 类任务（业务分析与专业判断、办公与协作、软件开发 Coding、业务系统操作、仿真/游戏与策略优化）按当前真实输入解析，不套用单一行业固定文书套餐。
  </condition>
  <condition id="environment_reuse" source="环境引用策略">
    若绑定既有已验收 `L0` 环境或预构建镜像，在 `task.json` 与 `task.toml` 引用精确 `env_id + version`（不必重复拷贝构建源码），但同一环境下的不同任务必须具备独立的业务目标、推理路径与判据。
  </condition>
  <condition id="l4_difficulty_thresholds" source="当期订单验收参数">
    L4 默认通过本机隔离沙盒对 3 个指定作答模型（默认 `formal_3models`：`gpt-6.2-sol` + `gpt-6.3-astra`（medium） + `gpt-6-sol`）各独立跑 1 次，并按配置使用确定性 `checks.py` 或独立第四模型（`gpt-5.6-sol`）协同评分；验收按单模型单次逐路核对订单给定的分数上限（`≤ 60.0 分`）、有效模型调用轮次/时长及非缓存上下文吞吐指标。
  </condition>
</dynamic_conditions>

---

## 二、L4 黄金难度（`≤ 60 分`）与零误杀核心铁律

<difficulty_and_fairness_contract>
  <rule id="contract_vs_spoiler_split">
    区分「任意外部契约（必写）」与「破局结论/卷内异常（禁喂）」，执行**中性操作表头与枚举契约**：
    - 必须在 `instruction.md` 明示：基准截止日/统计窗口、币种/单位/舍入精度、无法由材料推导的外部假设参数、交付文件路径，以及**凡被 `checks.py` 按名读取的 Sheet 名、终点结果列名、可编辑参数名与受控结论枚举值（全部用反引号逐字锁定）**。
    - **严禁在题面正文、列名或枚举标签中剧透破局结论或法条动作**：严禁出现 `最早可抗辩生效日`、`法定顺延后履行届满日`、`股比冲突`、`非标包装不可采信`、`无关主体剔除`、`个人涉案隔离`、`在同一法定清偿层内`、`默认卷内无清偿或退费凭证`、`原诉与主文差异` 等直接提醒异常位置或规则子项的词句；一律改用**对无异常与有异常样本同构的中性业务操作名**（如 `` `基准生效日` / `复核生效日`、`基准届满日` / `复核届满日`、`可采信估值基数_元`、`拟办结论` ∈ `提请查封控制` / `归并本案已有执行` / `不纳入本案财产执行` ``）。
  </rule>
  <rule id="inverted_weight_pyramid">
    连续部分分制下的「表层底盘 ≤ 10 分 + 复合判据结果门控（`cap ≤ 0.16`）」铁律：
    - **表层结构与单源直读总权重 ≤ 10 分**：文件可读性、工作表/章节齐备性及无需跨卷消歧的单表直读项，代码模型得分率接近 100%，**必须合并控制在 1 条判据内且权重 ≤ 10 分**（严禁把前序基础盘点拆成 40–55 分底盘导致后续判据触发 `0.18` 封顶后总分仍超 `60` 分）。
    - **非剧透跨卷查证与复合专业裁决 ≥ 90 分 + 严格结果要件门控（Outcome Gate）**：将 `≥ 90 分` 分配给 5–6 个题面零提示（禁止在题面点名具体风险子项标签）、必须穿透多卷矛盾并适用行业准则的独立复合节点；**每条复合判据一旦决定性业务结论或成套可用性未达成（如漏核分册正文签章/时序倒挂、主体状态/股比/章程动态表决阈值失守、未剔除非标瑕疵资产或漏识跨期报表失衡、放行条件缺失可执行前置要件），该条得分比例强制封顶 `≤ 0.16`**，同时使 `S02_partial` 稳定落在 `0.25–0.42`。
    - **防假跨包联动与防跟随错误上游拿满分**：多包/多主体池分配题的基准池必须切在有效主体需求总和内部（使上游任一主体净值、实缴、负债率重分类或涉执保全计提偏差直接改写顺位或挤占下游获配额，严禁入围户调整项全为 0 或总池过宽零竞争）；下游汇总/瀑布/文书判据严禁仅凭“代入候选表自身错误上游自洽”给满分，必须采用**「50% 自身上游公式动态联动（`probe`）+ 50% 独立真值顺位/获配锚定 + 真值未闭合触发 `cap ≤ 0.16`」双轨制**。
  </rule>
  <rule id="full_corpus_unit_ledger">
    全分册正文逐件入表与跨册耦合约束（从交付结构上封死仅抽标题目录的局部跳读）：
    - **全分册 100% 主键入表**：当输入材料包含 $M$ 个档案分册/组合（如 `001..059` 共 59 册）或多份独立业务单据时，工作簿必须设一张**以全部 $M$ 个分册/单据为主键的逐册核验底表**（1 册 1 行，缺册按比例扣减并在超阈值时触发门控），且列项必须要求核定**仅存在于各册正文内部或落款处的非标题属性**（如正文主文书落款日与收件/核准日时差、实际签字盖章主体与当期有效章程表决规则匹配度、正文内附件缺漏或跨表口径矛盾定性）。
    - **跨册耦合与版本对齐**：单题须包含 **全量分册底表 → 专项时序/财务勾稽重算表 → 受限条件审签裁决** 三层数据依赖链；`verifier_manifest.json` 的 `verifier_version` 必须与 `task_meta.version` 及 `checks.py` 一致，`test.sh` 透传 `--run-id "${HARBOR_RUN_ID:-}"`，`review.md` 如实记录当前冻结版本的校准结论，不留未完成占位词。
  </rule>
  <rule id="zero_false_negative_verifier">
    根除评分器工程误杀（假低分必被买方拒收）：
    - 匹配脱敏单号/案号尾号一律调用 `chuniu_verifier_lib.match_case_id`（自动兼容 `38`、`38.0`、`**38`、`***52号`、`(20**)渝****执**38号` 并剥离 `52（不含38）` 等排除括注），严禁手写漏掉 `**38` 前导星号的残缺正则。
    - **附件/分册/候选商编号多形态强制归一化**：凡以 `附件1..K` 作为工作表或 Markdown 表格行关联键，`checks.py` 必须通过统一归一化函数（如 `norm_att` 提取纯序号）同时兼容 `1`、`01`、`附件1`、`附件01`、`附件1.docx`、`候选商1`，且 `MarkdownExtractor.find_table_row` 必须传入等价同义键列表，严禁单字面 `== "附件1"` 硬锁。
    - **禁设隐藏行数门槛、禁截断扩展备注列、兼容双向排序表公式**：严禁在 `checks.py` 暗设题面未声明的行数下限数组（如 `minimum=[75,85,...]` 或 `len(rows)>=N`）；提取核验底表文本时必须拼接每行**全部非空单元格**（严禁只拼前 N 列丢弃模型新增的定位/说明列）；瀑布排序表验活公式须同时兼容“固定附件序+顺位列写公式”与“固定顺位 `1..K` + `INDEX/MATCH` 动态拉取附件”两种合法布局。
    - 检索自由命名的凭证/标的列表行时，采用原子词组合命中（如同时含 `电子送达` 与 `90/王涌/判决`），严禁死锁单一长词串（如只认 `"判决书电子送达回证"` 而误杀 `"王涌判决《电子送达回证》"`，或只认 `"法院专递邮件详情单"` 而误杀 `"法院专递详情单"`）；严禁在文书审查中强加跨程序未声明日期或拒绝合法的防重核减批注，严禁对自由长段落使用 `≥ 3` 组近义词袋或裸负向 `not re.search(...)`。
  </rule>
</difficulty_and_fairness_contract>

---

## 三、五阶段执行流程与垂类按需读取路由

按当前阶段与所属行业垂类定点加载参考文件，避免一次性全量读取：

- **四大行业垂类专章（阶段 1 必读对应垂类 `guide.md`）**：
  - **专业服务（法律、会计审计、咨询、人力资源）** → [domains/legal_audit_consulting/guide.md](domains/legal_audit_consulting/guide.md)
  - **零售电商、金融投研、增长投放、交通运输物流与仓储** → [domains/commerce_finance_ops/guide.md](domains/commerce_finance_ops/guide.md)
  - **建筑工程与房地产、工业制造与化工、能源电力与公用事业** → [domains/engineering_industrial_energy/guide.md](domains/engineering_industrial_energy/guide.md)
  - **信息技术与互联网（Coding/系统操作）、医疗健康与生物医药、传媒文娱与游戏、教育与科研** → [domains/tech_bio_simulation/guide.md](domains/tech_bio_simulation/guide.md)

| 阶段 | 核心产出与决策 | 按需读取文件 |
| --- | --- | --- |
| **1. 材料筛查、垂类锁定与立意** | 确认目标档位（`L0`–`L4`）、读取对应垂类 `domains/*/guide.md`、设计 4–5 个独立复合决策节点、规避换皮同构 | ① [00-材料筛查与环境复用立意](references/00-材料筛查与环境复用立意.md)<br>② 对应垂类 `domains/*/guide.md`<br>③ [十二大行业高价值场景与核验库](assets/十二大行业高价值场景与核验库.md)（只读当前行业章节） |
| **2. 业务求解与 `≤60分` 难度设计** | 完成真实岗位双向试办、设计多跳证据与工具耦合链、起草覆盖 3.2 节六要素且零剧透的 `instruction.md` | ① [01-十二大行业与五类任务设计](references/01-十二大行业与五类任务设计.md)<br>② [自然岗位交办与去AI味组件库](assets/自然岗位交办与去AI味组件库.md) |
| **3. Harbor 环境与参考成果构建** | 装配 `environment/model_visible_data_room/`、编写 `Dockerfile`/`task.toml`（锁死 `artifacts`）、实算出原生参考成果与 `solution/solve.sh` | [02-Harbor环境隔离与原生产物规范](references/02-Harbor环境隔离与原生产物规范.md) |
| **4. 可执行 Verifier 与部分分 Rubric** | 编写 `verifier_rubric.json`（同步生成人工可读 `rubrics.xlsx`）、基于 [`chuniu_verifier_lib.py`](assets/chuniu_verifier_lib.py) 编写 `checks.py` 与 `test.sh`，实跑四类样本自检 | [03-可执行Verifier与部分分Rubric](references/03-可执行Verifier与部分分Rubric.md) |
| **5. 题包封装、L4 实跑与返修校准** | 对齐 Harbor 2.1 单题结构（或 `<<<CHUNIU_PACKAGE_JSON>>>`）、执行 L4 实跑；若未达标，执行**先核 `artifacts/` 清零判分误杀（`regrade_only` 测真分）→ 再收紧题面脚手架与耦合度**双步校准 | ① [04-批量交付包与L4实跑契约](references/04-批量交付包与L4实跑契约.md)<br>② [Harbor任务包与契约模版](assets/Harbor任务包与契约模版.md) |

---

## 四、封包前必过八条硬红线

1. **契约全消歧与破局零剧透**：`instruction.md` 完整交代六要素及全部任意性口径，但零剧透卷内冲突点、待剔除异常与具体法规适用子项；凡 `checks.py` 按名读取的 Sheet、终点结果列、可调参数名与受控枚举值必须 100% 在题面用反引号逐字声明（结果容器与参数名 100% 明示，中间排查过程列 0 明示）。
2. **四处路径逐字节一致**：`instruction.md`、`task.toml` 顶层 `artifacts`、`solution/solve.sh`（及 `tests/reference/`）、`tests/checks.py` 中的输入路径（`/workspace/model_visible_data_room/...`）与待采集产物路径完全一致；不用 `task.json` 替代 `task.toml`。
3. **物理隔离零真值泄漏**：`environment/` 内零 `tests/`、`solution/`、`reference/`、`verifier_rubric.json`、`rubrics.xlsx` 残留；题面、文件名与目录名零剧透待查异常或分支结论。
4. **原生产物保留可编辑与实态**：表格保留活公式（经 `chuniu_verifier_lib.ExcelEvaluator` 重算零错误且支持微扰动联动）、文档保留结构、代码/系统保留可运行状态与操作日志，不以静态常数或纯截图充数。
5. **权重倒金字塔与人机评分表同源**：表层提取/格式底盘分合计 `≤ 25 分`，多跳耦合与受限决策分 `≥ 75 分`；`tests/verifier_rubric.json` 与 `rubrics.xlsx` 条目、权重、部分分梯度、容差和封顶规则（关键约束权重占比 `≤ 80%`）100% 同源。
6. **四类样本校准全过**：实跑验证正确样本 `≥ 0.90`（纯确定性 `== 1.00`，含排版变形自检）、部分正确样本落在 `(0.20, 0.85)`、错误/违规样本 `≤ 0.20`、空输出 `== 0.0`，且 `/logs/verifier/reward.txt` 仅为纯数值。
7. **去 AI 考题味、防剧透宽表与严格可见源隔离**：零“模拟/假定你是/本题考察/评分脚本将检查”话术，零 `〔执行案尾号〕` 等模板占位符，反引号键名尾部禁塞长说明性括号；单表终点列 `≤ 10–12` 列；**严禁跨源读取 `input/question-spec.json` 中 `source_files` 未脱敏原文件名的真名或完整案号**（一切主体、标识与事实必须 100% 仅由 `model_visible_data_room/` 可见附件独立支撑）。
8. **评分器与 `solve.sh` 双环境兼容、零模态错位及零隐藏主键误杀**：① 严禁依据提取中间态 `.txt` 标页/分段（如 `序段1..4`）编写定位或判据，所有索引必须对齐真实挂载的 `model_visible_data_room/*.docx` 物理结构；② 凡题面允许按卷内实际事项自由命名的表格行或 JSON 列表，`checks.py` 必须按多记录语义特征（案号尾号 `match_case_id`、精确金额、日期、受控状态）检索，严禁暗锁未声明主键、严禁同名行互相覆盖置空或 `len(candidates)==1` 多命中自爆；③ 严禁在未明示要求写条文序号时硬锁 `"177"`/`"184条"` 等裸法条号，受控枚举格须剥离 Markdown 加粗与句号前缀匹配，意见书文本核查须跨相关章节与工作表备注列联合检索；④ 若提供 `solution/solve.sh`，根目录须通过 `Path(os.environ.get("HARBOR_ARTIFACTS_DIR", "/workspace"))` 读取（严禁裸写 `Path("/workspace")`）。
