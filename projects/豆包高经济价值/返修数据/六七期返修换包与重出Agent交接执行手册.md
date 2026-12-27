# 六七期返修换包与重出 Agent 交接执行手册

> **适用对象**：任何接手「豆包高经济价值 · 第六/七期 C/B 端返修（共 `249` 题）」材料分级、组合包组装、整包脱敏、换包建题、`.51` 重出或飞书同步的零记忆 Agent。  
> **单一真源**：[`返修材料包执行台账.json`](返修材料包执行台账.json)  
> **同步脚本**：[`sync_repair_ledger.py`](sync_repair_ledger.py)

---

## 一、硬铁律与强制实时更新协议（开工必读）

1. **必须实时更新，严禁攒到最后补账、严禁手工改 Excel**：
   - 本目录两份 `.xlsx`/`.csv` 与 [`六七期材料包强度逐包审定与组合替换清单.md`](六七期材料包强度逐包审定与组合替换清单.md) **全部由 `sync_repair_ledger.py` 从单一真源 `返修材料包执行台账.json` 原子重建**。
   - 任何 Agent 在以下**任意一个节点完成时，必须立即回写台账并执行 `--rebuild --verify`**：
     1. 开始处理某批题（分级/选包）：`待处理` → `分级与选包中`
     2. 创建组合材料包（`library bundle create`）：`分级与选包中` → `已组包待脱敏`（同步填入 `exec_new_source_id` / `exec_new_source_name`）
     3. 组合包整包脱敏或新基础包就绪、完成建题换包：`已组包待脱敏` → `已换包待重出`（同步填入 `exec_new_workflow_id`）
     4. 派发 `.51` 步骤 4 出题/重出：`已换包待重出` → `重出运行中`
     5. 重出完成、待质检/待提交飞书：`重出运行中` → `已重出待提交`
     6. 飞书同步回执 `status=succeeded` 且 `verification.status=passed`：`已重出待提交` → `已提交飞书`
     7. 遇阻/需人工拍板：`阻塞待拍板`（必须在 `--note` 写明阻塞原因、失败 ID 与需要用户决策的选项）
2. **6 条执行硬红线**：
   - **禁止绕过 HTTP API 直连 PG/SQLite**（统一走 `http://127.0.0.1:3700` 或 `bun run ai-distill`）。
   - **禁止擅自修改** `projects/豆包高经济价值/skill/`（现行 `.51`）。
   - **禁止用正则、字数、词频或比例阈值代码评判材料难度或内容质量**（分级与出题质量判断一律由智能体阅读裁决）。
   - **严禁跨题重复绑定新材料包/组合包或新 `workflow_id`**（`sync_repair_ledger.py` 已内置全局唯一性硬校验）。
   - **保护 `18` 道已过/满足 FDE 题**：`15` 题 `已完成无需操作` + `3` 题 `待核AI率申诉`（`[015]` 李娜、`[023]` 杨政、`[152]` 龙腾），脚本默认拦截把它们改为换包。
   - **飞书提交字段白名单与不可删除红线**：只能修改指定的 `8` 个字段（`任务名称`、`任务类型`、`prompt`、`输入附件`、`考点rubric`、`作答思路`、`标准答案-文本`、`标准答案-附件`[无标答附件则不管]）以及 `题目是否完成`（两遍独立核查均 `PASS` 后默认待用户批准再改；若用户已明确授权直接改则无需逐个请示，直接改并回账）；**禁止以任何理由删除飞书表内任何一行记录或任何一列字段**。
   - **派发前必查实时空槽并单波吃满**：调用 `bun run ai-distill queue show --json` 核查可用 `agent` / `api` 槽位，合法任务数 `≥` 空槽数时必须 100% 满槽并发派发。

---

## 二、完整系统坐标与必读资源表（零猜测）

### 2.1 项目 UUID 与防越界清单

