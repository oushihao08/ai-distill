/**
 * 职责：ALE（目录 `projects/阿里ALE`，持久化 `project_key = "ALE"`）项目身份归一化策略。
 * 主要公开入口：`ALE_PROJECT_KEY`、`registerAleSteps()`，由 `server/lifecycle/steps.ts` 显式装配。
 * 边界：同时兼容历史 `parent_name = "ALE"` 与重命名后 `parent_name = "阿里ALE"` / `workspace_path = ".../projects/阿里ALE"`，不误命中 `ALE专家出题` 或 `百度ALE多行业`。
 */
import { basename } from 'node:path';
import type { ProjectKeyRegistry } from '../project-registry';
import type { ProjectIdentity } from '../step-types';

export const ALE_PROJECT_KEY = 'ALE';
const ALE_ALIASES = new Set(['ALE', '阿里ALE']);

function isAleLabel(raw?: string | null): boolean {
  const clean = typeof raw === 'string' ? raw.trim() : '';
  if (!clean) return false;
  for (const alias of ALE_ALIASES) {
    if (
      clean === alias ||
      clean.startsWith(`${alias} - `) ||
      clean.startsWith(`${alias}-`) ||
      clean.startsWith(`${alias} `) ||
      clean.startsWith(`${alias}·`) ||
      clean.startsWith(`${alias}_`)
    ) {
      return true;
    }
  }
  return false;
}

function matchesAle(project: ProjectIdentity): boolean {
  if (project.parent_name && ALE_ALIASES.has(project.parent_name.trim())) return true;
  if (isAleLabel(project.project_name) || isAleLabel(project.name)) return true;
  if (project.workspace_path) {
    const base = basename(project.workspace_path.replaceAll('\\', '/'));
    if (ALE_ALIASES.has(base)) return true;
  }
  return false;
}

export function registerAleSteps(keys: ProjectKeyRegistry<ProjectIdentity>): void {
  keys.register(ALE_PROJECT_KEY, matchesAle);
}
