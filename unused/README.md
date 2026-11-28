<!-- 文件职责：标记已退出当前主流程但仍保留的历史资料目录。 -->
# 历史保留区

本目录存放不再作为当前工作流入口的历史文件。保留它们用于追溯，不代表当前代码继续读取或支持其旧结构。确认引用关系后再决定迁移或删除。

## 子目录说明

| 子目录 | 来源 | 用途与边界 |
| --- | --- | --- |
| `workflow/` | 早期工作流草稿 | 历史结构留档，不参与当前服务端或前端流程 |
| `legacy-skill-backups/` | 自 `projects/豆包高经济价值/skill copy`（`豆包高经济价值__skill-copy`）、`projects/Work法律全场景/skill-c`（`Work法律全场景__skill-c`）、`projects/Skill Dependency/skill c`（`Skill_Dependency__skill-c`）经 `git mv` 无损迁入 | 历史手工 Skill 备份对照留存，消除 `projects/<主项目>/` 下与正式 `skill/` 并列的混淆目录；工作台与出题流程不读取 |