| 项目名称 | UUID | 用途 / 边界 |
| --- | --- | --- |
| `豆包高经济价值 - 第六期` | `c16164a7-efff-4a7a-bceb-1990cb0b3ec9` | 正六期源题参照（只读对照） |
| `豆包高经济价值 - 第七期` | `d1cb65a1-7b73-4380-99ed-c7caa9fa481b` | 正七期源题参照（只读对照） |
| `豆包高经济价值-返修 - 第六期` | `4e3073d6-53a5-4aab-8db1-3af7a04e9a08` | **目标返修六期** |
| `豆包高经济价值-返修 - 第七期` | `a71f5e4b-413a-4df4-ba07-eef94387ebb7` | **目标返修七期** |
| `豆包高经济价值-返修 - 第六期二次返修` | `ebca0b66-7ad5-4672-a04f-795afa86563e` | **当前二次返修六期实跑目标期次（`.51.6` + AGY）** |
| `豆包高经济价值-返修 - 第七期二次返修` | `9ecdf87d-9a1a-46f9-8061-e29126ae104e` | **当前二次返修七期实跑目标期次（`.51.6` + AGY）** |
| `豆包高经济价值 - 第五/八/九期` | `315407cd-...` / `6eb9d559-...` / `68619f74-...` | 禁止混入本次返修 |
| `豆包高经济价值-返修 - 第五/九期` | `571cc32c-...` / `49b77a2d-...` | 禁止混入本次返修 |

### 2.2 飞书表与外部材料坐标

| 对象 | 精确标识 / 路径 | 说明 |
| --- | --- | --- |
| 飞书 Base（内部中转） | `FCCjbpaXJaXl4wsAv1LcjKw9nqd` | 返修主 Base |
| 六期返修表（内部中转） | `tbl58ye4r7Nozf4D` | `103` 行（`102` 有效 + `1` 末尾空白废行 `reczz28bsNMK3Vfv`；`唐靖松` `6` 题漏入此表） |
| 七期返修表（内部中转） | `tblu18QtZqY9xoSF` | `141` 行（含 `2` 条标 `X`、`8` 条空归属；C7 CSV 另含 `陈媛媛` 同题双提） |
- **浏览器账号硬映射（严禁混用）**：**C 端账号统一使用 `jack`（`Profile 1`）浏览器账号；B 端账号统一使用 `jac`（`Profile 3`）浏览器账号。**

| 官方第六期 C 端提交表（C1） | https://bytedance.larkoffice.com/base/ZM7ubVmoLadwUpsoZr9ccpJbnOe?table=tblSPcVVWXWIASY6&view=vewGp3Hg7f | `Profile 1`｜`1219质检结果`、`高经济六期出题一表` |
| 官方第六期 C 端提交表（C2） | https://bytedance.larkoffice.com/base/Nz6MbgiVoa8VeqsiIwpcYL11nAe?table=tblFEeR9tJTuL7OA&view=vewgflIgSb | `Profile 1`｜0 题 |
| 官方第七期 C 端提交表（C1） | https://bytedance.larkoffice.com/base/M0yfbV9vXad52psxS8GcuLUrngY?table=tblr6wfSTn92c9hT&view=vewgflIgSb | `Profile 1`｜`1219一次质检结果表` |
| 官方第七期 C 端提交表（C2） | https://bytedance.larkoffice.com/base/EWnLbm2quaFJbzs1iZYcCgWpnhO?table=tblJISnloMCApJbB&view=vewgflIgSb | `Profile 1`｜`1219第一次质检结果` |
| 官方第六期 B 端提交表（B高经六出题表） | https://bytedance.larkoffice.com/base/XQQrby4nNaD8IusCyjOcV920nWb?table=tblTQmffBokxPSBt&view=vewerxGufK | `Profile 3`｜`1219质检结果`（72 题，已实测补全） |
| 官方第七期 B 端提交表（七B高经七出题表） | https://bytedance.larkoffice.com/base/ZPdMbKnh3aM2BZsiJGlc4bm2nIf?table=tblE4PRKwj4nnLuz&view=vewgflIgSb | `Profile 3`｜`第一次质检结果`（92 题，已实测开放） |
| 本地 HTTP API / CLI | `http://127.0.0.1:3700` / `bun run ai-distill` | 所有写操作走 CLI 或 HTTP API，写超时绝不换键重发 |
| 新基础包批次 | `source_batch=wx-20261222-b1` | `180` 份已提取未脱敏基础包（`292` 文件，`material_grade=null`） |
| 备用补提原件目录 | `/Users/jack/Desktop/材料` | 剩余约 `242` 份未提取唯一案件（不足 `137` 缺口时补提 `wx-20261222-b2`） |

