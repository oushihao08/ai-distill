<!-- 文件职责：约束 AI 与维护者在 ALE 项目目录中的出题、环境构建、评分、标定与交付边界。 -->
# ALE 项目：AI 协作与工作事实

适用于 `projects/ALE/` 主项目及各期工作流。本文件说明本地规则来源、Skill 入口、执行契约与验证边界；项目状态、题目数量及运行结果须查当前工作台 API 或实际交付目录，不能从本文推断。

## 规则与入口导航

- **项目权威需求基线**：[`materials/ALE数据交付标准.md`](materials/ALE数据交付标准.md)（2026-11-27 同步自正式订单版《ALE 数据交付标准》，取代原 2026-10-19 需求沟通 v1 稿）。未涵盖技术细节以甲方书面提出并经双方确认为准。
- **Agent 出题与任务包构建方法**：沙盒出题一律优先读取本次任务挂载的 `input/project-context/skill/SKILL.md`（Order v2 统一传 `skill_path` 使用多垂类 `skills/legal/SKILL.md` 或 `skills/life_science/SKILL.md`；根目录 `skill/SKILL.md` 为历史 v1 冻结兼容目录，受规则指纹保护不得随意改动），严禁跨目录混读其他 Skill。`materials/`、`skill/` 与 `skills/` 参与指纹计算，**禁止**在其内部或题目附件目录放置临时文件、运行日志或无关说明。
- **交付与质检工具链**：见 [`scripts/README.md`](scripts/README.md)。
  - 工作台第 8 步归档钩子：`scripts/delivery.ts`（由 `server/publishing/project-delivery.ts` 按项目名 `ALE` 自动识别并独立子进程调用）。
  - 单题全量质检与单因子反例核验：`scripts/verify-task.ts`。
  - 批次组包与哈希签名：`scripts/batch-package.ts`（支持 `--project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>` 直接从期次已归档产物组包）。

## 零记忆 `<30s` 流水线标准 SOP 与满槽单波并发铁律

1. **三步零记忆标准 SOP（推进整期或新建题全链路首选，禁止手写清单或逐题串行等）**：
   ```sh
   # 1) 启动流式持久化流水线（默认跳过已归档与已过门禁项，锁死 formal_5plus1 = 6 槽齐发，串联 ale_verify_gate -> ale_calibrate_8plus1 -> 归档）
   bun run ai-distill dispatch pipeline --project <UUID> --all --json
   # （本地原件直通新建题全链路：--source-dirs projects/ALE/raw-materials/包01,... --skill-path life_science|legal）

   # 2) 巡检进度或有界等待（最长 24h，默认 6h；超时返回退出码 3 不中断后台运行）
   bun run ai-distill dispatch show --batch <BATCH_UUID> --summary --json
   bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json

   # 3) 买方标准整批封包与双向 SHA-256 核验
   bun projects/ALE/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
   ```
   - 区分命令职责：`dispatch` 驱动服务端 Worker 持久化有向无环图；`batch create`（`cli/batches.ts`）仅生成本地静态切片文件，不触发后台执行。
2. **单波全量并发，严禁拆波试探**：运行 ALE 标定时（持久化数据库步骤键保留历史名 `ale_calibrate_8plus1`，旧版 v1 本机 `8+1` 11 槽已彻底退役下线，统一采用 Order v2 离线容器隔离标定）：
   - **`formal_5plus1`（默认）必须单波原子齐发全部 `6` 个槽位（5 路标定 + 1 路对照同波启动，`max_parallel_subruns = 6`）**；
   - `formal_5` 一次齐发 `5` 槽；`sample_3plus1` 一次齐发 `4` 槽；`sample_3` 一次齐发 `3` 槽。
   - **严禁**先跑 3 个再跑 2 个、严禁压低 `max_parallel_subruns` 拆波串行等待、严禁等标定跑完才串行发对照。成本止损由内置早停（超上限 / `≥3/5` 超时熔断立即 `early_stop_failed` 撤单）保障。
