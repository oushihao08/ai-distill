# Agent 项目工具与操作入口

`skills/ai-distill-workflow` 软链接到根目录 `skill/`，其余 `skills/*` 软链接到 `toolSkills/*`（维护时直接编辑目标文件，保持 `.agents/skills/*` 软链接不变）。业务 CLI 在根目录 `cli/`（零记忆流水线首选 `bun run ai-distill dispatch pipeline --project <UUID> --all --json` + `dispatch wait`）；各出题项目自己的 `projects/<项目>/skill/` 或 `skills/*` 是出题作者内容规范，不能混用。