### 2.3 必读仓库 Skill（开工按需读取）

- 工作流主操作：[skill/SKILL.md](../../../skill/SKILL.md)、[skill/MAP.md](../../../skill/MAP.md)
- 组合材料包：[toolSkills/material-bundle-composer/SKILL.md](../../../toolSkills/material-bundle-composer/SKILL.md)
- 满槽并发补位：[toolSkills/materials-full-capacity-dispatch/SKILL.md](../../../toolSkills/materials-full-capacity-dispatch/SKILL.md)
- 飞书同步与领题：[toolSkills/feishu-operations/SKILL.md](../../../toolSkills/feishu-operations/SKILL.md)
- 豆包复测与评分：[toolSkills/doubao-answer-review/SKILL.md](../../../toolSkills/doubao-answer-review/SKILL.md)
- 残留审查：[toolSkills/ai-trace-review/SKILL.md](../../../toolSkills/ai-trace-review/SKILL.md)

### 2.4 本目录全量产物导航（所有返修相关文档统一沉淀在本目录）

- **单一真源台账**：[`返修材料包执行台账.json`](返修材料包执行台账.json)（`249` 条全量记录 + `22` 组 SHA-256 碰撞 + 实时统计）
- **实时同步脚本**：[`sync_repair_ledger.py`](sync_repair_ledger.py)
- **替换与组合全景清单**：[`六七期材料包强度逐包审定与组合替换清单.md`](六七期材料包强度逐包审定与组合替换清单.md)
- **12-20 官方答疑纪要与提交红线**：[`20261220_六七期官方答疑纪要与提交红线.md`](20261220_六七期官方答疑纪要与提交红线.md)
- **飞书返修提交与双层核查操作规范（账号清单/拟人节律/零心智复核）**：[`飞书返修提交与双层核查操作规范.md`](飞书返修提交与双层核查操作规范.md)
- **C 端核查总表（`85` 题 / `71` 列 / `5` Sheet）**：[xlsx](C端/C端_六七期全量题目与材料包锁定核查表.xlsx) / [csv](C端/C端_六七期全量题目与材料包锁定核查表.csv)（作战请看 Sheet 4 `40` 题）
- **B 端核查总表（`164` 题 / `71` 列 / `5` Sheet）**：[xlsx](B端/B端_六七期全量题目与材料包锁定核查表.xlsx) / [csv](B端/B端_六七期全量题目与材料包锁定核查表.csv)（作战请看 Sheet 4 `97` 题）

---

## 三、5 阶段端到端标准作业流水线

### Stage 0｜环境核验与存量账表收口（未获授权不做破坏性删除/飞书批量写）

1. 检查服务与实时队列：
   ```sh
   bun run ai-distill system health --json
   bun run ai-distill queue show --json
   ```
2. 向用户确认/收口 4 类存量异常（未授权先标 `阻塞待拍板` 或只读记录）：
   - PG `返修六期`（`4e3073d6-...`）`7` 条未同步多余同包副本；
   - 飞书 `tbl58ye4r7Nozf4D` 末尾空白废行 `reczz28bsNMK3Vfv` 与 `唐靖松` `6` 题补录；
   - 飞书 `tblu18QtZqY9xoSF` 的 `2` 条标 `X`（归属黄琴/傅祥林）与 `8` 条空归属；
   - `3` 道满足 FDE 的 AI 率可申诉题（`[015]`、`[023]`、`[152]`）。

