// Everything, deliberately. The last release exported the directory interface
// but not the two types its one method takes and returns, so the seam could be
// implemented only by a host willing to restate them — which nothing in this
// repo would have caught: no consumer compiles against the built barrel here.
export * from './catalog.access';
// The fold itself. Exported because the runner is in another package and because
// a host previewing a graph should be able to get the same answer a run will,
// out of the same code rather than out of a second implementation that agrees
// until it does not.
export {
  AggregateTable,
  type AggregateTableStats,
  aggregateInputColumns,
  WorkflowAggregateError,
} from './catalog.aggregate';
// CSV. `toCsv` is the shape it always was; `csvLines` is the one the export
// route uses, and `guardFormula` is exported because a host writing its own
// export route needs the escaping and not the framing.
export { type CsvRow, csvCell, csvLines, guardFormula, toCsv } from './catalog.csv';
export {
  CatalogProperty,
  type CatalogPropertyOptions,
  CatalogType,
  type CatalogTypeOptions,
} from './catalog.decorators';
// The environment surface: which catalog database a call is served from, and
// how a connector or a transform is promoted between them.
export * from './catalog.environment';
export {
  CATALOG_EVENT_PHASE,
  CATALOG_EVENT_PHASE_FALLBACK,
  CATALOG_EVENTS,
  CATALOG_LIB,
  type CatalogEvent,
  type CatalogEventPayloads,
  catalogEventPhase,
  channelNameFor,
  curationActor,
  emitCatalog,
  UNATTRIBUTED_PRINCIPAL_ID,
} from './catalog.events';
// The filter rule, whole. A store implementing `CatalogFilteringReadStore` needs
// the operator list to declare what it applies and `CatalogResolvedFilter` to
// read what it was handed, and a host writing its own objects route needs
// `resolveObjectFilters` — shipping the interface without them would be the same
// unimplementable seam the barrel spec above was written after. It is also on
// `/client`, because the console derives its controls from the same function.
export * from './catalog.filters';
export { CatalogModule } from './catalog.module';
export { CATALOG_OPTIONS, type CatalogModuleOptions } from './catalog.options';
export {
  type CatalogOverlayStore,
  FileCatalogOverlayStore,
  InMemoryCatalogOverlayStore,
} from './catalog.overlay-store';
export { CATALOG_OVERLAY_STORE } from './catalog.overlay-store.token';
export {
  // The aggregate vocabulary. The functions and their bounds are core's for the
  // reason every rule here is: an inspector offering a function the fold cannot
  // compute is a graph that saves and then fails inside a durable step, and a
  // form with its own copy of the identifier pattern accepts an output name the
  // server refuses, after Save.
  aggregateRefusals,
  applyReusableNode,
  CATALOG_PIPELINE_STORE,
  CATALOG_SNAPSHOT_RESERVED_NAMES,
  CATALOG_SOURCE_SNAPSHOT_KEY,
  CATALOG_SOURCE_TYPE_KEY,
  type CallableWorkflowBlock,
  type CallableWorkflowDisagreement,
  type CallableWorkflowRef,
  type CatalogCodeContext,
  type CatalogConnection,
  type CatalogConnector,
  type CatalogLoadExpectationStore,
  type CatalogLoadExpectations,
  type CatalogPipelineStore,
  type CatalogRecordTransformFunction,
  type CatalogRecordTransformInput,
  type CatalogReusableNode,
  type CatalogReusableNodeStore,
  type CatalogReusableNodeUse,
  type CatalogStageStore,
  type CatalogTransform,
  type CatalogTransformFunction,
  type CatalogTransformInput,
  type CatalogWorkflow,
  type CatalogWorkflowCapabilities,
  type CatalogWorkflowRelease,
  type CatalogWorkflowReleaseStore,
  type CatalogWorkflowStore,
  CODE_CONTEXT_CONTRACT,
  CONNECTOR_KINDS,
  type ConnectionCheck,
  type ConnectorKind,
  type ConnectorRun,
  callableWorkflowBlock,
  catalogSnapshotRefusal,
  type DeleteReconciliation,
  describeLiveVersion,
  describeVersionPin,
  isConnectorKind,
  isPipelineStore,
  isReusableNodeBody,
  isReusableNodeKind,
  isSourceFormat,
  isTransformLanguage,
  isTransformMode,
  isWorkflowAggregateFunction,
  isWorkflowAggregates,
  isWorkflowBranchLabel,
  isWorkflowCallMode,
  isWorkflowEdge,
  isWorkflowExecutionMode,
  isWorkflowFilterOperator,
  isWorkflowFilterPredicate,
  isWorkflowFilterPredicateKind,
  isWorkflowFilterValue,
  isWorkflowIfPredicate,
  isWorkflowLookupFields,
  isWorkflowLookupUnmatched,
  isWorkflowNode,
  isWorkflowNodeKind,
  isWorkflowPredicateKind,
  isWorkflowRenameColumns,
  isWorkflowRenameUnnamed,
  isWorkflowSkipReason,
  isWorkflowStatus,
  type LoadExpectation,
  liveWorkflowVersion,
  // The lookup vocabulary. `workflowLookupKey` is exported because it is the one
  // definition of when two keys are the same key, and a second copy of that
  // living in a runner or a screen is a join that agrees with itself today.
  lookupConfigRefusals,
  NODE_KIND_IS_REUSABLE,
  nodeKindIsReusable,
  REDACTED_SECRET,
  REUSABLE_NODE_KINDS,
  type ReusableNodeBody,
  type ReusableNodeKind,
  type ReusableNodeRef,
  type ReusableSinkBody,
  type ReusableSourceBody,
  type RowCountBound,
  readWorkflowCallOutput,
  recordModeRefusal,
  renameColumnRefusals,
  reusableNodeBodyOf,
  SOURCE_FORMATS,
  type SourceFormat,
  type StoredLoadExpectation,
  supportsLoadExpectations,
  supportsReusableNodes,
  supportsStagePayloads,
  supportsTransformPins,
  supportsTransformRevisions,
  supportsTransformStreaming,
  supportsWorkflowReleases,
  supportsWorkflowStages,
  supportsWorkflows,
  TRANSFORM_LANGUAGES,
  TRANSFORM_MODES,
  TRANSFORM_RUNNER,
  type TransformLanguage,
  type TransformMode,
  type TransformResult,
  type TransformRunner,
  type TransformStream,
  type TransformStreamSummary,
  transformMode,
  unreachableAggregateFunction,
  unreachableCallMode,
  unreachableConnectorKind,
  unreachableFilterOperator,
  unreachableFilterPredicateKind,
  unreachableLookupUnmatched,
  unreachableNodeKind,
  unreachablePredicateKind,
  unreachableRenameUnnamed,
  unreachableReusableNodeKind,
  unreachableSourceFormat,
  unreachableTransformMode,
  type VersionPinCopy,
  validateWorkflow,
  WORKFLOW_AGGREGATE_DEFAULT_SEPARATOR,
  WORKFLOW_AGGREGATE_FUNCTIONS,
  WORKFLOW_AGGREGATE_GROUPS_CEILING,
  WORKFLOW_AGGREGATE_JOIN_LENGTH_CEILING,
  WORKFLOW_AGGREGATE_JOIN_MAX_LENGTH,
  WORKFLOW_AGGREGATE_MAX_AGGREGATES,
  WORKFLOW_AGGREGATE_MAX_GROUP_BY,
  WORKFLOW_AGGREGATE_MAX_GROUPS,
  WORKFLOW_AGGREGATE_MAX_SEPARATOR,
  WORKFLOW_BRANCH_LABELS,
  WORKFLOW_CALL_CONTRACT,
  WORKFLOW_CALL_MODES,
  WORKFLOW_COLUMN_GAP,
  WORKFLOW_EXECUTION_MODES,
  WORKFLOW_FILTER_COLUMN_PATTERN,
  WORKFLOW_FILTER_MAX_DEPTH,
  WORKFLOW_FILTER_MAX_VALUES,
  WORKFLOW_FILTER_OPERATORS,
  WORKFLOW_FILTER_PREDICATE_KINDS,
  WORKFLOW_ISSUE_CODES,
  WORKFLOW_LOOKUP_MAX_FIELDS,
  WORKFLOW_LOOKUP_MAX_REFERENCE_ROWS,
  WORKFLOW_LOOKUP_UNMATCHED,
  WORKFLOW_NODE_HEIGHT,
  WORKFLOW_NODE_ID_PATTERN,
  WORKFLOW_NODE_KINDS,
  WORKFLOW_NODE_WIDTH,
  WORKFLOW_PREDICATE_KINDS,
  WORKFLOW_RENAME_MAX_COLUMNS,
  WORKFLOW_RENAME_UNNAMED,
  WORKFLOW_ROW_GAP,
  WORKFLOW_SKIP_REASONS,
  WORKFLOW_STATUSES,
  type WorkflowAggregate,
  type WorkflowAggregateFunction,
  type WorkflowAggregateNode,
  type WorkflowBranchLabel,
  type WorkflowCallEnvelope,
  type WorkflowCallMode,
  type WorkflowCallNode,
  type WorkflowCallOutput,
  type WorkflowColumnKnowledge,
  type WorkflowEdge,
  type WorkflowEnvPredicate,
  type WorkflowExecutionMode,
  type WorkflowFilterAll,
  type WorkflowFilterAny,
  type WorkflowFilterComparison,
  type WorkflowFilterGroup,
  type WorkflowFilterNode,
  type WorkflowFilterOneOf,
  type WorkflowFilterOperator,
  type WorkflowFilterPredicate,
  type WorkflowFilterPredicateKind,
  type WorkflowFilterPresence,
  type WorkflowFilterValue,
  type WorkflowGraph,
  type WorkflowIfNode,
  type WorkflowIfPredicate,
  type WorkflowInputFilter,
  type WorkflowIssueCode,
  type WorkflowLookupNode,
  type WorkflowLookupUnmatched,
  type WorkflowNode,
  type WorkflowNodeKind,
  type WorkflowNodeOutcome,
  type WorkflowNodeStepInput,
  type WorkflowNodeStepOutput,
  type WorkflowPredicateKind,
  type WorkflowRenameNode,
  type WorkflowRenameUnnamed,
  type WorkflowRowCountPredicate,
  type WorkflowRunOrderEntry,
  type WorkflowSinkNode,
  type WorkflowSkipReason,
  type WorkflowSourceNode,
  type WorkflowStageRef,
  type WorkflowStatus,
  type WorkflowTransformNode,
  type WorkflowValidationIssue,
  workflowAggregateColumns,
  workflowAggregateJoinMaxLength,
  workflowAggregateMaxGroups,
  workflowAggregateNeedsColumn,
  workflowAggregateOutputColumns,
  workflowAggregateSeparator,
  workflowCallMode,
  workflowColumnX,
  workflowFilterColumns,
  workflowFilterMatches,
  workflowGraphHash,
  workflowKnownColumns,
  workflowLookupColumns,
  workflowLookupKey,
  workflowLookupUnmatched,
  workflowNarrowedTypes,
  workflowNodeRuns,
  workflowRenameUnnamed,
  workflowRowY,
  workflowRunOrder,
  workflowSourceObjectType,
  workflowSourceSnapshot,
} from './catalog.pipeline';
export {
  CATALOG_PRINCIPAL_RESOLVER,
  type CatalogActor,
  type CatalogGrants,
  type CatalogPrincipal,
  type CatalogPrincipalResolver,
  type CatalogScope,
  composePrincipalId,
  delegatePrincipal,
  expandScopes,
  hasScope,
  mayRead,
  maySeeClassification,
  mayWrite,
  PRINCIPAL_ACTOR_SEPARATOR,
  parsePrincipalId,
  readableObjectPage,
  StaticKeyPrincipalResolver,
} from './catalog.principal';
export {
  assertReadOnlyShape,
  type CatalogQueryRelation,
  type CatalogQueryRequest,
  type CatalogQueryResult,
  type CatalogQueryStore,
  type CatalogQueryStreamRequest,
  isQueryStore,
  isStreamingQueryStore,
} from './catalog.query';
export { QueryCache } from './catalog.query-cache';
export { MikroOrmCatalogRegistry } from './catalog.registry';
export { CatalogRegistry } from './catalog.registry.base';
export {
  REQUIRED_SCOPES,
  REQUIRES_HUMAN,
  RequireHuman,
  RequireScopes,
} from './catalog.route-auth';
// Everything, deliberately, and here more than anywhere: this is a seam two
// separate provider packages are being written against. A barrel that shipped
// `CATALOG_SECRET_VAULT` and `CatalogSecretVault` but not `SealedSecret` or
// `SecretContext` — the return type and the argument of the two methods a
// provider implements — would be the exact gap `index.barrel.spec.ts` was
// written after, reproduced on the one surface where a third party compiles
// against it.
export * from './catalog.secrets';
export { CatalogService } from './catalog.service';
// How a staged batch is written down. Exported because `CatalogStageStore` is a
// seam a host can implement — a stage kept in object storage or a columnar
// warehouse rather than the catalog database is the case the interface exists
// for — and such a host needs the codec, not a description of it. Two stores
// encoding the same batch differently would be a run that cannot resume across
// a deployment that changed its mind about where stages live.
export {
  type ColumnarStageBatch,
  classifyStagePayload,
  decodeStageRows,
  encodeStageRows,
  isColumnarStageBatch,
  renameStagePayload,
  STAGE_ENCODING,
  STAGE_ENCODING_VERSION,
  type StagePayload,
  type StageRenamePlan,
  type StageRenameResult,
} from './catalog.stage-encoding';
export {
  assertNoColumnCollisions,
  assertSafeIdentifier,
  CATALOG_PROVENANCE_COLUMNS,
  CATALOG_RESERVED_COLUMNS,
  CATALOG_SNAPSHOT_MODES,
  CATALOG_STORE,
  type CarryForwardResult,
  type CatalogColumnCollision,
  CatalogColumnCollisionError,
  type CatalogFilteringReadStore,
  type CatalogMergeStore,
  type CatalogProvenanceColumn,
  type CatalogReadQuery,
  type CatalogReadResult,
  type CatalogReadStore,
  type CatalogReservedColumn,
  type CatalogSnapshotArchiveStore,
  type CatalogSnapshotLocation,
  type CatalogSnapshotLookupStore,
  type CatalogSnapshotMode,
  type CatalogSnapshotStreamStore,
  type CatalogStoreCapabilities,
  type CatalogWriteStore,
  type ColumnCollisionOptions,
  findColumnCollisions,
  isCatalogStoreCapabilities,
  isReservedColumn,
  isSafeIdentifier,
  isWriteStore,
  outputAlias,
  physicalColumn,
  type SnapshotArchiveRef,
  type SnapshotRef,
  type SnapshotStreamOptions,
  supportsCarryForward,
  supportsObjectFilters,
  supportsSnapshotArchiveRecords,
  supportsSnapshotLookup,
  supportsSnapshotStreams,
  UnsafeIdentifierError,
} from './catalog.store';
export type {
  CatalogGraph,
  CatalogObjectPage,
  CatalogObjectQuery,
  CatalogObjectTypeDef,
  CatalogOverlay,
  CatalogPropertyDef,
  CatalogRelationDef,
  CatalogSnapshot,
  RelationKind,
  ScalarType,
} from './catalog.types';
export { isRelationKind, RELATION_KINDS } from './catalog.types';
export {
  type AuditQuery,
  CATALOG_REVISION_LIMIT,
  CATALOG_TRACE_OUTCOMES,
  CATALOG_TRACE_STORE,
  CATALOG_WORKSPACE_STORE,
  type CatalogAuditEvent,
  // The archive of everything whose text a person edits — a transform's code and
  // a saved query's SQL. Exported here as well as on `/client` because a host
  // writing its own revisions route has to type the handler.
  type CatalogRevision,
  type CatalogTrace,
  type CatalogTraceList,
  type CatalogTraceOutcome,
  type CatalogTracePage,
  type CatalogTraceSpan,
  type CatalogTraceStore,
  type CatalogTraceTotals,
  type CatalogUnlinkedList,
  type CatalogWorkspaceStore,
  type Dashboard,
  type DashboardCard,
  type DashboardSummary,
  // The embed payload types. Absent until now, which made the one surface
  // another company's frontend consumes the one surface whose response shape a
  // host had to restate by hand — the same gap the barrel spec was written for.
  type EmbeddedChart,
  type EmbeddedChartPlacement,
  type EmbeddedDashboard,
  embeddedVisualization,
  isCatalogTraceOutcome,
  isTraceStore,
  isWorkspaceStore,
  type QueryVisualization,
  type SavedQuery,
  type SavedQuerySummary,
  type SaveQueryInput,
  supportsSavedQueryBatch,
  supportsSavedQueryRevisions,
  type TraceQuery,
  traceOutcomeFilter,
} from './catalog.workspace';
// The Aviary list envelope the list routes answer with.
export type {
  CursorPageMeta,
  CursorPageResponse,
  OffsetPage,
  OffsetPageMeta,
} from './list-api';
// Search. The result types are on `/client` too, for a browser; these are here
// because a host that passed `controller: false` and wrote its own routes needs
// to type the handler, and — more importantly — needs `visibleToPrincipal` and
// `maySearch` if it calls `searchCatalog` directly rather than going through
// `CatalogService.search`. Exporting the matcher without them would ship the
// half that ranks and withhold the half that decides who may see what, which is
// the exact shape of the gap `index.barrel.spec.ts` was written after.
export {
  bestMatch,
  DEFAULT_SEARCH_LIMIT,
  emptySearch,
  MAX_SEARCH_LIMIT,
  maySearch,
  type SearchableDashboard,
  type SearchableSavedQuery,
  type SearchInput,
  searchCatalog,
  visibleToPrincipal,
} from './search';
export type {
  CatalogSearchField,
  CatalogSearchHit,
  CatalogSearchKind,
  CatalogSearchRank,
  CatalogSearchResponse,
  CatalogSearchResult,
} from './search.types';
export { MikroOrmReadStore } from './stores/mikro-orm-read.store';
export {
  SubprocessTransformRunner,
  type TransformRunnerOptions,
} from './transform-runner';
// One rule for which shape a transform's code is in, exported so the editor can
// show the author what the runner concluded instead of maintaining a second
// copy that says something else. Same reason `isTransformLanguage` is exported.
export {
  type TransformShape,
  transformDeclaresModule,
  transformShape,
  transformShapeHint,
} from './transform-shape';
