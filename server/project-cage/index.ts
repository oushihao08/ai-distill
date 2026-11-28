/**
 * 职责：多项目笼子隔离底座（Project Cage）公共导出门面。
 * 主要公开入口：`ProjectCage`、`defineProjectCage`、`writeStandardDeliveryManifest`、`readStandardDeliveryArchive`、`inspectDeliveryPackageMeta`、`normalizeDocxZipDeterministic`、`buildDeterministicMaterialDocx`、`resolveCagedInputMaterials`、`runCagedPreAuthoringLock`、`syncProjectCageTools`、`syncAllWorkspaceCageTools`、`ensureCageToolsSyncedForAuthoring`。
 */
export * from './cage-tools-sync';
export * from './contract';
export * from './delivery-receipt';
export * from './deterministic-materials';
export * from './pre-authoring-lock';