### Stage 1｜`wx-20261222-b1`（`180` 份）统一分级与画像

1. 列出批次全部基础包：
   `GET http://127.0.0.1:3700/api/material-library/packages?source_batch=wx-20261222-b1&page=1&page_size=200`
2. 并发派智能体逐包阅读正文，按 `L1–L5` 确定 `material_grade` 及克制的 `package_profile`（严禁用正则/字数阈值脚本代替分级）；
3. 带 `If-Match` 调用 `bun run ai-distill library package update` 或 `PATCH /api/material-library/packages/:id` 写回数据库；
4. 盘点原生 `L4/L5` 强单包数与需 `2–3 合 1` 组合的中弱基础包数；若最终可用总包数 `< 137`，继续从 `/Users/jack/Desktop/材料` 剩余约 `242` 份补提 `wx-20261222-b2`。

### Stage 2｜组合材料包组装与整包脱敏（承接 `P1需组合 75` + 部分 `P0必换`）

1. 先读取 [`toolSkills/material-bundle-composer/SKILL.md`](../../../toolSkills/material-bundle-composer/SKILL.md)；
2. 从**未脱敏**基础包选材（严禁修改或删除基础包）：
   ```sh
   bun run ai-distill library bundle templates --json
   bun run ai-distill library bundle inspect --help
   bun run ai-distill library bundle create --help
   ```
3. **当场回写台账**：`--status 已组包待脱敏 --target-mode "新库组合材料包(bundle)" --new-source-id <BUNDLE_UUID> --new-source-name <名称> --rebuild --verify`；
4. 使用**组合包自身 `revision_id`** 发起满槽整包化名脱敏（`bun run ai-distill library job start --help`），核对 `agent` / `api` 槽位吃满。

### Stage 3｜`137` 题换包建题 + `94` 题保留原包按 `.51` 重出

1. 先核查目标返修期次的加载策略（确认是否放开 `allow_bundle`）：
   ```sh
   bun run ai-distill project materials policy --project 4e3073d6-53a5-4aab-8db1-3af7a04e9a08 --json
   bun run ai-distill project materials policy --project a71f5e4b-413a-4df4-ba07-eef94387ebb7 --json
   ```
2. **优先顺序**：
   - **第一批（`P0必换 62` 题 = C 端 `23` + B 端 `39`）**：原包彻底作废，用新库 `L4/L5` 强单包（`project materials onboard`）或组合包（`load-bundle` + `bundle-question`）新建题目；
   - **第二批（`P1需组合 75` 题 = C 端 `17` + B 端 `58`）**：用新组合材料包建题（注意核查清单 2.1 节 `13` 个同案源簇，如 `[045]+[083]` 可评估合并，`[117]/[142]`/`[245]` 严禁拆出单跑）；
   - **第三批（`保留原包重出提质 94` 题 = C 端 `32` + B 端 `62`）**：无需换包，直接基于原 `package_id` 按 `.51` 重出；特别注意 `[039]`（剔除前 28 页王建铭案避免混案）、`[064]`（剔除前 6 页乱码摘要残留）等单包审读提示。
3. 每次建题/派发拿到新 `workflow_id` 后**立刻回写台账**（`已换包待重出` → `重出运行中`），全程用 `dispatch pipeline` / `step dispatch` 吃满可用槽位。

### Stage 4｜质检、飞书同步与台账收口

1. 检查出题产物、`workflow delivery show` 与残留核查；
2. 获授权后执行飞书同步（核对回执 `status=succeeded` 且 `verification.status=passed`）；
3. **实时回写**为 `已提交飞书`，最后运行 `python3 projects/豆包高经济价值/返修数据/sync_repair_ledger.py --rebuild --verify` 完成全盘对账。

---

## 四、实时更新脚本即抄即用命令

### 4.1 单条实时更新

