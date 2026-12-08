# 大模型蒸馏、后训练与 Agent 核心知识地图及 8 项目学习指南

> **文档用途**：面向 `ai-distill` 主理人与核心团队的技术知识总纲与学习导航。剥离各行业的零碎业务条文，纯粹从 **大模型后训练（Post-Training）、知识蒸馏（Distillation）与智能体工程（Agent Engineering）** 的底层原理出发，讲清仓库内全部 **8 大项目** 在大厂训练管线中的真实作用、必须掌握的 **6 大核心知识模块**、20/80 深度止损线与一手权威资料索引。

---

## 一、全局总图：从大模型底层到你手里的 8 个项目

大厂（阿里、百度、字节、OpenAI、Anthropic 等）最终想要的是：**既能独立操作电脑和专业软件干完几小时复杂工作，推理成本又足够便宜的商用 Agent 模型**。

从一块空白神经网络到能交付干活的商用 Agent，共有 **7 层技术阶梯**；你手里的 8 个项目，全部集中在**技术壁垒最高、大厂最缺燃料的第 4–6 层**：

```text
第 7 层｜多产线工程化数据工厂与三权隔离质控（你的 ai-distill 工作台 + 零记忆盲测 + 独立裁判）
   ▲
第 6 层｜Agent 运行脚手架（Harness）、机机接口（ACI）与可复用沙盒世界（Worlds）
   │    • 模型本身不会干活，靠外层循环 + 工具接口（MCP / CLI / 桌面 GUI）与隔离环境交互
   │    • 对应项目：阿里ALE（双容器 MCP）、初牛 L0（可重置企业沙盒世界）、百度ALE（GCUA 电脑智能体）
   ▲
第 5 层｜知识蒸馏（Distillation：把巨型慢老师的本事提纯塞进便宜快学生）
   │    • 白盒概率蒸馏（抄老师吐每个字前的全词表概率打分纸：温度 / Forward & Reverse KL / GKD）
   │    • 黑盒工具轨迹蒸馏（Agent Distillation：抄老师“思考 + 调工具 + 看报错修正”全过程 + step_loss_mask）
   │    • 对应项目：阿里ALE（5 路带训练字段轨迹）、百度ALE（组件 9 轨迹包）、初牛 L4（完整 session 轨迹）
   ▲
第 4 层｜强化学习后训练（RL：让模型在试错中突破老师天花板，分两条技术路线）
   │    ├─ 路线 A：可验证奖励强化学习（RLVR）—— 有唯一客观真值，靠确定性代码给 0/1 奖惩（阿里ALE）
   │    └─ 路线 B：Rubric 奖励强化学习（RaR / RLR³）—— 无唯一代码真值的开放职场任务，把每题 10–30 条
   │               实例级 Rubric 变成结构化奖励信号 + 代码单向封顶（豆包/百度KW/专家出题/Work/初牛/百度ALE）
   ▲
第 3 层｜监督微调（SFT：协议适配器）—— 锁定问答格式、工具 JSON 协议与基础行事规矩，为第 4 层提供非零起跑线
   ▲
第 2 层｜预训练基座（Base Model）—— 吞万亿字网页图书玩遮字接龙，攒下全人类通识原料（但只会顺着续写和编幻觉）
   ▲
第 1 层｜模型物理本体 —— 拆词器词典（Tokenizer）+ Transformer 矩阵乘法代码 + 几百亿个浮点数权重参数
```

---

## 二、8 大项目在大模型训练版图中的精确落位与防串味总表

理解每个买方底层用什么算法吃你的数据，就能一眼看懂为什么他们的验收红线截然不同（**严禁跨项目混用模板**）：

