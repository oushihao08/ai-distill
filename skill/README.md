# ai-distill-workflow

本目录为仓库唯一工作流操作 Skill（`.agents/skills/ai-distill-workflow` 软链接至此），与 `toolSkills/*` 专项工程工具及 `projects/<项目>/skill(s)/` 出题作者内容规范严格分离；工程修改与四同步门禁见根 [`AGENTS.md`](../AGENTS.md)。

| 文件 | 用途 |
| --- | --- |
| [SKILL.md](SKILL.md) | Agent 工作流执行入口：**实时槽位必吃满与单波并发铁律**、`<30s` `dispatch pipeline` 三步 SOP、通道与双源建题、交付前零空白材料导出、六大主项目交付矩阵与三路恢复规则 |
| [MAP.md](MAP.md) | 稳定步骤 `ordinal`、全量服务端 HTTP 路由、CLI 命令全表与代码/CLI/文档同步修改定位地图 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Skill / CLI / API / project-cage / run-group / worker 分层、状态判定边界与扩展准则 |
| [REMOTE.md](REMOTE.md) | 经 SSH 隧道调用远程服务器执行材料提取/脱敏与 API 通道任务的前置及步骤 |

核心边界：细粒度读取可直调本机 `http://127.0.0.1:3700` HTTP API，持久流水线、材料上车、交付前导出或用户指定命令行时使用 CLI（`bun run ai-distill [<前缀>] --help`）；**凡待执行任务数 `≥` 实时可用空槽必须 100% 吃满槽位，多槽组（如 ALE 默认 `formal_5` 5 槽、初牛 `formal_3models` 3 槽）必须单波齐发严禁拆波**；任何路径均严禁直连 PostgreSQL 或 SQLite 改写状态。