```sh
python3 projects/豆包高经济价值/返修数据/sync_repair_ledger.py \
  --global-idx 92 \
  --status 已换包待重出 \
  --target-mode "新库组合材料包(bundle)" \
  --new-source-id "<NEW_BUNDLE_OR_PKG_UUID>" \
  --new-source-name "<新包名称>" \
  --new-workflow-id "<NEW_WORKFLOW_UUID>" \
  --updated-by "agent-name" \
  --note "已完成换包建题，脱敏ID=..." \
  --rebuild --verify
```

### 4.2 批量 JSON 更新（`patch.json`）

```json
[
  {
    "global_idx": 92,
    "exec_status": "已组包待脱敏",
    "exec_target_mode": "新库组合材料包(bundle)",
    "exec_new_source_id": "<BUNDLE_UUID_1>",
    "exec_new_source_name": "组合包-例1",
    "exec_updated_by": "codex-worker-1",
    "exec_evidence_note": "已由wx-20261222-b1两包组合创建"
  },
  {
    "workflow_id": "<OLD_REPAIR_WF_UUID>",
    "exec_status": "阻塞待拍板",
    "exec_updated_by": "codex-worker-1",
    "exec_evidence_note": "飞书t7未分配领题人，待确认归属"
  }
]
```

```sh
python3 projects/豆包高经济价值/返修数据/sync_repair_ledger.py \
  --update-json /path/to/patch.json \
  --rebuild --verify
```

### 4.3 仅重建与校验

```sh
python3 projects/豆包高经济价值/返修数据/sync_repair_ledger.py --rebuild --verify
```

### 4.4 合法枚举速查

- `exec_status`：`待处理` | `分级与选包中` | `已组包待脱敏` | `已换包待重出` | `重出运行中` | `已重出待提交` | `已提交飞书` | `待核AI率申诉` | `已完成无需操作` | `阻塞待拍板`
- `exec_target_mode`：`维持原包不变` | `原包按.51重出` | `待定（优先新库组合材料包）` | `待定（新库L4/L5强单包或组合材料包）` | `新库L4/L5强单包` | `新库组合材料包(bundle)` | `站内同源合并补强`

---

## 五、授权边界与挂起规则

- 批处理与省 Token 分工（**优先 0-Token 后台守护进程替代高频 Agent 定时任务**）：
  - **可自动化（0-Token 本机后台脚本 / Worker 持久 DAG）**：队列容量探测、脱敏/Step 4 满槽滚动补位、完成状态对账、台账重建与校验门禁——仅在全部终态、校验报错或遇需 LLM 决定的失败时退出唤醒主 Agent；
  - **不可放进高频 cron**：`3` 分钟唤醒主 Agent 空转轮询（会反复重送整段对话历史浪费 Token）、需要深度通读原文的自由选材/组包/定级/根因诊断（应单次或事件驱动完成），以及删包/改策略/飞书同步等不可逆操作（必须人工授权）；
  - **当前增强标准**：未出题的 `<170` 页薄组合包按 [`GRADING.md`](../../../server/material-library/GRADING.md) 由 Agent **自由分析案情重构为 `>=170` 有效页强包（严禁套固定模板，优先 `custom`）**，保存后先整包 `aliases` 脱敏，完成后**直接派发 `.51.6` 出题**（材料整理 `prepare` 已于 2026-12-22 起全环境暂时废弃）。

以下动作**必须先取得用户明确授权**，未获授权前对应条目须在台账标记 `阻塞待拍板` 并写明原因：
- 批量修改/补录/删除飞书 Base（`FCCjbpaXJaXl4wsAv1LcjKw9nqd`）记录；
- 删除或软删历史 PostgreSQL 工作流（如返修六期 `7` 条多余同包副本）；
- 启停或重启本地服务 / Worker，或修改现行期次配置（如 `allow_bundle`、出题 Skill）；
- 发起大批量计费模型调用或超出当前授权批次的提取任务。