| 项目名称 | 买方底层训练 / 评测用途 | 全球对标基准 | 难度与工作量黄金窗口 | 裁判架构（Reward 设计） | 跨项目最易串味的物理红线 |
| --- | --- | --- | --- | --- | --- |
| **[阿里ALE](../projects/阿里ALE/README.md)** | **多轮工具 RLVR 训练场** + 强师冷启动/偏好对比轨迹 | [Terminal-Bench 2.0 & Harbor](https://www.tbench.ai/news/announcement-2-0) | `formal_5`（5×`gpt-6.1-sol`）：**恰 5 次过 1–3 次**；均值 `≥10` 工具、`≥5` 专业软件、`≥128K` 去重逻辑 Token | 独立断网容器无参 `tests/test.sh` 输出纯二值 `0` 或 `1`；`B03` 等价解必得 `1` | 100% 离线双容器；软件移除必得 `0`/恢复得 `1`；禁自然语言 `.docx` 正则扣分；非 5 次轨迹拒收 |
| **[ALE专家出题](../projects/ALE专家出题/README.md)** | **跨 15 领域专业 Agent 能力基准**与原子 Rubric 评测集 | [OpenAI GDPval](https://openai.com/index/gdpval/) / Scale ALE | 异构双模型盲答：官方结算线 `x < 80`；**本地高价线 `0 < S₁,S₂`、`Δ ≤ 45`、`x < 50`** | `≥20` 条 8 字段**原子二元项**（0.5 粒度总和 `=100`）；参考成品必得 `100/100` | 硬性一包一题；如实报本机环境；参考 `.xlsx` 必刷 `<v>` 缓存并过 `--perturb` 扰动，但判分器禁因无头模型缺 `<v>` 误杀 |
| **[百度ALE多行业](../projects/百度ALE多行业/README.md)** | **GCUA（通用电脑智能体）**跨软件端到端实操评测与轨迹采集 | [OSWorld 2.0](https://snorkel.ai/blog/osworld-2-0-why-computer-use-agents-fail-most-tasks/) | `Claude-Sonnet-5.5 < 60%`（或 GLM/DeepSeek `< 40%`） | `≥10` 条整数权重 `2..10` 求和 `=100`（`is_core ≤ 5`，25/75 基础与硬核配比）+ **单错负样例 `20%–90%`** | 一包一题；连顺延日/届满日都须活公式；按过审轮次降价（`¥1500 / 1200 / 900`）；领题 72h 交 |
| **[百度法律KW](../projects/百度法律KW/README.md)** | **职场多文档办公（Knowledge Work）**长程规划与原生 Office 交付 | [OpenAI GDPval](https://openai.com/index/gdpval/) | `GPT-5.6 Sol` & `Opus 5`：得分 `< 60%` 且 `≥ 30` 步 + **非法律人三问可答性盲测** | `10–20` 条 4 类枚举整数权重 `1..20` 求和 `=100` | Prompt 纯自然段**禁列表符/Markdown**；Word 关键声明必入 `word/document.xml`（禁只放页眉）；组件 5 传单文件**禁 `.zip`** |
| **[初牛](../projects/初牛/README.md)** | **256K 超长上下文信息检索 + 30 轮长程推理 + L0 可复用企业沙盒** | [Mercor APEX-Agents](https://www.mercor.com/apex/apex-agents-leaderboard/) & Harbor | 3 模型（`gpt-6.2/6.1/6-sol`）均 **`0 < score ≤ 60`** 且 `≥30` 轮（或 `≥30min`）+ **256K 双证明** | 倒金字塔部分分 + 核心失守 `cap ≤ 0.16` + **第 4 模型 `gpt-5.6-sol` 受确定性代码单向封顶** | 未缓存输入与单次峰值均须 `≥ 262,144`（合包卡 `380K–500K` 防压缩风暴）；L0 沙盒独立计价（3×重置） |
| **[Work法律全场景](../projects/Work法律全场景/README.md)** | **多职业角色（含法官/检察官/立法）**分级基准与正负奖惩信号 | [Mercor APEX-Agents](https://www.mercor.com/apex/apex-agents-leaderboard/) | 3 个 SOTA 模型均分 `≤ 55%`（至少 1 个得分），Golden `> 90%` | `≥30` 条 **6 档有符号权重 `+10/+7/+3/-3/-7/-10`**（`+10/+7 ≥ 75%`），**严禁 Veto** | **仅限 `.docx`+`.xlsx`（严禁 `.pdf`）**；必带 `法规案例检索轨迹.xlsx`；**Siriser 导出静态值，严禁考 OOXML 公式标签** |
| **[豆包高经济价值](../projects/豆包高经济价值/README.md)** | **高价值复杂办公决策（人工 ≥16h）**与抗套话严苛奖励 | [OpenAI GDPval](https://openai.com/index/gdpval/) | 官方 `≤ 50` 分且（`≥50` 步或 `>40min`）；内控 `< 40` 分、`>60` 步 | **复合二元 `R`**（等权 `0/1` + 末尾显式断路句 + 全题唯一 1 处整题归零） | 双轨分离：工作台存纯文本 JSON（禁单元格地址）；作答端强制交 `.docx` + 活公式 `.xlsx` + 横向宽表 `.pdf`；飞书交图像 PDF |
| **[Skill Dependency](../projects/Skill%20Dependency/README.md)** | **企业动态私有 SOP/规则服从训练**（克服预训练通识惯性） | Instruction Hierarchy / Procedural Eval | 裸模型三模型均分 `< 0.6`（至少 1 非零），**加载私有 Skill 后提分 `≥ 20%`** | 只对私有 Skill 独有规则引发的可观察结果变化计分 | **双重反事实校验**：抽掉 Skill 按常识必错 + 改写单条核心规则答案必随之翻转；题面禁泄密规则 |

---

## 三、6 大核心技术知识模块与学习指南

### 模块 1｜从软标签蒸馏到「Agent 工具轨迹蒸馏（Agent Distillation）」

#### 1. 核心原理（人话版）
- **白盒概率蒸馏（抄打分纸）vs 黑盒文本蒸馏（抄最终答案）**：
  - 当大厂蒸馏自家小模型时（共用同一套分词字典 Tokenizer），能直接拿大教师每吐一个字之前对全词表几万个词的概率分布（软标签）做监督。
  - **KL 散度方向决定小模型性格**：当学生脑容量不够大、装不下教师全部多解分布时，**Forward KL** 逼学生“雨露均沾”覆盖教师所有可能解法（容易在两解中间算出四不像废话）；**Reverse KL / On-Policy GKD** 让学生自己先写前缀、再让教师批改，逼学生“宁可只精通一种稳妥解法，也绝不往教师认为离谱的区域乱踩”。
- **为什么纯文字思维链蒸馏（CoT Distillation）不够了，转向 Agent 工具轨迹蒸馏**：
  - 最新研究证实：小模型（如 1.5B–7B）参数容量有限，硬背大模型的纯文本长推理链，遇到多表精确计算或长尾冷门细节还是会编造数字。
  - 但如果把大教师**“分析问题 → 写代码/查数据库工具 → 读报错修正 → 输出成品”的完整工具交互轨迹**蒸馏给小模型，小模型学会的是“怎么调外部计算器核实”，1.5B–3B 小模型能直接打赢纯文本蒸馏的 7B 模型。
- **`step_loss_mask`（步骤损失掩码）的物理作用**：
  - 一条 17 万 Token 的轨迹里，约 75% 是容器或工具吐回来的日志和查询结果。训练时必须把环境返回部分标为 `mask = 0`（只当上下文读入，不算误差梯度），只对模型自己吐的思考（`reasoning_content`）和动作（`tool_calls`）标 `mask = 1` 更新权重——否则等于逼模型死背某台电脑的报错文本。
- **同源模型坍缩（Model Collapse）**：
  - 如果直接让 AI 凭空编造业务案卷和答案，再用这些合成数据训下一代模型，多代之后概率分布的长尾会彻底消失、输出高度同质化退化。这就是为什么所有买方把“AI 虚构底层业务材料”列为 P0 级拒付红线。

#### 2. 20/80 深度止损线
- **必掌握（20%）**：软标签 vs 硬文本的信息差、Forward/Reverse KL 与 On-Policy（学生自采样前缀）的行为取舍、`step_loss_mask` 边界、为什么工具轨迹比纯文本 CoT 更利好小模型。
- **不深抠（80%）**：跨异构 Tokenizer 最优传输矩阵推导、底层 CUDA 蒸馏算子实现。

#### 3. 一手权威学习资料
- 经典奠基：Hinton et al. (2015), [*Distilling the Knowledge in a Neural Network*](https://arxiv.org/pdf/1503.02531v1)
- On-Policy 蒸馏：Agarwal et al. (ICLR 2024), [*On-Policy Distillation of Language Models (GKD)*](https://arxiv.org/pdf/2306.13649v3)
- 序列级 Reverse KL：Gu et al. (2024), [*MiniLLM: Knowledge Distillation of Large Language Models*](https://arxiv.org/pdf/2306.08543v3)
- 工具轨迹蒸馏：Kang et al. (2025), [*Distilling LLM Agent into Small Models with Retrieval and Code Tools*](https://arxiv.org/abs/2505.17612)
- 同源坍缩定律：Shumailov et al. (*Nature*, 2024), [*AI models collapse when trained on recursively generated data*](https://www.nature.com/articles/s41586-024-07566-y)

---

### 模块 2｜多轮可验证强化学习（Multi-Turn Agentic RLVR）

#### 1. 核心原理（人话版）
- **为什么蒸馏之后还要做 RLVR**：蒸馏的天花板是“追平老师”；想让模型在复杂排障、跨表审计、科学建模上**超越老师**，必须把它关进可无限重置的真实沙盒里自己试错，靠客观判分器奖对罚错。
- **组内相对优势（GRPO / RLOO / DAPO）与难度黄金带**：
  - 现代大模型 RL 通常省掉昂贵的独立价值网络（Critic），改为**同一道题并发抽样跑 $G$ 遍（如 5 遍或 8 遍）**，用组内平均分做基线：高于组内均分的轨迹调高概率，低于均分的调低概率。
  - 若某题 `5/5` 全过或 `0/5` 全挂，组内得分完全相同、相对优势差为零，无法提供区分好坏路径的奖励信号。因此采购标准死卡 **`1–3/5`（20%–60%）通过率**。
- **稀疏奖励零启动陷阱与 SFT 暖启**：
  - 在 35 步长程任务里，只有最后一步交卷才有 `0` 或 `1`。如果模型一开始能力太弱、跑 100 遍全是 `0`，训练会彻底停滞；实战管线通常先用少量强师满分轨迹做 SFT 暖启（把通过率抬到 15%+），再切入在线 RLVR 自我进化（注：*DeepSeek-R1-Zero* 展示了强基座在数学/代码上可跳过 SFT 直接 RL，但存在可读性混杂问题，正式版 R1 仍采用冷启动轨迹 + 多阶段 RL 组合）。
- **防作弊（Anti-Hacking）与防误杀（Equivalence Envelope）的一体两面**：
  - 判分器有漏口 → 梯度下降会迅速锁定最省事的作弊捷径并把作弊策略固化进权重（**奖励投毒**）；
  - 判分器锁死唯一中间写法（如写死 CSV 列序、写死线性规划唯一变量表而非检验“满足约束 + 最优目标值”）→ 模型用合法新思路做对却被打 `0` 分，反向摧毁模型的泛化推理能力。

#### 2. 20/80 深度止损线
- **必掌握（20%）**：组内相对优势为什么需要 `20%–60%` 难度窗口、稀疏终局奖励下的作弊爬坡规律、多解等价验证（重终态契约轻中间路径）。
- **不深抠（80%）**：PPO/GRPO 裁剪项一阶偏导推导、分布式 Actor-Learner 通信拓扑。

#### 3. 一手权威学习资料
- 推理强化学习标杆：DeepSeek-AI (2025), [*DeepSeek-R1: Incentivizing Reasoning Capability in LLMs via RL*](https://arxiv.org/abs/2501.12948)
- 多轮长程工具 RL：[*Training Long-Context, Multi-Turn Software Engineering Agents with RL* (arXiv:2508.03501)](https://arxiv.org/abs/2508.03501)
- RL 能力边界辨析（采样效率提升 vs 新能力扩展争议）：Yue et al., [*Does RL Really Incentivize Reasoning Capacity Beyond the Base Model?*](https://arxiv.org/abs/2504.13837)

---

### 模块 3｜Rubric 奖励强化学习（`Rubrics as Rewards` / `RLR³`）—— 串起 6 大非纯代码判分项目的核心钥匙

#### 1. 核心原理（人话版）
- **核心痛点：没有唯一代码标准答案的真实职场工作，怎么跑强化学习？**
  - 现实中 80% 的高薪脑力活（写法律尽调报告、做企业并购方案、写临床统计分析、做管理咨询方案）**根本写不出纯代码 `0/1` 单元测试**。
  - 早期做法是让另一个大模型当裁判直接打 1–5 分（通用 LLM-as-a-Judge），但很快发现模型会学会**奖励模型过优化（Reward Overoptimization）**：拼命写排版工整、语气严谨、“建议进一步核实”的万字漂亮废话，把裁判骗到高分，实际业务可用性却是零。
- **2025–2026 核心突破：`Rubrics as Rewards (RaR)` 与混合鲁棒奖励 `RLR³`**：
  - **实例级原子 Rubric（RaR）**：不再让裁判凭印象打总分，而是由人类专家为**每一道具体题目**定制 10–30 条针对该案事实与计算结果的客观检查项（Rubric）。训练时让裁判逐条核对是/否满足，再按权重聚合成 RL 奖励信号——实验证明在医疗与专业推理上比直接打分提升达 **+31%**，且大幅降低了小尺寸裁判模型的打分方差。
  - **混合路由与核心项分层封顶（$\text{RLR}^3$）**：最新研究把实例级 Rubric 拆成两条执行流——**能用代码提取核验的硬数值/文件结构走确定性校验器，软性推理走最小暴露裁判，并用“核心项分层封顶（Hierarchical Aggregation）”锁死上限**（核心结论错，外围格式全对也封顶低分）。
  - **对照你的产线瞬间豁然开朗**：
    - `初牛` 的 **确定性代码比例单向封顶第 4 模型裁判（`eff_judge_ratio <= det_ratio`）+ 核心失守 `cap <= 0.16`**；
    - `豆包` 的 **复合二元 `R` 末尾断路句 + 唯一整题归零条件**；
    - `百度ALE` 的 **25/75 基础与硬核配比 + `is_core ≤ 5` + 单错负样例（`20%–90%`）校准**；
    - `Work` 的 **`+10/+7` 占正分 ≥75% + 倒扣分 `-3/-7/-10`**；
    - 它们在底层全都是在工程化实现 **防过优化、高区分度的 Rubric-RL 奖励函数**！

#### 2. 20/80 深度止损线
- **必掌握（20%）**：为什么通用打分会被套话刷分、实例级原子二元 Rubric 怎么压低裁判方差、为什么必须用倒金字塔权重防奖励饱和、怎么用“单错负样例（40%–80%）+ 表层诱饵错解（≤20%）”测试一条 Rubric 合格不合格。
- **不深抠（80%）**：动态协同进化 Rubric 生成器内部博弈超参调优。

#### 3. 一手权威学习资料
- 核心必读：Gunjal et al. (2025), [*Rubrics as Rewards (RaR): Reinforcement Learning Beyond Verifiable Domains*](https://openreview.net/forum?id=21UFlJrmS2)
- 混合封顶架构：Yu et al. (2026), [*RLR³: Reinforcement Learning with Robust Rubric Rewards*](https://arxiv.org/pdf/2605.30244)
- 代理奖励过优化定律：Gao et al. (OpenAI), [*Scaling Laws for Reward Model Overoptimization*](https://arxiv.org/abs/2210.10760)
- 职场成品评测标杆：OpenAI (2025), [*GDPval: Measuring Model Performance on Real-World Economically Valuable Tasks*](https://cdn.openai.com/pdf/d5eb7428-c4e9-4a33-bd86-86dd4bcf12ce/GDPval.pdf)

---

### 模块 4｜长上下文注意力物理与长程 Agent 记忆机制（Long-Context & Memory Physics）

#### 1. 核心原理（人话版）
- **前缀缓存（Prefix Caching）与“真假长上下文”**：
  - Agent 跑 40 轮对话时，每轮虽然把前面历史重发一遍，但前序不变的 Token 直接命中显存里的 **KV Cache**（成本仅约 1/10，模型也没有摄入任何新文档）。
  - 这解释了两个极其关键的产线指标：
    1. **阿里 ALE** 统计 `128K` Token 时**按去重逻辑消息只计 1 次，剔除跨轮重发上下文与缓存**——逼出真实的交互深度；
    2. **初牛 L4** 硬卡 **`input_tokens - cached_input_tokens ≥ 262,144`（累计未缓存新输入）+ `peak_call_input_tokens ≥ 262,144`（单次请求峰值）**——逼测模型一口吞下 25 万字全新卷宗不迷失的能力。
- **上下文腐烂（Context Rot）与自动压缩风暴（Compaction Storm）**：
  - Transformer 的全注意力随长度增加会被不断摊薄，夹在几十万字中间的细微异常数字最容易被漏读（Lost-in-the-Middle）。
  - 更隐蔽的工程坑：当材料总字数塞到 `700K–900K`，超过 Agent 会话窗口（如 `475K`）时，脚手架会反复触发**自动上下文摘要压缩**；每次摘要都会把早期表里的精确流水号、冲销尾差当作细节抹掉，导致耗时暴增且准确率雪崩（这也是为什么 `初牛` 合包最佳物理甜点带是 `380K–500K` Token）。
- **长程 Agent 的三大续命架构**：
  1. **清理陈旧工具大输出**（保留推理结论，擦除几轮前已用完的原始长日志）；
  2. **文件系统外置记忆（File-System-as-Memory）**（把阶段核对账本实时落盘成结构化文件，抗上下文重置）；
  3. **子 Agent 窗口隔离**（派干净子窗口去啃脏资料，大产物直落磁盘，只向主控回传文件路径与 1–2K 精炼结论）。

#### 2. 20/80 深度止损线
- **必掌握（20%）**：`input` / `cached_input` / `peak_input` / 去重逻辑轨迹 Token 四笔账的精确区别、单次窗口上限与自动压缩有损丢信息的临界点、主从子 Agent 磁盘引用传值模式。
- **不深抠（80%）**：RoPE 旋转位置编码频率插值公式、FlashAttention 分块显存核代码。

#### 3. 一手权威学习资料
- 必读工程手册：Anthropic Engineering (2025), [*Effective Context Engineering for AI Agents*](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)
- 多 Agent 记忆与隔离：Anthropic Engineering (2025), [*How We Built Our Multi-Agent Research System*](https://www.anthropic.com/research/multi-agent-research-system)

---

### 模块 5｜Agent 脚手架（Harness）、机机接口（ACI）与可复用沙盒世界（Worlds）

#### 1. 核心原理（人话版）
- **模型（大脑）≠ Agent（大脑 + 脚手架 Harness + 工具接口 ACI）**：
  - 同一个大模型，放在裸终端、Codex、Claude Code 或图形桌面里，解出率能差 20–30 个百分点。
  - *SWE-agent* 提出的 **ACI（Agent-Computer Interface，智能体-计算机接口）** 揭示：就像人类需要好用的 IDE 一样，Agent 极度依赖**防爆截断设计**（如单次命令输出限 `48 KiB` 防止一条 `cat` 撑死整个窗口）、清晰的错误回显和无歧义的正交工具集（Anthropic 实测：专门派测试 Agent 优化工具描述即可缩短 40% 任务耗时）。
  - 这也是为什么买方标定合同必须同时冻结 **模型版本 + 推理强度 + Harness 框架 + 唯一暴露工具**，并严禁开放宿主机越权工具。
- **可观测文本物理边界**：
  - 当给 Agent 纯数值大表（`.csv.gz`）时，它在容器内存里跑 3 行 Python 聚合，进到对话窗口里的只有几行统计结果；只有当关键业务规则与事实变更分散在**无固定正则锚点的异构非结构化文档**中时，才会真实驱动长程阅读与跨工具推理。
- **从“一次性单题”到“L0 可复用环境世界（World Scaling）”**：
  - 行业最前沿（如 [Harbor](https://www.tbench.ai/news/announcement-2-0) 与 [Mercor APEX](https://www.mercor.com/apex/apex-agents-leaderboard/) 的 33 Worlds → 480 Tasks，以及你手里的 `初牛 L0`）正转向**先重投入造一个高仿真、可幂等重置（初始化—操作—重置 3 次零残留）的企业数据与软件世界**，再在同一世界里切换岗位视角、只读审计 vs 受控写入排障，低边际成本衍生多道高区分度任务。

#### 2. 20/80 深度止损线
- **必掌握（20%）**：ACI 工具防爆与正交原则、CLI 沙盒与桌面 GUI 智能体（GCUA / OSWorld）的失败模式差异、L0 环境幂等重置与“一境多题”衍生架构。
- **不深抠（80%）**：底层容器联合文件系统（OverlayFS）内核源码。

#### 3. 一手权威学习资料
- ACI 开山论文：Yang et al. (NeurIPS 2024), [*SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering*](https://arxiv.org/abs/2405.15793)
- 容器评测与 RL 底座：[Introducing Terminal-Bench 2.0 and Harbor](https://www.tbench.ai/news/announcement-2-0)
- 电脑桌面智能体瓶颈：[OSWorld 2.0: Why Computer-Use Agents Fail Most Tasks](https://snorkel.ai/blog/osworld-2-0-why-computer-use-agents-fail-most-tasks/)
- 可复用业务世界架构：[Mercor APEX-Agents & Archipelago](https://www.mercor.com/apex/apex-agents-leaderboard/)

---

### 模块 6｜指令特权层级（Instruction Hierarchy）、动态规则服从与三权盲评对抗

#### 1. 核心原理（人话版）
- **参数先验惯性 vs 上下文动态规则（`Skill Dependency` 的底层科学）**：
  - 模型在预训练里把行业默认惯例刻进了权重（参数先验 Parametric Prior）。当企业在实际部署中塞给它一份“本司内部特殊审批/计价/风控 SOP（私有 Skill）”且与行业默认惯例相反时，模型极易在长推理中途**遗忘私有规则、滑回预训练老常识**。
  - 怎么证明你造的数据真能治这个病？必须做**双重反事实消融实验（Counterfactual Ablation）**：
    1. **抽离测试**：拿走私有 Skill，裸模型靠预训练常识必错（均分 `< 0.6`）；装上 Skill 后得分大幅跃升（分差 `≥ +20%`）；
    2. **单点改写测试**：只改私有 Skill 里的一条核心阈值或顺位规则，最终标准答案必须随之发生确定性翻转（若不翻转，说明是假依赖）。
- **指令特权层级（System / Developer > User > Tool Output）**：
  - 模型被训练成优先服从高层特权指令（System/Developer），对低层 `Tool Output`（如运行中途读入的长文档）天然带有防御和降权倾向。这既是防提示词注入的安全机制，也解释了为什么核心行为铁律需要物理升舱到特权层，而不能全堆在后期长工具输出里。
- **AI 裁判三大偏置与数据工厂的“三权物理隔离”**：
  - AI 评 AI 天生带三种病：**自偏好偏置**（自己生的答案自己看最顺眼，即同源盲区 Self-Generation Trap）、**长度偏置**（偏爱分点清晰的长篇大论）、**答案锚定**（看到标答后丧失对等价异构解的包容）。
  - 唯一工程解：**出题作者 / Cleanroom 盲答被测模型 / 独立裁判（异构模型 + 无标答或确定性代码封顶）三权物理隔离**，并在改版 Skill 时用零记忆红队与 `rejudge` 先做减法防补丁腐烂。

#### 2. 20/80 深度止损线
- **必掌握（20%）**：参数先验与上下文规则冲突机理、反事实双检法、特权层优先级、自生成同源陷阱与三权隔离评测设计。
- **不深抠（80%）**：对抗攻击梯度白盒后缀搜索算法（GCG）。

#### 3. 一手权威学习资料
- 指令特权层级：Wallace et al. (OpenAI, 2024), [*The Instruction Hierarchy: Training LLMs to Prioritize Privileged Instructions*](https://arxiv.org/abs/2404.13208)
- Agent 评测体系全解：Anthropic Engineering (2026), [*Demystifying Evals for AI Agents*](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)

---

## 四、推荐实战学习推进顺序（四步走稳主理人 L4–L5）

| 阶段 | 学习焦点 | 配套本机已备资料（`/Users/jack/Documents/codes/lvgou/ai-learning/`） | 学透的实战判据（能独立做到什么） |
| --- | --- | --- | --- |
| **第 1 步（最急）** | **模块 3：Rubric-RL（`RaR` / `RLR³`）与防刷分裁判设计** | `raw/books/anthropic-demystifying-evals/` · `raw/books/l5-reward-overopt/` · `wiki/concepts/mm-10-eval-passk-and-rlvr-hybrid.md` | 看一眼任意项目的 Rubric，30 秒指出哪里是会被强模型白嫖的送分项、哪里缺封顶/断路器、怎么造单错负样例测出灵敏度 |
| **第 2 步** | **模块 1 + 2：白盒/黑盒轨迹蒸馏与多轮 RLVR 耦合** | `projects/jack-distill/notes/2026-12-01-distillation-l5-course.md` · `notes/l5-research-{objectives,rl,data}.md` · `notes/2026-12-02-ale-requirements-principles.md` | 能独立说清教师开放不同信号（文本/概率/反馈）时的算法取舍，看穿 `0/5` 或 `4/5` 轨迹到底该修判分器 `--regrade-only` 还是重设计任务拓扑 |
| **第 3 步** | **模块 4 + 5：256K 缓存/压缩物理、ACI 接口与 L0 世界工程** | `raw/books/anthropic-context-engineering/` · `wiki/playbooks/pb-07-context-rot-and-multi-agent-control.md` | 算准长上下文任务的未缓存/峰值 Token 安全带，能规划 L0 可复用环境的“一境多题”衍生，并能给膨胀的 Skill 做减法瘦身 |
| **第 4 步** | **模块 6：指令层级、反事实规则消融与多 Agent 红队控场** | `raw/books/anthropic-multi-agent/` · `~/.agents/skills/multi-agent/SKILL.md` | 能设计 100% 真依赖的 `Skill Dependency` 反事实测试，并把个人顶配 Agent 治理体系抽成伙伴零门槛复用的标准下限包 |
