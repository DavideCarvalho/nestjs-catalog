export {
  type AbandonedRunLog,
  type AbandonedRunStore,
  type AbandonedScan,
  abandonedRunMessage,
  askEngineAboutRun,
  closeAbandonedAttempts,
  closeRunsTheEngineHasFinished,
  type EngineRunView,
  type EngineVerdict,
  engineRunView,
  lostRunMessage,
  ORPHAN_SCAN_LIMIT,
  RECONCILE_SCAN_LIMIT,
  type ReconcileOutcome,
  type ReconcileScan,
} from './abandoned-runs';
export {
  allowlistedCodeEnv,
  CATALOG_PIPELINE_ENVIRONMENT,
  type CatalogEnvironmentNameResolver,
  type CodeEnvResolution,
  codeContext,
  namedEnvironment,
} from './code-context';
export {
  carriesUrlPassword,
  REDACTED_SECRET,
  redactConfigSecrets,
  redactConnection,
  redactConnector,
  restoreRedactedSecrets,
} from './config-secrets';
export { ConnectionChecker } from './connection-checker.service';
export {
  CONNECTOR_RUN_STEP,
  type ConnectorRunStepInput,
  type ConnectorRunStepOutput,
  ConnectorRunSteps,
} from './connector-run.steps';
export {
  CONNECTOR_RUN_WORKFLOW,
  type ConnectorRunInput,
  ConnectorRunWorkflow,
} from './connector-run.workflow';
export { ConnectorRunnerService } from './connector-runner.service';
export {
  CATALOG_SCHEDULER_ENABLED,
  ConnectorScheduler,
} from './connector-scheduler.service';
// Everything, deliberately. This surface is how a host declares what it expects
// of a load — the deletion strategy for a type and the bound a snapshot may not
// shrink past — and a hand-maintained list is how the catalog package's barrel
// came to export an interface without the two types its one method takes.
// Nothing here is internal: a host that cannot name `CATALOG_LOAD_EXPECTATIONS`
// cannot bind it, and a token nobody can bind is a feature nobody can switch on.
export * from './load-expectations';
export { createPipelineController } from './pipeline.controller';
export {
  CATALOG_PIPELINE_TOKENS,
  CatalogPipelineModule,
  type CatalogPipelineModuleOptions,
} from './pipeline.module';
export {
  describeStoredUnpublishableNames,
  identifierRefusal,
  isUnpublishableName,
  type NamedProperty,
  refuseUnpublishablePropertyNames,
} from './property-names';
export { createPublishController } from './publish.controller';
export { type PublishedType, PublishService } from './publish.service';
export { refuseUnusableRelations } from './relation-shape';
export { AbandonedRunReconciler, CATALOG_RECONCILE_RUNS } from './run-reconciler.service';
export {
  type ColumnConfidence,
  type ConnectorSchemaDiscovery,
  columnsFromSqlDescription,
  type DiscoveredColumn,
  type DiscoverSchemaInput,
  type DiscoveryBasis,
  type DiscoverySource,
  discoverSourceSchema,
  driftFrom,
  flagUnusableNames,
  SAMPLE_LIMIT,
  type SchemaDrift,
} from './schema-discovery';
export {
  CATALOG_PIPELINE_DURABILITY_DETAIL,
  CATALOG_PIPELINE_EM,
  CATALOG_PIPELINE_REGISTRY,
  CATALOG_PIPELINE_SCOPE,
  type CatalogPipelineEmResolver,
  type CatalogPipelineRegistry,
  type CatalogPipelineScope,
  passthroughScope,
} from './seams';
export {
  ARCHIVE_MANIFEST_NAME,
  ARCHIVE_PART_NAME,
  ARCHIVE_ROW_GROUP_ROWS,
  type ArchiveColumn,
  type ArchiveSink,
  type ArchiveStore,
  type ArchiveTally,
  archiveColumns,
  archivePathFor,
  archiveSnapshot,
  isTextEncodedScalar,
  localArchiveStore,
  parquetTypeFor,
  readArchiveManifest,
  readArchivePart,
  type SnapshotArchiveManifest,
} from './snapshot-archive';
export {
  type EvictedSnapshot,
  type EvictionSweep,
  type EvictSnapshotInput,
  evictSnapshot,
  evictSnapshots,
  planSnapshotEviction,
  SNAPSHOT_EVICTION_SCAN_LIMIT,
  type SnapshotEvictionPlan,
  type SnapshotRetention,
  selectSnapshotsToEvict,
  verifyArchiveForEviction,
} from './snapshot-eviction';
export {
  applyConnection,
  describeSql,
  type FetchResult,
  type RecordStream,
  resolveSecret,
  SOURCES,
  type SqlDescription,
  type SqlDialect,
  type SqlFieldDescription,
  type StreamedFetchResult,
  toBufferedFetchResult,
  toFetchResult,
  toRecordStream,
  zeroRowStatement,
} from './sources';
export {
  type CallableWorkflowList,
  type WorkflowDurability,
  WorkflowLauncher,
} from './workflow-launcher.service';
export {
  WORKFLOW_CALL_CHECK_STEP,
  WORKFLOW_FINISH_STEP,
  WORKFLOW_NODE_STEP,
  WORKFLOW_PLAN_STEP,
  type WorkflowCallCheckInput,
  type WorkflowCallCheckResult,
  WorkflowRunSteps,
} from './workflow-run.steps';
export {
  CATALOG_WORKFLOW_RUN,
  type CatalogWorkflowRunInput,
  type CatalogWorkflowRunOutput,
  CatalogWorkflowRunWorkflow,
} from './workflow-run.workflow';
export {
  stageRefsFor,
  type WorkflowCallTarget,
  type WorkflowFinishInput,
  type WorkflowPlanEntry,
  type WorkflowPlanResult,
  WorkflowRunnerService,
} from './workflow-runner.service';
export {
  type CanvasWorkflowInput,
  type CanvasWorkflowRun,
  toGraph,
  toRunView,
} from './workflow-view';
export {
  assertMayWriteTypes,
  committedTypes,
  requirePrincipal,
} from './write-grants';