3. **三路故障恢复决策表**：
   - **仅修补 `tests/grade.py` 或评分容差（题面与输入卷宗未改）**：运行 `bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --regrade-only --json`（自动跳过 `ale_verify_gate` 保护已落盘轨迹，0 模型调用秒级重评并衔接归档）。
   - **容器/基建偶发报错、超时熔断或抽测升正式 `5+1`（题包未变）**：运行 `bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --reset-failed --json`（仅对失败或抽测项传 `reset_failed: true` 单波满槽重跑）。
   - **题面、参考解或难度立意不达标（`0/5` 无解、`4–5/5` 过易或 `ale_verify_gate` 结构阻断）**：修订方向或生成返修建议后重跑步骤 4（`step dispatch author_question --skill-path legal|life_science` 或 `dispatch pipeline --from auto`），自动使旧定制步骤失效并重走全链路。

## 六道硬性状态边界（防止误报完成度）

报进度与写质检记录时，必须严格区分以下六个独立状态，**严禁**用前序成功冒称后续通过：

1. **题包与元数据静态成稿**：`task.toml`、`task_card.json`（含 `software[]`/`requiredSystemPackages[]`/`agentMustDo[]` 3–9 项且不入题面）、`instruction.md`（≥500 字符）、`tests/test.sh`、`environment/`、`solution/` 文件齐备且通过契约/隔离/相似度（5-gram Jaccard `< 0.60`）静态检查。
2. **固定镜像环境、3/3 参考解与专业软件 4 重门控通过**：在锁定镜像（Linux 容器 `agentslastexam/ale-ubuntu22-docker:v1.1` 指定 digest，Linux VM `ale-ubuntu22-v1.1.qcow2`，Windows `ale-win10-v1.1.qcow2`）中实跑构建/启动/重置 → 空提交得分恰为 `0` → 参考解在 **3/3 全新环境**均恰为 `1`（满分）→ 声明的 ≥1 款专业软件（排除纯 Python/NumPy/pandas/SciPy/matplotlib）通过声明、安装校验、轨迹调用与**移除失败/恢复满分** 4 项检查 → 作弊与错误答案探针全部拒绝、合法等价解通过。
3. **5 次难度校准合格**：最终冻结版本使用书面固定配置（方案 A：`Fable-5.2` `high`/`xhigh` + Claude Code；方案 B：`GPT-6.1-Sol` `high`/`xhigh` + Codex）独立运行**恰为 5 次**（不接受 3 次、8 次或其他次数；全量保留至 `trajectories/run_<NNN>/messages.json + metadata.json`，保留训练字段），成功次数严格落在 **1–3 次（20%–60%）**（成功须恰得奖励 `1` 且硬性标准全过），超时 `< 3/5`，且平均每次运行 ≥10 次工具调用、≥128,000 `cl100k_base` 去重逻辑轨迹 token、≥5 次专业软件调用。任何影响结果的修订使旧校准立即失效。
4. **可解性独立验证与 7 份逐题证据齐备**：至少 1 条无人工辅助的真实成功运行经同版本校验器复验且附科学正确性独立证据，零作弊/泄露/奖励攻击，并落盘完整 7 份逐题证据 JSON（`preflight`、`software_gate`、`rubric_map`、`solvability`、`negative_controls`、`calibration`、`env_reproduce`）。
5. **批次组包与哈希校验完成**：生成 `manifest.json`、`checksums.sha256`、`images.json`、`rights/`、`reports/`（去重/污染/领域覆盖/资源统计及可复算脚本），无 LFS 指针、无占位文件、无软链逃逸，ZIP 内外 SHA-256 双向核验一致。
6. **甲方预审（30–50 会话试点批次）与正式复测验收**：签署后 7 日内提交 30–50 会话试点批次待甲方书面确认后方可量产；甲方执行全量静态与运行时审查及分层难度复测，双方书面确认接收（供方自称 `final` 不触发接收）。

## 安全与红线

- 严禁将 `tests/`、`solution/`、参考输出或私有评分资产挂载/打入 Agent 执行期可见区。
- 严禁修改测试/评分器、伪造轨迹或软件输出、删减失败记录、使用通用脚本替代已声明专业软件，或将非 5 次校准混入正式交付轨迹（若内部执行辅助第 6 路诊断，严禁打入交付 `trajectories/`）。
- 严禁触碰 P0 级红线（污染、泄漏、奖励攻击、伪造轨迹或软件输出、权利欺诈），触发将导致拒收不付款并暂停同类结算。
- 不在仓库提交 `.env`、API 密钥、私有模型凭据或未授权商业机密。
