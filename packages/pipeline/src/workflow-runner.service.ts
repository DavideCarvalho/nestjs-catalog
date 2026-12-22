import { randomUUID } from 'node:crypto';
import {
  AggregateTable,
  type AggregateTableStats,
  applyReusableNode,
  CATALOG_PIPELINE_STORE,
  CATALOG_REVISION_LIMIT,
  CATALOG_STORE,
  type CatalogConnector,
  type CatalogPipelineStore,
  type CatalogReadStore,
  type CatalogStageStore,
  type CatalogTransform,
  type CatalogWorkflow,
  type CatalogWorkflowStore,
  type ConnectorRun,
  decodeStageRows,
  emitCatalog,
  encodeStageRows,
  readWorkflowCallOutput,
  renameStagePayload,
  type StageRenamePlan,
  SubprocessTransformRunner,
  supportsReusableNodes,
  supportsStagePayloads,
  supportsTransformPins,
  supportsTransformStreaming,
  supportsWorkflowReleases,
  supportsWorkflowStages,
  supportsWorkflows,
  transformMode,
  unreachableCallMode,
  unreachableLookupUnmatched,
  unreachableNodeKind,
  unreachablePredicateKind,
  WORKFLOW_LOOKUP_MAX_REFERENCE_ROWS,
  WorkflowAggregateError,
  type WorkflowAggregateNode,
  type WorkflowBranchLabel,
  type WorkflowCallMode,
  type WorkflowCallOutput,
  type WorkflowEnvPredicate,
  type WorkflowExecutionMode,
  type WorkflowFilterNode,
  type WorkflowIfNode,
  type WorkflowLookupNode,
  type WorkflowNodeKind,
  type WorkflowNodeOutcome,
  type WorkflowNodeStepInput,
  type WorkflowNodeStepOutput,
  type WorkflowRenameNode,
  type WorkflowRowCountPredicate,
  type WorkflowSinkNode,
  type WorkflowSourceNode,
  type WorkflowStageRef,
  type WorkflowTransformNode,
  workflowAggregateMaxGroups,
  workflowCallMode,
  workflowFilterMatches,
  workflowLookupKey,
  workflowLookupUnmatched,
  workflowNodeRuns,
  workflowRenameUnnamed,
  workflowRunOrder,
} from '@dudousxd/nestjs-catalog';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { closeAbandonedAttempts } from './abandoned-runs';
import {
  allowlistedCodeEnv,
  CATALOG_PIPELINE_ENVIRONMENT,
  type CatalogEnvironmentNameResolver,
  codeContext,
  namedEnvironment,
} from './code-context';
import { eachInFlight, readAhead } from './in-flight';
import { LOAD_BATCH_SIZE } from './load-batch-size';
import { EXPECT_SHRINK_LABEL } from './load-expectations';
import { CatalogStorage } from './media-storage';
import { PublishService } from './publish.service';
import { redactLines, redactSecrets, safeLogLines } from './run-logs';
import { CATALOG_PIPELINE_REGISTRY, type CatalogPipelineRegistry } from './seams';
import {
  applyConnection,
  type CatalogTypeReader,
  resolveSecret,
  SOURCES,
  toRecordStream,
} from './sources';

/**
 * Re-exported from where it now lives.
 *
 * `capLines` moved into `run-logs.ts` when the connector runner turned out to
 * need it too — it had a line cap and no character cap, which is half a bound —
 * and it sits there beside the redaction it has to be composed with in a
 * particular order. The name stays reachable from this module because it is part
 * of this package's published surface and because a host importing it should not
 * have to care that the file underneath it changed.
 */
export { capLines } from './run-logs';

/**
 * The same size the single-transform connector runner uses, and deliberately
 * the same constant rather than a second opinion about what a batch is: staged
 * batches and published batches are numbered the same way, and two different
 * sizes would make "batch 3" mean two things depending on which half of a run
 * you were reading.
 */
const BATCH_SIZE = LOAD_BATCH_SIZE;

/**
 * Stage calls allowed to wait together where the node already holds all of its
 * rows. Under half of a default connection pool, so one node cannot starve the
 * requests the same process is serving.
 */
const STAGE_CALLS_IN_FLIGHT = 4;

/**
 * How much of a node's logging survives into a checkpoint, on both axes.
 *
 * Both, and that is the point. Capping the number of lines alone is what this
 * service shipped first and it is not enough: a transform that logs one line
 * naming every record it received put a 9.8KB string into a step's output
 * checkpoint, and from there into the finish step's input as well — measured on
 * a 1,200-row load, and it grows with the data, which is exactly the property a
 * step boundary must not have. Logs are the one non-counter allowed across a
 * boundary because they are what an operator reads when a node misbehaves, and
 * the price of keeping them is that both dimensions are bounded.
 *
 * The character bound itself lives in `run-logs.ts` now, as `capLines`' default,
 * because the connector runner needs the same number and two files each holding
 * an opinion about how long a log line may be is how they stop agreeing.
 */
const LOG_LINES_PER_NODE = 20;
/** And the run as a whole, which is what the finish step carries. */
const LOG_LINES_PER_RUN = 200;

/**
 * How far past a node's last written batch the stale-tail sweep will look
 * before giving up.
 *
 * A bound rather than a `while (true)`, because the loop's terminating
 * condition is "the store has nothing at this batch number" and a store that
 * answered wrongly — or a node id that somehow collided — would spin forever
 * inside a durable step that is already holding a lease. Five thousand batches
 * is two and a half million staged rows past the end of the current attempt,
 * which is far more than a previous attempt could plausibly have got through
 * before failing, and hitting it is a bug rather than a big load.
 */
const STALE_TAIL_LIMIT = 5_000;

/**
 * How long a failed run's staged rows are kept before a later run of the same
 * connector sweeps them.
 *
 * Not zero, and that is the whole point: staged rows are the only record of
 * what a failed graph actually produced at each node, and dropping them at the
 * moment of failure deletes the evidence of the failure. Not forever either —
 * they are intermediate data nothing reads once the run is given up on.
 */
const STAGE_RETENTION_MS = positiveInt(process.env.CATALOG_STAGE_RETENTION_MS, 24 * 60 * 60 * 1000);

/**
 * How many of a connector's recent runs one run of it looks back over.
 *
 * One number and one read, feeding both of the housekeeping rules a run does on
 * its way in — {@link WorkflowRunnerService.sweepAbandonedStages}, which drops
 * the staged rows of runs nobody will resume, and `closeAbandonedAttempts`,
 * which writes an outcome onto attempts at *this* snapshot that never recorded
 * one. Two reads would be two answers to "which runs were there", taken
 * milliseconds apart, and the two rules would then be reasoning about different
 * sets of rows while sharing a docblock that says they are not.
 */
const RUN_SCAN_LIMIT = 50;

/**
 * What the run has learned so far.
 *
 * Shared between the two executors rather than reimplemented in each, because
 * this is where a run's counters and its per-node record come from and two
 * copies of that arithmetic would let the same graph report different numbers
 * depending on which executor happened to run it.
 */
export interface NodeProgress {
  outcomes: Record<string, WorkflowNodeOutcome>;
  stages: Map<string, WorkflowStageRef>;
  logs: string[];
  fetched: number;
  written: number;
}

/** One entry of the plan: which node, and which nodes feed it, in edge order. */
export interface WorkflowPlanEntry {
  nodeId: string;
  /** What a person calls it, so a failure can name the box on the canvas. */
  name: string;
  /**
   * Carried in the plan rather than looked up per node, because the durable
   * workflow body must not read a database — a body that did would produce a
   * different answer on replay. Three strings per node is what that costs.
   */
  kind: WorkflowNodeKind;
  /** Upstream node ids **in edge order** — see `workflowRunOrder`. */
  inputs: string[];
  /**
   * The branch label on each inbound edge that has one, keyed by upstream id.
   *
   * On the plan for the reason `kind` is: deciding whether a node runs must not
   * read the database, because the answer would be re-derived from a graph that
   * may have been edited since. See `workflowNodeRuns` for the rule, and
   * `WorkflowRunOrderEntry.inputBranches` for why it is a record and not an
   * array.
   *
   * Optional so that a run whose plan was checkpointed before branches existed
   * replays through here. An absent map means every wire is plain, which is
   * exactly what those graphs are.
   */
  inputBranches?: Record<string, WorkflowBranchLabel>;
  /**
   * The object type a sink node commits, and absent on every other kind.
   *
   * Here so that a skipped sink can say *what* it did not commit. "Nothing
   * loaded into Mvr because the else branch was not taken" is the sentence the
   * whole feature has to be able to produce, and a plan entry that knew only the
   * node's name could not produce it.
   */
  commits?: string;
  /**
   * Present on a `call` node, and only there: which workflow it hands off to.
   *
   * On the plan for the same reason `kind` is. The workflow body is what makes
   * the child call — `ctx.child` is a decision recorded in the run's history,
   * and a step cannot make one — so the body needs the name, the version and
   * the parameters, and reading them out of the database from a body is the one
   * thing a replayable body must not do. The plan is a checkpoint, so a graph
   * repointed at another version between two nodes cannot change what a
   * half-finished run calls.
   */
  call?: WorkflowCallTarget;
}

/** What a `call` node was authored to call. See {@link WorkflowPlanEntry.call}. */
export interface WorkflowCallTarget {
  name: string;
  version: string;
  config: Record<string, unknown>;
  /**
   * Which payload the child is handed. See `WORKFLOW_CALL_MODES`.
   *
   * On the plan and resolved at planning time rather than read off the node in
   * the body, for the reason every other field here is: the body must not read a
   * database, and a graph repointed from an envelope call to a plain one between
   * two nodes must not change what a half-finished run puts on the wire.
   *
   * Optional and absent means `'envelope'`, so a run whose plan was
   * checkpointed before the field existed replays through here unchanged — which
   * is every in-flight run on the day a deployment picks this up.
   */
  mode?: WorkflowCallMode;
}

/** What the planning step hands the durable workflow body. Ids and counters. */
export interface WorkflowPlanResult {
  /** The `catalog_connector_run` row this execution reports into. */
  runRowId: string;
  workflowVersion: number;
  /** The type the sink commits, for the run's own events and logging. */
  targetType: string;
  order: WorkflowPlanEntry[];
  /**
   * What opening this run had to say about the ones before it — today, one line
   * per attempt at this snapshot that was found still marked `running` and was
   * closed. Empty for the overwhelming majority of runs.
   *
   * Carried on the plan rather than written to the run row directly, because the
   * row this run reports into is opened by this very step and finished by a
   * later one: a line written here would be overwritten by the finish step's
   * `logs`. Going through the checkpoint also makes it survive a replay, which
   * is the case that matters — the fact being recorded is precisely that a
   * previous attempt did not survive.
   *
   * Bounded by the number of attempts at one snapshot, which the engine's retry
   * count bounds, so this cannot grow with the data the way a node's logging
   * can. Optional so that a run whose plan was checkpointed by an older build
   * replays without a field it never wrote.
   */
  notes?: string[];
}

/** What finishing a run needs. Bounded by the node count, never by the data. */
export interface WorkflowFinishInput {
  runRowId: string;
  snapshotId: string;
  workflowId: string;
  workflowName: string;
  connectorId: string;
  principalId: string;
  targetType: string;
  status: 'succeeded' | 'failed';
  fetched: number;
  written: number;
  logs: string[];
  error?: string;
  nodeOutcomes: Record<string, WorkflowNodeOutcome>;
}

/**
 * Executing a workflow graph: one node at a time, rows on the side.
 *
 * This service is the *body* of a workflow run and knows nothing about how it
 * was scheduled. There are two callers and they differ only in what wraps each
 * node:
 *
 * - the durable path calls {@link plan}, then {@link executeNode} once per node
 *   from inside a `@Step`, then {@link finish} — so each node has a checkpoint
 *   and a ten-node graph that fails at node seven resumes at node seven;
 * - the inline path calls {@link runInline}, which is the same loop in one
 *   process with no checkpoints at all.
 *
 * Keeping one implementation of a node is the point. Two would mean a graph
 * that behaves differently depending on whether a Redis was reachable when it
 * started, and the difference would only ever be discovered by a load coming
 * out wrong.
 *
 * **Nothing large crosses a node boundary.** A node's output is a
 * {@link WorkflowStageRef} — four scalars — and the rows live in the stage
 * store addressed by `(runId, nodeId, batch)`. That is measured rather than
 * tasteful: `durable_step_checkpoints` persists each step's input and output as
 * JSON, so a contract that passed rows would write the whole intermediate
 * dataset into the durable store once per node and read it all back on every
 * replay.
 *
 * The sink is the only node that writes into a type, and it publishes through
 * the *same* `appendRowsAsSystem`/`commitAsSystem` pair the single-transform
 * connector uses, with the same `_batch` numbering. A workflow run is still a
 * snapshot load; there is still exactly one way rows arrive.
 */
@Injectable()
export class WorkflowRunnerService {
  private readonly logger = new Logger(WorkflowRunnerService.name);

  constructor(
    @Inject(CATALOG_PIPELINE_STORE)
    private readonly pipeline: CatalogPipelineStore,
    private readonly transforms: SubprocessTransformRunner,
    private readonly publish: PublishService,
    /**
     * Last, and optional, so that every caller constructing this by hand — the
     * specs, a host wiring it outside `forRoot` — keeps compiling. A host that
     * has not declared an environment name has not got one, and
     * `context.environment` is absent rather than guessed.
     */
    @Optional()
    @Inject(CATALOG_PIPELINE_ENVIRONMENT)
    private readonly environmentName?: CatalogEnvironmentNameResolver,
    /**
     * The host's media disks, when it mounted any.
     *
     * Optional and last for the same reason the line above is. Absent means the
     * direct-SDK path, which is what every deployment without media has always
     * done; only a source node whose connector names a `disk` reaches for this.
     */
    @Optional() private readonly storage?: CatalogStorage,
    /**
     * The catalog's own store and registry, for a source that reads a type.
     *
     * Optional and last for the reason the two above it are: every spec that
     * constructs this by hand keeps compiling. A process without them cannot
     * run a `catalog` source and `fetchCatalog` says so in those words —
     * refused, never worked around, because the whole point of the kind is that
     * it reads through the store this application already has.
     */
    @Optional() @Inject(CATALOG_STORE) private readonly objects?: CatalogReadStore,
    @Optional()
    @Inject(CATALOG_PIPELINE_REGISTRY)
    private readonly registry?: CatalogPipelineRegistry,
  ) {}

  /**
   * The seam a `catalog` source reads through, or nothing when this process has
   * not got both halves.
   *
   * Both, never one: a registry with no store can name a type and not read it,
   * and a store with no registry has rows and no shape to ask for. Handing over
   * half of it would move the failure from "this deployment cannot do that" to a
   * `TypeError` inside a durable step.
   */
  catalogReader(): CatalogTypeReader | undefined {
    const store = this.objects;
    const registry = this.registry;
    if (!store || !registry) return undefined;
    return { getType: (name) => registry.getType(name), store };
  }

  /**
   * The store, narrowed to one that can actually hold a graph and its rows.
   *
   * Checked rather than assumed, and checked by asking for the methods the way
   * `supportsWorkflows` does: `CatalogPipelineStore` declares both mixins as
   * optional so that a store written before workflows existed still compiles,
   * which means "this deployment cannot run workflows" is a sentence somebody
   * has to be able to read rather than a `TypeError` halfway through a load.
   */
  requireStore(): CatalogPipelineStore & CatalogWorkflowStore & CatalogStageStore {
    const store = this.pipeline;
    if (!supportsWorkflows(store)) {
      throw new BadRequestException(
        'The pipeline store configured here cannot hold workflows, so there is no graph to run.',
      );
    }
    if (!supportsWorkflowStages(store)) {
      throw new BadRequestException(
        'The pipeline store configured here cannot stage rows between nodes, so a workflow could only ever run its first node.',
      );
    }
    return store;
  }

  /** The graph as it stands now, or a refusal naming the id. */
  async requireWorkflow(id: string): Promise<CatalogWorkflow> {
    const workflow = await this.requireStore().getWorkflow(id);
    if (!workflow) throw new NotFoundException(`No workflow ${id}`);
    return workflow;
  }

  /**
   * The graph a run of this version executes — the head, or the release.
   *
   * ## What this replaces, and why it is not a loosening
   *
   * Every step of a run used to load the head and then call `assertSameGraph`,
   * which failed the run when the version had moved. That refusal was right and
   * it is still here, at the bottom: a run must not execute half of one graph
   * and half of another. What has changed is that there is now a third answer
   * between "the head is still v7" and "stop" — the archive can hand back v7
   * itself — and where that answer exists it is strictly better than failing a
   * load that was doing nothing wrong.
   *
   * So a run is pinned to the version it started on **for its whole life**. A
   * release that goes live at node three of a ten-node run does not swap the
   * graph underneath it; the run finishes on what it began, and the next window
   * is the one that picks up the change. That is what the run row has always
   * claimed by recording `workflowVersion` at start, and it is only now true.
   *
   * ## And where the archive cannot answer, nothing falls back
   *
   * A version that was never released is a version this cannot produce, and the
   * run stops — exactly as it did before this method existed. Loading the head
   * instead would be the substitution the whole feature is built to prevent,
   * arrived at by a graph somebody edited mid-run.
   */
  async requireWorkflowAt(id: string, version: number): Promise<CatalogWorkflow> {
    const head = await this.requireWorkflow(id);
    // The overwhelmingly common case, and the one every deployment is in today:
    // nothing has moved since the run started, so this is the read it always was
    // and no archive is consulted.
    if (head.version === version) return head;

    const store = this.requireStore();
    if (supportsWorkflowReleases(store)) {
      const released = await store.getWorkflowAt(id, version);
      if (released) return released;
    }

    throw new BadRequestException(
      `Workflow "${head.name}" is now v${head.version}; this run started on v${version}, and there is no release of v${version} to run it from. A run must not execute half of one graph and half of another, so it stops here rather than loading something nobody drew. Releasing a version before it runs is what makes a graph edited mid-run finish on the graph it started on.`,
    );
  }

  /**
   * Which connector a run of this workflow is attributed to.
   *
   * A run row needs a connector id, and a workflow run started from the canvas
   * has no connector at all. Rather than invent a nullable column, the workflow
   * stands in for itself: `connectorId` holds the workflow id, `listRuns` still
   * groups the runs of one thing, and no row claims to belong to a connector
   * that does not exist. When exactly one connector *does* run this workflow,
   * that connector is the honest answer — its `lastRunStatus` is what the
   * console shows, and a manual run that left it stale would be a lie.
   */
  async attributionFor(workflow: CatalogWorkflow): Promise<string> {
    const using = await this.requireStore().connectorsUsingWorkflow(workflow.id);
    return using.length === 1 ? using[0].id : workflow.id;
  }

  /**
   * Open the run row and work out the order.
   *
   * **One row per attempt, and an attempt that left one open is closed by the
   * one that follows it.** This step used to adopt an existing `running` row at
   * the same snapshot instead of opening its own, so that a planning step which
   * committed `startRun` and then lost its result would not leave a row per
   * attempt. That answered the multiplicity and left the silence: the adopting
   * attempt wrote its own outcome over the row, and nothing anywhere said that
   * an earlier attempt had vanished — which is the single failure
   * `closeAbandonedAttempts` exists to end, arrived at from the other side. Now
   * the earlier row is closed, with the message saying what that state means and
   * where the engine's half of it is recorded, and this attempt opens its own.
   * A run list that reports "a load that never happened" is exactly right when
   * the row says which load and why it never happened.
   *
   * The two limits of the scan hold here unchanged and are worth reading on
   * {@link closeAbandonedAttempts} before trusting this: the last attempt of a
   * series is closed by nothing *on this rule*, and an attempt still alive
   * elsewhere may write its own outcome over ours — which is correct, since it
   * is the one that knows. The first of those is what `AbandonedRunReconciler`
   * answers, from the other direction: a durable run that dies without ever
   * reaching its finish step is never followed by another attempt at its
   * snapshot, so its row is closed by asking the engine whether the run is
   * alive rather than by waiting for a `plan` that will not come.
   */
  async plan(input: {
    workflowId: string;
    workflowVersion: number;
    snapshotId: string;
    connectorId: string;
    principalId: string;
    mode: WorkflowExecutionMode;
  }): Promise<WorkflowPlanResult> {
    const workflow = await this.requireWorkflowAt(input.workflowId, input.workflowVersion);

    const opened = await this.beginRun({
      workflow,
      connectorId: input.connectorId,
      principalId: input.principalId,
      snapshotId: input.snapshotId,
      mode: input.mode,
    });

    return {
      runRowId: opened.run.id,
      workflowVersion: workflow.version,
      targetType: workflow.targetType,
      notes: opened.notes,
      order: workflowPlanEntries(workflow),
    };
  }

  /**
   * Run one node.
   *
   * The unit of resumption, and it is a node rather than a node-and-batch on
   * purpose: a node is where user code runs and therefore where a run fails,
   * and a checkpoint per batch would multiply the durable store's write volume
   * by the size of the data to buy a finer restart of the one thing that is
   * already cheap to repeat.
   */
  async executeNode(input: WorkflowNodeStepInput): Promise<WorkflowNodeStepOutput> {
    const startedAt = Date.now();
    const workflow = await this.requireWorkflowAt(input.workflowId, input.workflowVersion);

    const node = workflow.nodes.find((candidate) => candidate.id === input.nodeId);
    if (!node) {
      throw new NotFoundException(
        `Workflow "${workflow.name}" has no node ${input.nodeId}. The graph was edited while this run was in flight, and finishing it would load data through a shape nobody chose.`,
      );
    }

    // A discriminated union, so this is narrowing rather than a cast — which is
    // exactly why the node kinds are modelled as one.
    if (node.kind === 'source') {
      return this.runSource(node, input, startedAt);
    }
    if (node.kind === 'transform') {
      return this.runTransform(node, workflow, input, startedAt);
    }
    if (node.kind === 'if') {
      return this.runIf(node, input, startedAt);
    }
    if (node.kind === 'filter') {
      return this.runFilter(node, input, startedAt);
    }
    if (node.kind === 'rename') {
      return this.runRename(node, input, startedAt);
    }
    if (node.kind === 'aggregate') {
      return this.runAggregate(node, input, startedAt);
    }
    if (node.kind === 'lookup') {
      return this.runLookup(node, input, startedAt);
    }
    if (node.kind === 'call') {
      // Not executable from here, and refused rather than approximated.
      //
      // A call node runs as a tracked child of the durable run, which is a
      // decision the *workflow body* records in the run's history — `ctx.child`
      // — and a step has no ctx to record one with. The alternative on offer
      // was to start a detached run from inside this step and poll it, and that
      // is a worse thing than an unsupported node: the run would not be a child
      // of anything, so cancelling the parent would leave it running, the
      // parent would burn a worker slot polling, and none of it would appear in
      // the run tree. So the durable path branches in the body (see
      // `CatalogWorkflowRunWorkflow.run`) and the inline path says this.
      throw new BadRequestException(
        `Node "${node.name}" (${node.id}) calls the workflow "${node.callName}@${node.callVersion}", which runs as a durable child run — and this run has no durable engine to start one with. Point this deployment at a durable engine, or replace the call with a transform.`,
      );
    }
    if (node.kind === 'sink') {
      return this.runSink(node, workflow, input, startedAt);
    }
    return unreachableNodeKind(node, 'WorkflowRunnerService.executeNode');
  }

  /**
   * A finished child call, in the shape the rest of the run accounts in.
   *
   * Here rather than in the workflow body because it is arithmetic and
   * narrowing, and the body is where the *decisions* live: the body starts the
   * child and awaits it, and hands the answer here to be turned into the same
   * `{nodeId, output, rows, logs}` every other node produces. That is what lets
   * `record` treat a call node like any other and keeps one accounting of a
   * run's numbers rather than two.
   *
   * Pure, and it must stay pure: the durable body calls it, and anything
   * reaching a database from there would be a read on the replay path.
   *
   * ## A plain call's answer is not read, and that is the decision
   *
   * `readWorkflowCallOutput` is not reached on the plain path at all. A plain
   * call sends no run id and no node id, so its callee had no key to stage rows
   * under — and a callee that returns `{batches, rowCount}` meaning something of
   * its own would otherwise send this graph to read a stage that cannot exist,
   * while a callee returning one of the two would fail the node over a contract
   * it was never shown. Both are the catalog inventing a claim about somebody
   * else's return value.
   *
   * So the answer is **discarded**, not just unread as rows: it is not stored on
   * the node's outcome and it is not logged. It is already recorded durably — it
   * is the child run's own output, under the child run id this node's log line
   * names, which is where an operator can read it in whatever detail they need.
   * A second copy here would buy nothing and would put an arbitrary workflow's
   * return value, which may contain anything a worker had in hand, into a run log
   * that this package's redaction rules know nothing about.
   *
   * **What that costs, plainly:** a plain call can hand nothing back into the
   * graph — not rows, and not a scalar an `if` node downstream could test on.
   * A call whose answer the graph needs is an envelope call, and that is the
   * trade the two modes are.
   */
  callOutput(input: {
    nodeId: string;
    nodeName: string;
    runId: string;
    target: WorkflowCallTarget;
    childRunId: string;
    /** Whatever the child returned. Narrowed here, never trusted. */
    result: unknown;
    /**
     * What the version check was worth, from `WorkflowCallCheckResult`.
     *
     * `false` means the callee announces no version, so the pin above was
     * compared against the engine's routing default and nothing was verified —
     * which this node's log has to say, because the log line names a version
     * and would otherwise read as a version that was kept. `undefined` (a
     * checkpoint older than the field, or a caller that did not check) is read
     * as "declared" and changes nothing.
     */
    versionDeclared?: boolean;
    elapsedMs: number;
  }): WorkflowNodeStepOutput {
    const called = `${input.target.name}@${input.target.version}`;
    const mode = input.target.mode ?? 'envelope';
    const unverified = unverifiedPinLine(input, called);
    if (mode === 'plain') return this.plainCallOutput(input, called, unverified);
    if (mode !== 'envelope') return unreachableCallMode(mode, 'WorkflowRunnerService.callOutput');

    let staged: WorkflowCallOutput | undefined;
    try {
      staged = readWorkflowCallOutput(input.result);
    } catch (error) {
      // Rethrown with the call on the front of it. `readWorkflowCallOutput`
      // knows what it saw and nothing about whose graph saw it, and a message
      // that names neither the node nor the workflow sends its reader to the
      // wrong repository.
      throw new BadRequestException(
        `Call node "${input.nodeName}" (${input.nodeId}) ran ${called} as child run ${input.childRunId}, and cannot read what it returned. ${say(error)}`,
      );
    }

    const logs = staged
      ? [
          `Called ${called} as child run ${input.childRunId}; it staged ${staged.rowCount} rows in ${staged.batches} batches.`,
        ]
      : [
          // Said out loud on every call that produced nothing, because the
          // alternative is a node that reports zero rows with no explanation —
          // and "the workflow I called returned nothing to read" and "the
          // workflow I called is broken" would look identical.
          `Called ${called} as child run ${input.childRunId}; it returned nothing this graph can read rows from, so this node passes on 0 rows.`,
        ];
    // Second, not first: what the node did is the line somebody came for, and
    // the caveat is about the line above it.
    if (unverified) logs.push(unverified);

    return {
      nodeId: input.nodeId,
      output: {
        runId: input.runId,
        nodeId: input.nodeId,
        batches: staged?.batches ?? 0,
        rowCount: staged?.rowCount ?? 0,
      },
      rows: staged?.rowCount ?? 0,
      elapsedMs: input.elapsedMs,
      logs: safeLogLines(logs, LOG_LINES_PER_NODE),
    };
  }

  /**
   * A finished plain call: zero rows, unconditionally, and the child run named.
   *
   * The whole of the accounting, and there is nothing to decide in it — which is
   * the point. See the note on {@link callOutput} for why the return value is
   * neither read nor kept. The empty stage ref it hands back is the same one a
   * call whose child returned nothing produces, so `record`, the run's counters
   * and a downstream merge all treat it exactly as they already do.
   *
   * The log line says where the answer is rather than what it was, so an
   * operator who wants it has a child run id to open and this run's log has no
   * copy of a payload nobody here can vouch for.
   */
  private plainCallOutput(
    input: { nodeId: string; runId: string; elapsedMs: number; childRunId: string },
    called: string,
    unverified: string | undefined,
  ): WorkflowNodeStepOutput {
    const logs = [
      `Called ${called} as child run ${input.childRunId} as a plain call: its parameters went across on their own, with no run id and no node id, so it had nowhere to stage rows and this node passes on 0. Whatever it returned is on the child run, not read here.`,
    ];
    // On both modes, because the pin is a property of the call and not of what
    // came back: a plain call names a version in exactly the same way and is,
    // in practice, the mode a cross-SDK callee is reached through.
    if (unverified) logs.push(unverified);
    return {
      nodeId: input.nodeId,
      output: { runId: input.runId, nodeId: input.nodeId, batches: 0, rowCount: 0 },
      rows: 0,
      elapsedMs: input.elapsedMs,
      logs: safeLogLines(logs, LOG_LINES_PER_NODE),
    };
  }

  /**
   * The whole graph, in this process, with no checkpoints.
   *
   * A real execution mode rather than a degraded one: the sink still commits
   * atomically and the rows still arrive through the publish protocol. What is
   * missing is resumption — a failure at node seven re-runs node one — and the
   * run records `executionMode: "inline"` so that nobody reading it later is
   * left to infer which it was from whatever `CATALOG_DURABLE` happens to say
   * on the day they look.
   */
  async runInline(input: {
    workflow: CatalogWorkflow;
    connectorId: string;
    principalId: string;
    snapshotId: string;
    /**
     * Carried on the inline path as well as the durable one, and that symmetry
     * is load-bearing rather than tidy. Which path a run takes is decided by
     * whether a `WorkflowEngine` happened to resolve in this process — so an
     * acknowledgement honoured only on the durable path would mean an operator's
     * re-run was refused or allowed depending on deployment topology they cannot
     * see, and the two would be told apart only by the load failing.
     */
    expectShrink?: string;
  }): Promise<ConnectorRun> {
    const { workflow, connectorId, principalId, snapshotId } = input;
    // The same plan the durable path checkpoints, built by the same function.
    // See `workflowPlanEntries`.
    const order = workflowPlanEntries(workflow);
    const opened = await this.beginRun({
      workflow,
      connectorId,
      principalId,
      snapshotId,
      mode: 'inline',
    });
    const run = opened.run;

    // Seeded with whatever opening the run had to say about the attempts before
    // it, so the closing of an abandoned one is readable off the run that did
    // the closing and not only off the row that was closed. The durable path
    // seeds the same lines from the plan step's checkpoint.
    const progress = this.emptyProgress(opened.notes);

    for (let index = 0; index < order.length; index += 1) {
      const entry = order[index];
      // Asked before the node is touched, and answered purely from what earlier
      // nodes recorded — see `workflowNodeRuns`, which is also where the reason
      // the naive "skip every descendant" rule is wrong is written down. A node
      // that is not on a live path is recorded as skipped and **not executed**,
      // which is the only mechanism keeping a skipped sink from committing: the
      // sink is not a sink that ran and found nothing, it is a sink that was
      // never called, so nothing repoints the live view.
      if (this.skipUnlessLive(progress, entry, order)) continue;
      try {
        const output = await this.executeNode({
          workflowId: workflow.id,
          workflowVersion: workflow.version,
          runId: snapshotId,
          nodeId: entry.nodeId,
          principalId,
          inputs: stageRefsFor(entry.inputs, progress.stages, snapshotId),
          expectShrink: input.expectShrink,
        });
        this.record(progress, { id: entry.nodeId, kind: entry.kind }, output);
      } catch (error) {
        const message = say(error);
        this.recordFailure(progress, entry.nodeId, message);
        this.strandRemaining(progress, order, index);
        return this.finish({
          runRowId: run.id,
          snapshotId,
          workflowId: workflow.id,
          workflowName: workflow.name,
          connectorId,
          principalId,
          targetType: workflow.targetType,
          status: 'failed',
          fetched: progress.fetched,
          written: progress.written,
          logs: progress.logs,
          error: `Node "${entry.name}" (${entry.nodeId}) failed: ${message}`,
          nodeOutcomes: progress.outcomes,
        });
      }
    }

    return this.finish({
      runRowId: run.id,
      snapshotId,
      workflowId: workflow.id,
      workflowName: workflow.name,
      connectorId,
      principalId,
      targetType: workflow.targetType,
      status: 'succeeded',
      fetched: progress.fetched,
      written: progress.written,
      logs: progress.logs,
      nodeOutcomes: progress.outcomes,
    });
  }

  /**
   * Fold one node's output into the run so far.
   *
   * Exported through the service rather than written twice, because the durable
   * workflow body accumulates exactly the same way — and an accounting that
   * drifted between the two modes would make the same graph report different
   * numbers depending on whether Redis was up.
   */
  record(
    progress: NodeProgress,
    node: { id: string; kind: WorkflowNodeKind },
    output: WorkflowNodeStepOutput,
  ): void {
    if (output.output) progress.stages.set(node.id, output.output);
    progress.outcomes[node.id] = {
      status: 'succeeded',
      rows: output.rows,
      // Carried through rather than recomputed, and left absent when the step
      // did not report one: see `WorkflowNodeOutcome.rowsIn`, where absent and
      // zero are different facts. A replayed filter folds back the drop its
      // first attempt measured, because this comes off the step's checkpoint.
      rowsIn: output.rowsIn,
      transformVersion: output.transformVersion,
      // The one field on an outcome that is a *decision* rather than a
      // measurement, and the reason it travels this way: it came off the step's
      // output, which the durable engine checkpointed, so a replay folds the
      // recorded branch back in rather than asking the predicate again.
      branch: output.branch,
      elapsedMs: output.elapsedMs,
    };
    // Bounded and redacted here rather than only at the store, because these
    // lines travel into the finish step's *input* checkpoint on the durable
    // path. A cap applied only on the way into the database would leave the
    // durable store holding what the database refused, and the same is true of
    // the redaction: `durable_step_checkpoints` is a second copy of every log
    // line a node produced, and it is not covered by anything at the HTTP
    // boundary. The node paths already redact what they return, so this is the
    // second of two passes and does nothing on a well-behaved one — which is
    // exactly why `redactSecrets` had to be idempotent.
    progress.logs = safeLogLines([...progress.logs, ...output.logs], LOG_LINES_PER_RUN);
    // What a *source* read is what "fetched" has always meant on a run, and a
    // graph with two sources fetched the sum of both.
    //
    // A `call` node is deliberately not counted here even when it originates
    // the graph's rows. `fetched` is this service's own statement about what it
    // read out of a system, and a called workflow's rows arrive already staged
    // by somebody else's code — folding them in would make a number that means
    // "what the catalog fetched" quietly mean "what reached the graph". The
    // rows are on the node's own outcome, where the run panel reads them.
    if (node.kind === 'source') progress.fetched += output.rows;
    if (output.committed) progress.written = output.rows;
  }

  recordFailure(progress: NodeProgress, nodeId: string, error: string): void {
    progress.outcomes[nodeId] = { status: 'failed', rows: 0, error };
  }

  /**
   * Skip a node that no live branch reaches, and say so; or report that it runs.
   *
   * The one place either executor decides this. Both loops ask it at the top of
   * every node and neither of them re-derives the rule, because the durable body
   * and the inline loop skipping different sets would be a graph that loads
   * different data depending on whether a Redis was reachable — the exact
   * property {@link WorkflowRunnerService} exists to hold.
   *
   * Pure, and it must stay pure: the durable body calls it, so anything reaching
   * a database from here would be a read on the replay path.
   */
  skipUnlessLive(
    progress: NodeProgress,
    entry: WorkflowPlanEntry,
    order: readonly WorkflowPlanEntry[],
  ): boolean {
    if (workflowNodeRuns(entry, progress.outcomes)) return false;
    this.recordBranchSkip(progress, entry, branchSkipReason(entry, order, progress.outcomes));
    return true;
  }

  /**
   * Mark everything after a failed node as never having run.
   *
   * `skipped`, not `failed`: a ten-node graph that died at node seven records
   * three nodes with no entry at all otherwise, which reads exactly like three
   * nodes nobody has looked at yet.
   *
   * **No `skippedBecause`**, and that is the load-bearing omission. Absent is the
   * meaning `skipped` has always had — the run stopped short — and every outcome
   * stored before branches existed records it that way. Writing a reason here
   * would relabel a broken run as a branch, which is the single confusion the
   * field exists to remove.
   *
   * Shared by both executors, like everything else on this service that writes
   * into `progress`, and extracted from them for the same reason: it is the same
   * loop twice, and the durable body's copy of it was the one that pushed that
   * method past what the linter will hold in one head.
   */
  strandRemaining(
    progress: NodeProgress,
    order: readonly WorkflowPlanEntry[],
    afterIndex: number,
  ): void {
    for (const later of order.slice(afterIndex + 1)) {
      progress.outcomes[later.nodeId] = { status: 'skipped', rows: 0 };
    }
  }

  /**
   * Write down that a node was never reached because a branch was not taken.
   *
   * **Not the same thing as the skip a failure produces.** A node skipped by a
   * branch is part of a run that is going perfectly well; a node skipped by a
   * failure is downstream of something broken. `skippedBecause` is what tells a
   * run panel — and anybody reading the stored outcomes — which it is looking at.
   *
   * A **sink** additionally says so in the run's own log, because that is where
   * somebody looks when a type they expected to be refreshed was not. A sink
   * that never ran committed nothing, which means the snapshot that was live
   * before this run is still live and still serving; that is the correct
   * outcome, and it is indistinguishable from a silent bug unless it is stated.
   */
  private recordBranchSkip(
    progress: NodeProgress,
    entry: WorkflowPlanEntry,
    because: string,
  ): void {
    progress.outcomes[entry.nodeId] = {
      status: 'skipped',
      rows: 0,
      skippedBecause: 'branch-not-taken',
    };
    if (entry.kind !== 'sink') return;
    progress.logs = safeLogLines(
      [
        ...progress.logs,
        `Sink "${entry.name}" (${entry.nodeId}) did not run: ${because}. Nothing was committed${
          entry.commits ? ` for ${entry.commits}` : ''
        }, so whatever snapshot was live before this run is still live and still serving. This is not a failure — an empty snapshot committed here is what would have destroyed it.`,
      ],
      LOG_LINES_PER_RUN,
    );
  }

  /**
   * A run that has learned nothing yet — except, sometimes, what it had to say
   * about the attempt before it.
   *
   * `logs` is a parameter rather than something the two callers append
   * afterwards because both of them are the *start* of a run's log and the order
   * of those lines is what somebody reads a failed run in: a note about a
   * closed attempt belongs above the first node's output, not wherever the
   * caller happened to remember to push it.
   */
  emptyProgress(logs: string[] = []): NodeProgress {
    return {
      outcomes: {},
      stages: new Map(),
      logs: [...logs],
      fetched: 0,
      written: 0,
    };
  }

  /**
   * Close the run row, and only now drop what it staged.
   *
   * The ordering is the load-bearing part. Staged rows are dropped **after a
   * successful run and never after a failed one**, for two reasons that point
   * the same way: a durable retry resumes onto the stages the earlier nodes
   * already wrote, so dropping them on failure would turn "resumes at node
   * seven" into "starts again at node one with its inputs deleted"; and the
   * stages are the only record of what each node actually produced, so dropping
   * them at the moment of failure destroys the evidence of the failure. What
   * eventually collects them is {@link sweepAbandonedStages}, on a later run of
   * the same connector, once nobody is going to resume this one.
   */
  async finish(input: WorkflowFinishInput): Promise<ConnectorRun> {
    const store = this.requireStore();
    const logs = [...input.logs];

    if (input.status === 'succeeded') {
      try {
        const dropped = await store.dropStages(input.snapshotId);
        if (dropped > 0) {
          logs.push(`Dropped ${dropped} staged batches; the rows are committed.`);
        }
      } catch (error) {
        // A run that loaded and committed correctly must not be reported as
        // failed because the cleanup of its scratch space did not work. The
        // stages are addressed by run id and the sweep will find them again.
        logs.push(`Could not drop staged rows: ${say(error)}.`);
      }
    }

    // The last boundary before both readable sinks, and the only one that sees
    // all three carriers at once. `GET pipeline/runs` serves `logs`, `error` and
    // `nodeOutcomes` at `catalog:read`; `GET catalog/events` serves the payload
    // below at the same scope. A source URL reaches every one of them by a
    // different route — `runInline` wraps the node's message into `error`, a
    // node's own logging arrives through `record`, and `recordFailure` puts the
    // raw message on the outcome — so redacting at any one of those three would
    // have left the other two.
    const readable = redactLines(logs);
    const error = input.error === undefined ? undefined : redactSecrets(input.error);
    const nodeOutcomes = redactOutcomes(input.nodeOutcomes);

    emitCatalog('connector.run.finished', {
      connectorId: input.connectorId,
      connectorName: input.workflowName,
      typeName: input.targetType,
      snapshotId: input.snapshotId,
      principalId: input.principalId,
      status: input.status,
      fetched: input.fetched,
      written: input.written,
      error,
    });

    const finished = await store.finishRun(input.runRowId, {
      status: input.status,
      fetched: input.fetched,
      written: input.written,
      logs: readable,
      error,
      nodeOutcomes,
    });

    if (input.status === 'succeeded') {
      this.logger.log(
        `${input.workflowName}: ${input.fetched} fetched, ${input.written} written as ${input.snapshotId}`,
      );
    } else {
      // The unredacted one, and only here. A process log is read by whoever
      // operates the deployment; the three fields above are read by anybody
      // holding the softest scope in the system. That split is what keeps this a
      // redaction rather than a deletion.
      this.logger.warn(`${input.workflowName} failed: ${input.error}`);
    }

    if (finished) return finished;
    throw new NotFoundException(`Run ${input.runRowId} disappeared while it was being finished.`);
  }

  /**
   * The run row for a snapshot — the one that is still being written, or failing
   * that the one that recorded an outcome most recently.
   *
   * **A snapshot can carry more than one row**, and that is why this is four
   * lines rather than a `find`. An attempt that left its row at `running` is
   * closed by the attempt that follows it — see {@link plan} — so a snapshot
   * whose first attempt was abandoned holds a closed row *and* the row of the
   * attempt that closed it. Both are honest history; only one of them is the
   * answer to "how is this load going". `listRuns` orders by `startedAt`, whose
   * stored precision is seconds, so two rows opened moments apart can tie and
   * the first match would be whichever the database happened to return —
   * meaning `awaitRun` could report the abandoned attempt's failure as the
   * outcome of the run that had just replaced it.
   *
   * Preferring `running` answers the poll while a load is in flight; preferring
   * the latest `finishedAt` answers it afterwards, and that is the one field
   * that genuinely orders two attempts at the same snapshot — the closing of an
   * abandoned row happens strictly before the run that closed it can finish.
   */
  async findRun(connectorId: string, snapshotId: string): Promise<ConnectorRun | undefined> {
    const runs = await this.requireStore().listRuns(connectorId, RUN_SCAN_LIMIT);
    const matching = runs.filter((run) => run.snapshotId === snapshotId);
    const live = matching.find((run) => run.status === 'running');
    if (live) return live;
    return matching.reduce<ConnectorRun | undefined>(
      (latest, run) =>
        latest === undefined || finishedOrder(run) > finishedOrder(latest) ? run : latest,
      undefined,
    );
  }

  /* --------------------------------------------------------------------- */

  /**
   * Open this attempt's run row, having first dealt with what earlier ones left.
   *
   * The two rules below are different rules and they stay different — one is
   * about rows and the other about staged data — but they read **one** list.
   * See {@link RUN_SCAN_LIMIT}: two reads are two answers to which runs there
   * were, and rules that disagree about what they looked at are how the pair
   * eventually contradict each other.
   *
   * They are also not redundant, which is worth stating because the names
   * suggest it. `sweepAbandonedStages` takes runs that *failed*, at *other*
   * snapshots, longer ago than the retention window, and drops the rows they
   * staged. `closeAbandonedAttempts` takes runs still marked `running`, at *this*
   * snapshot, whatever their age, and writes them an outcome. Disjoint on every
   * clause. What they do share is a boundary: staged rows are only ever
   * collected from a run that *failed*, so a row abandoned at `running` used to
   * keep its stages for good. Closing it is what makes them collectable, one
   * retention window later, by the sweep.
   */
  private async beginRun(input: {
    workflow: CatalogWorkflow;
    connectorId: string;
    principalId: string;
    snapshotId: string;
    mode: WorkflowExecutionMode;
  }): Promise<{ run: ConnectorRun; notes: string[] }> {
    const store = this.requireStore();

    // Both best effort, and before the run rather than after: they read and
    // write the same store the run is about to use, and doing it at the end
    // would mean a run that crashed never cleaned anything up.
    const recent = await this.recentRuns(input.connectorId);
    const notes = await closeAbandonedAttempts(
      store,
      {
        // The workflow's name, which is the name this path already puts on the
        // run's events — a message naming a connector id nobody authored would
        // send a reader looking for an object that is not there any more.
        name: input.workflow.name,
        connectorId: input.connectorId,
        snapshotId: input.snapshotId,
        runs: recent,
      },
      this.logger,
    );
    await this.sweepAbandonedStages(recent, input.snapshotId);

    const run = await store.startRun({
      connectorId: input.connectorId,
      snapshotId: input.snapshotId,
      principalId: input.principalId,
      // Recorded at the start, all four of them. A run that dies hard enough
      // never to reach `finishRun` is precisely the one whose graph somebody
      // will need to identify, and `executionMode` is a fact about this run
      // rather than a reading of what the configuration says today.
      workflowId: input.workflow.id,
      workflowVersion: input.workflow.version,
      graphHash: input.workflow.graphHash,
      executionMode: input.mode,
    });

    emitCatalog('connector.run.started', {
      connectorId: input.connectorId,
      connectorName: input.workflow.name,
      typeName: input.workflow.targetType,
      snapshotId: input.snapshotId,
      principalId: input.principalId,
    });

    return { run, notes };
  }

  /**
   * This connector's recent runs, or nothing at all.
   *
   * The one read both housekeeping rules work from, and guarded here rather
   * than inside each of them: a store that cannot answer must leave the load in
   * front of it alone, and an empty list is what "there is nothing I can say
   * about earlier runs" looks like to both rules without either needing a second
   * code path for it.
   */
  private async recentRuns(connectorId: string): Promise<ConnectorRun[]> {
    try {
      return await this.requireStore().listRuns(connectorId, RUN_SCAN_LIMIT);
    } catch (error) {
      this.logger.warn(`Could not read the recent runs of ${connectorId}: ${say(error)}`);
      return [];
    }
  }

  /**
   * Collect the staged rows of runs nobody is going to resume.
   *
   * Bounded on both axes — the last {@link RUN_SCAN_LIMIT} runs of this
   * connector, and only those that failed longer ago than the retention window
   * — so it costs no query of its own and cannot turn a load into a table scan.
   * Failures inside it are swallowed deliberately: a housekeeping problem must
   * never be the reason a load did not happen.
   *
   * **`failed`, and not `running`.** A run still marked `running` may be one; a
   * run that is genuinely in flight and whose stages this dropped would lose its
   * own inputs mid-graph. That is why the pair in {@link beginRun} is two rules
   * — the other one is what turns an abandoned `running` row into a `failed`
   * one, at which point this can collect it a retention window later.
   */
  private async sweepAbandonedStages(runs: ConnectorRun[], keepSnapshotId: string): Promise<void> {
    try {
      const store = this.requireStore();
      const cutoff = Date.now() - STAGE_RETENTION_MS;
      for (const run of runs) {
        if (run.snapshotId === keepSnapshotId) continue;
        if (run.status !== 'failed') continue;
        const finishedAt = Date.parse(run.finishedAt ?? run.startedAt);
        if (!Number.isFinite(finishedAt) || finishedAt > cutoff) continue;
        const dropped = await store.dropStages(run.snapshotId);
        if (dropped > 0) {
          this.logger.log(
            `Dropped ${dropped} staged batches left by failed run ${run.snapshotId}.`,
          );
        }
      }
    } catch (error) {
      this.logger.warn(`Could not sweep abandoned stages: ${say(error)}`);
    }
  }

  /* --- the node kinds this service can execute ------------------------- */

  private async runSource(
    node: WorkflowSourceNode,
    input: WorkflowNodeStepInput,
    startedAt: number,
  ): Promise<WorkflowNodeStepOutput> {
    const logs: string[] = [];
    const { connector, owner } = await this.resolveSourceNode(node);

    // A watermark belongs to the connector the node reads through, keyed by
    // node id: two nodes reading the same connector are two different reads and
    // one flat blob would let them overwrite each other. A node configured
    // inline has no connector and therefore nowhere to keep one, which is why
    // it cannot run incrementally — said out loud rather than silently ignored.
    const state = nodeState(owner, node.id);
    const wanted = node.mode === 'incremental' ? 'incremental' : 'full';
    const mode = wanted === 'incremental' && owner ? 'incremental' : 'full';
    if (wanted === 'incremental' && !owner) {
      logs.push(
        `"${node.name}" asks to read incrementally but is configured inline, so it has nowhere to keep a watermark and read everything instead.`,
      );
    }

    const fetcher = SOURCES[connector.kind];
    if (!fetcher) {
      throw new BadRequestException(
        `Source "${node.name}" is a ${connector.kind} source and there is no fetcher for that kind. The kind list and the fetcher map are meant to move together.`,
      );
    }

    // Staged as it arrives. This used to buffer the whole read before writing a
    // batch of it, and the comment that stood here said the buffer bought
    // nothing to remove because `stage` was one write of one finished array.
    // That was true of `stage`; it was never true of the fetchers. A streamed
    // source hands rows over as it finds them, so the array in the middle was
    // the only thing holding the load — and it held it inside a durable step,
    // on top of whatever the parse was already holding. Now the fetcher's
    // stream is written a batch at a time and the next batch is not asked for
    // until the previous write has finished, which is what carries the
    // back-pressure from the stage store all the way to the file descriptor.
    //
    // A fetcher that hands back an array is unchanged and loses nothing: it had
    // the whole result before it returned, and {@link toRecordStream} yields out
    // of that array rather than copying it.
    const stream = toRecordStream(
      await fetcher({
        connector,
        secret: resolveSecret(connector),
        state: state.committed,
        mode,
        storage: this.storage?.manager(),
        catalog: this.catalogReader(),
      }),
    );

    const output = await this.stageStream(input.runId, node.id, stream.records);

    logs.push(
      `Fetched ${output.seen} records from ${connector.kind}${
        output.dropped > 0 ? `, ${output.dropped} of which were not objects and were dropped` : ''
      }.`,
    );
    // Immediately under the count they do not agree with, which is the whole
    // point of them: a source that skipped rows while parsing says so here,
    // beside the number a reader is about to believe. See `FetchResult.notes`,
    // and `RecordStream.notes` on why asking is only legal now — a streamed
    // read's blank-line ledger is a running count, and a note asked for before
    // the last row would report a number smaller than the truth. That is why
    // this line moved *below* the staging rather than staying above it.
    logs.push(...stream.notes());
    // Emphatically not an error. A source with nothing to read is an ordinary
    // outcome — the sink decides what to do about a load that produced nothing,
    // because the sink is the only node that can see the whole graph's output.
    if (output.ref.rowCount === 0) {
      logs.push(`"${node.name}" read nothing this run.`);
    }
    if (stream.streamed) {
      logs.push(
        `"${node.name}" staged its ${output.ref.batches} batches as they arrived; nothing held the whole read.`,
      );
    }

    await this.clearStaleTail(input.runId, node.id, output.ref.batches, logs);

    // Asked only now, and that timing is the watermark rule rather than tidiness.
    // `RecordStream.state` is a function precisely because a stream's watermark
    // is not known until it has drained: the S3 fetcher appends an object key to
    // `completed` only after that object's *last* record has been yielded, so a
    // read that dies on object 4 of 10 never reaches this line and advances
    // nothing. The same holds one level up now that staging is incremental — a
    // run that dies after batch 7 of 20 throws out of the loop above, so this is
    // not reached and no `pending` is written. The batches it did stage sit in an
    // uncommitted snapshot and are read again next time, which is the
    // at-least-once behaviour every other mid-run failure here has.
    const settled = stream.state();

    // Written as *pending*, never as the watermark itself. Advancing it here
    // would promise never to read those records again on behalf of a run that
    // has not committed anything yet, and a failure at the next node would then
    // skip data nobody stored. The sink promotes it, after the commit.
    if (settled && owner) {
      await this.requireStore().saveConnectorState(owner.id, {
        ...(owner.state ?? {}),
        [node.id]: { ...state.raw, pending: settled },
      });
      logs.push(
        `Staged a new watermark for "${node.name}" (${Object.keys(settled).join(', ')}); it is promoted only if this run commits.`,
      );
    }

    return {
      nodeId: node.id,
      output: output.ref,
      rows: output.ref.rowCount,
      elapsedMs: Date.now() - startedAt,
      logs: safeLogLines(logs, LOG_LINES_PER_NODE),
    };
  }

  private async runTransform(
    node: WorkflowTransformNode,
    workflow: CatalogWorkflow,
    input: WorkflowNodeStepInput,
    startedAt: number,
  ): Promise<WorkflowNodeStepOutput> {
    const logs: string[] = [];
    const transform = await this.resolveTransform(node);

    if (transformMode(transform) === 'record' && supportsTransformStreaming(this.transforms)) {
      return this.streamTransform(node, transform, workflow, input, startedAt, logs);
    }

    // Everything at once, because that is the batch contract: a `'batch'`
    // transform is called once with every record precisely so that it can
    // deduplicate, aggregate and join, none of which can be done a row at a
    // time. The whole of a node's input is therefore in this process's heap
    // while it runs — the same property the single-transform runner has for the
    // same mode, and the property the per-record mode above exists to remove.
    const records = await this.readInputs(input.inputs);

    // Resolved here, in the step, rather than anywhere the workflow body could
    // reach. `env` and `environment` are the only two reads in the context that
    // could answer differently after a redeploy, and inside a step they are
    // covered by the step's own checkpoint: a replay returns the recorded
    // output and never re-runs the code. See `code-context.ts` on why a
    // predicate evaluated in a body does not get that for free.
    const admitted = allowlistedCodeEnv();
    logs.push(...admitted.notes);

    const result = await this.transforms.run(transform, records, {
      context: codeContext({
        runId: input.runId,
        workflow: { id: workflow.id, name: workflow.name, version: input.workflowVersion },
        node: { id: node.id, name: node.name },
        environment: namedEnvironment(this.environmentName),
        rowCount: records.length,
        // The step's own input, which is the graph's inbound edges in order —
        // the same handles the call node hands a callee, and the same ones a
        // conditional's predicate will read to ask whether anything arrived.
        inputs: input.inputs,
        env: admitted.env,
      }),
    });
    logs.push(
      `Transform "${transform.name}" v${transform.version} turned ${records.length} records into ${result.rows.length} rows in ${result.elapsedMs}ms.`,
      ...result.logs,
    );

    const output = await this.stage(input.runId, node.id, result.rows, logs);
    return {
      nodeId: node.id,
      output,
      transformVersion: transform.version,
      rows: result.rows.length,
      elapsedMs: Date.now() - startedAt,
      logs: safeLogLines(logs, LOG_LINES_PER_NODE),
    };
  }

  /**
   * A per-record transform node: stage in, child, stage out, one batch at a
   * time.
   *
   * ## Why this is the filter node's loop and not the transform node's
   *
   * {@link runFilter} already solved this exact problem and its docblock argues
   * it at length: read one staged batch, do the per-row work, write what came
   * out, and never let `readInputs` materialise a node's whole input. The only
   * difference here is that the per-row work happens in another process. So the
   * shape is deliberately the filter's — the same coalescing into full batches,
   * the same running batch count, the same {@link clearStaleTail} — rather than
   * a second answer to where a batch boundary falls.
   *
   * The survivors are **coalesced** for the reason the filter gives: a transform
   * that drops most of what it sees would otherwise write thousands of batches
   * of a handful of rows, and the stage store holds a row per batch. The carry
   * is capped at `BATCH_SIZE`, so the heap holds two input batches (one being
   * worked on, one read ahead of it), one wire
   * chunk and one output batch — a constant, whatever the load weighs.
   *
   * ## What is not the same as the connector path
   *
   * A node reads from the stage store and writes back to it, so the round trip
   * through storage is still there and this does not make a graph as cheap as a
   * single streamed connector. What it removes is the thing the batch path's own
   * comment admitted to: the whole of a node's input in this process's heap, at
   * once, with a copy of the output beside it.
   *
   * ## Batch numbering, and a retry
   *
   * A running count of the batches actually written, exactly as the filter's is.
   * That makes it a pure function of `input.inputs` and the transform — both
   * checkpointed, since the code is resolved through a pin or a version — so a
   * retried node writes the same numbers over the same stage and each one
   * replaces itself. A failure part way through leaves batches under this node's
   * name that the returned ref does not cover; nothing reads them, and the next
   * attempt overwrites them and sweeps the tail.
   */
  private async streamTransform(
    node: WorkflowTransformNode,
    transform: CatalogTransform,
    workflow: CatalogWorkflow,
    input: WorkflowNodeStepInput,
    startedAt: number,
    logs: string[],
  ): Promise<WorkflowNodeStepOutput> {
    const store = this.requireStore();
    const admitted = allowlistedCodeEnv();
    logs.push(...admitted.notes);

    const stream = await this.transforms.runStream(transform, this.streamInputs(input.inputs), {
      context: codeContext({
        runId: input.runId,
        workflow: { id: workflow.id, name: workflow.name, version: input.workflowVersion },
        node: { id: node.id, name: node.name },
        environment: namedEnvironment(this.environmentName),
        // Known here where the connector's is not: a node's input has already
        // been staged, so the count is the sum of what the refs say and it is
        // available before a record is read.
        rowCount: input.inputs.reduce((total, ref) => total + ref.rowCount, 0),
        inputs: input.inputs,
        env: admitted.env,
      }),
    });

    let batches = 0;
    let kept = 0;
    const carry: Array<Record<string, unknown>> = [];
    const flush = async (rows: Array<Record<string, unknown>>) => {
      batches += 1;
      await store.writeStage({ runId: input.runId, nodeId: node.id, batch: batches, rows });
    };

    for await (const row of stream.rows) {
      kept += 1;
      carry.push(row);
      if (carry.length >= BATCH_SIZE) await flush(carry.splice(0, BATCH_SIZE));
    }
    if (carry.length > 0) await flush(carry.splice(0, carry.length));

    const summary = stream.summary();
    logs.push(
      `Transform "${transform.name}" v${transform.version} ran per record over a stream, turning ${summary.recordsIn} records into ${summary.rowsOut} rows in ${summary.elapsedMs}ms. Nothing held the node's whole input.`,
      ...summary.logs,
    );
    await this.clearStaleTail(input.runId, node.id, batches, logs);

    return {
      nodeId: node.id,
      output: { runId: input.runId, nodeId: node.id, batches, rowCount: kept },
      transformVersion: transform.version,
      rows: kept,
      rowsIn: summary.recordsIn,
      elapsedMs: Date.now() - startedAt,
      logs: safeLogLines(logs, LOG_LINES_PER_NODE),
    };
  }

  /**
   * A node's input as a stream, one staged batch pulled at a time.
   *
   * The counterpart to {@link readInputs}, and the reason it is a generator
   * rather than a method returning an array is the whole of the change: nothing
   * asks the store for batch `n + 2` until every record of batch `n` has been
   * handed to the child. That is what carries the back-pressure from the write
   * side all the way to the read side.
   */
  private async *streamInputs(refs: WorkflowStageRef[]): AsyncGenerator<unknown> {
    const store = this.requireStore();
    for await (const rows of stagedBatches(store, refs)) {
      for (const row of rows) yield row;
    }
  }

  /**
   * Decide which branch runs, once, and hand the rows straight on.
   *
   * ## Three things it deliberately does not do
   *
   * It does not **read the rows**. The output it returns is the ref of the stage
   * its input already occupies, so a gate costs no copy of the dataset and the
   * successors on the taken branch read the upstream node's batches directly.
   * (`validateWorkflow` guarantees exactly one inbound edge; the empty ref below
   * is for a graph that reached here without one, which would be a bug in the
   * validator rather than a shape to support.)
   *
   * It does not **skip anything itself**. Which nodes are skipped is decided by
   * the two loops that walk the plan, from the branch recorded here, using one
   * shared rule (`workflowNodeRuns`). A node that also worked out the skip set
   * would be a second implementation of it, and the two would eventually
   * disagree about a diamond.
   *
   * It does not **re-decide on a replay**. This method is only ever reached
   * inside a durable step or inline, and a durable step's output is
   * checkpointed: a resumed run reads the branch back out of its own history and
   * never arrives here again. That is what makes it safe for the predicate to
   * read something as pod-local as an environment variable.
   *
   * ## The seam
   *
   * `readPredicateEnv` is the single point where this node touches the
   * environment. A richer context for code-bearing nodes — an allow-list, a
   * `catalog` object — is being built elsewhere; when it lands, that function is
   * what it replaces, and everything else here is unaffected because the
   * decision is recorded rather than recomputed.
   *
   * The row-count predicate does not go near that seam at all: it reads a number
   * off `input.inputs`, which is the step's own checkpointed input, so it is a
   * pure function of what was already written down. See `evaluateRowCount`.
   */
  private async runIf(
    node: WorkflowIfNode,
    input: WorkflowNodeStepInput,
    startedAt: number,
  ): Promise<WorkflowNodeStepOutput> {
    const { matched, tested } = evaluatePredicate(node, input);
    const branch: WorkflowBranchLabel = matched ? 'then' : 'else';
    const passed = input.inputs[0];

    return {
      nodeId: node.id,
      // The input's ref, unchanged. Its `nodeId` names the upstream node, which
      // is where the rows actually are — this node stages nothing.
      output: passed ?? { runId: input.runId, nodeId: node.id, batches: 0, rowCount: 0 },
      branch,
      rows: passed?.rowCount ?? 0,
      elapsedMs: Date.now() - startedAt,
      logs: safeLogLines(
        [
          `"${node.name}" ${tested}, so the "${branch}" branch runs and everything reached only through "${matched ? 'else' : 'then'}" is skipped. This decision is recorded on the run and replayed rather than asked again.`,
        ],
        LOG_LINES_PER_NODE,
      ),
    };
  }

  /**
   * Drop the rows that fail the predicate — **one staged batch at a time**.
   *
   * ## Why the loop looks like this
   *
   * The obvious implementation is `readInputs()` followed by `.filter()`, and it
   * is the one thing this node must not do. `readInputs` materialises the whole
   * of a node's input in this process's heap — which is the transform contract
   * and is honest there, because code that deduplicates or joins genuinely needs
   * every record — and a single synchronous `.filter` over millions of objects
   * holds the event loop for its entire duration. That is precisely the defect
   * this project spent a day removing from the ingestion write path, and a filter
   * over `obj_pribuybuylistdetail` is 7,637,391 objects of ~80 properties.
   *
   * So this reads one staged batch, tests it, and writes what survived: at most
   * `BATCH_SIZE` rows are compared between two `await`s, and the heap holds one
   * input batch plus one output batch rather than a dataset. Nothing here scales
   * with the size of the load except the number of iterations.
   *
   * The survivors are **coalesced** into full batches rather than written one
   * output batch per input batch. A filter keeping 1% would otherwise write
   * fifteen thousand batches of five rows for seventy-six thousand rows, and the
   * stage store would hold a row per batch. The carry buffer is capped at
   * `BATCH_SIZE`, so the bound above still holds.
   *
   * Batch numbering is a running count of the batches actually written, which is
   * a pure function of `input.inputs` and the predicate — both checkpointed —
   * so a retried filter writes the same numbers over the same stage and each one
   * replaces itself. The stale tail is cleared for the reason {@link stage}
   * gives, through the same helper.
   *
   * ## The pushdown seam
   *
   * **This is the marked place.** Today the predicate is evaluated here, over
   * rows that have already been fetched, staged and read back. The predicate is
   * shaped so it could instead be compiled into a `WHERE` and handed to the
   * source, and then these rows would never leave the database — the mechanism
   * to reuse is `boundStatement` in `sources.ts`, which already wraps an
   * author's SQL as `SELECT * FROM (…) AS … WHERE <quoted> > $1` with the
   * identifier quoted per dialect and the value bound.
   *
   * Two things are actually in the way, and neither is the predicate:
   *
   * 1. `SourceFetcher` takes a connector, a secret, a watermark and a mode, and
   *    knows nothing about the graph; `runSource` dispatches through
   *    `SOURCES[connector.kind]`. The predicate would have to be resolved from
   *    the graph in `executeNode` (which does hold the workflow), threaded
   *    through `FetchContext`, refused by the four fetchers that cannot honour
   *    it, and kept out of `describeSql`, which shares `sqlTarget` with the
   *    fetch path.
   * 2. A pushed-down filter cannot report `rowsIn`. The rows it removed were
   *    never read, so the honest answer becomes "nothing was dropped" — deleting
   *    the very reporting this node exists to provide — and recovering the number
   *    means a second `COUNT(*)` over the unfiltered query, which is the scan the
   *    pushdown was for.
   *
   * Both are decisions rather than typing, so they belong to the change that
   * makes the move. What is *not* deferred is the part that would have made it
   * impossible later: the predicate is closed, its columns are already
   * constrained to the identifier pattern `boundStatement` requires, and every
   * comparison follows SQL's three-valued logic (see `workflowFilterMatches`) so
   * that pushing it down cannot change which rows a type ends up holding.
   */
  private async runFilter(
    node: WorkflowFilterNode,
    input: WorkflowNodeStepInput,
    startedAt: number,
  ): Promise<WorkflowNodeStepOutput> {
    const store = this.requireStore();
    const logs: string[] = [];

    // Built once, outside the row loop, so testing a row allocates nothing. See
    // `workflowFilterMatches` on what "incomparable" means and why such a row is
    // dropped rather than kept.
    const incomparable = new Map<string, number>();
    const note = (column: string) => incomparable.set(column, (incomparable.get(column) ?? 0) + 1);

    let rowsIn = 0;
    let kept = 0;
    let batches = 0;
    const carry: Array<Record<string, unknown>> = [];
    const flush = async (rows: Array<Record<string, unknown>>) => {
      batches += 1;
      await store.writeStage({ runId: input.runId, nodeId: node.id, batch: batches, rows });
    };

    for await (const rows of stagedBatches(store, input.inputs)) {
      rowsIn += rows.length;
      for (const row of rows) {
        if (!workflowFilterMatches(node.predicate, row, note)) continue;
        kept += 1;
        carry.push(row);
      }
      while (carry.length >= BATCH_SIZE) await flush(carry.splice(0, BATCH_SIZE));
    }
    if (carry.length > 0) await flush(carry.splice(0, carry.length));

    logs.push(...filterLogLines(node, { rowsIn, kept, incomparable }));
    await this.clearStaleTail(input.runId, node.id, batches, logs);

    return {
      nodeId: node.id,
      output: { runId: input.runId, nodeId: node.id, batches, rowCount: kept },
      rows: kept,
      rowsIn,
      elapsedMs: Date.now() - startedAt,
      logs: safeLogLines(logs, LOG_LINES_PER_NODE),
    };
  }

  /**
   * Renaming columns, one staged batch at a time, without decoding a row.
   *
   * ## Why this is not `readStage().map()`
   *
   * It could be, and it would be correct and about twenty times slower than it
   * needs to be. A staged batch is a shape dictionary: the column names live
   * once, in `shapes`, and the data lives in positional arrays that do not care
   * what the columns are called. `readStage` decodes that into one object per
   * row with one string key per column — which is precisely the work a rename
   * does not need done. So this reads the **payload** and hands it to
   * `renameStagePayload`, which rewrites `shapes` and hands the same `values`
   * arrays back by reference.
   *
   * For a 103,087-row load that is tens of strings instead of a hundred thousand
   * objects, and it is the whole reason the node exists as a kind rather than as
   * a transform somebody writes in four lines of JavaScript.
   *
   * **It stops being true when `unnamed` is `drop`.** Dropping a column removes
   * a position from every row, so `values` is rebuilt and the cost is back to
   * O(rows). Both are supported, they are genuinely different operations, and
   * the run log says which one happened rather than leaving it to be inferred.
   *
   * ## The fallback, and why it exists rather than a hard requirement
   *
   * `readStagePayload`/`writeStagePayload` are optional members of
   * {@link CatalogStageStore}, so a store written against the shipped interface
   * does not stop working when this node ships. When they are absent the rows
   * are read, re-encoded, renamed by *the same function*, and decoded back. That
   * round trip is the slow path and it is taken deliberately: two
   * implementations of "what does this rename mean" is how a fallback ends up
   * disagreeing with the fast path about a collision.
   *
   * ## What it never does
   *
   * Hold the load. It reads one batch, rewrites it, writes it, and moves on —
   * so a `source → rename → sink` graph never has more than one batch of rows in
   * the heap at once, and nothing here scales with the size of the load except
   * the number of iterations. That is a property of the operation rather than of
   * this implementation: a rename is per record and cannot aggregate, sort or
   * deduplicate, which is exactly what a transform node cannot promise.
   *
   * Batch numbering is a position in the ordered list of input batches, not a
   * running count — the rule {@link runSink} states — so a retried rename writes
   * the same numbers over the same stage and each one replaces itself.
   */
  private async runRename(
    node: WorkflowRenameNode,
    input: WorkflowNodeStepInput,
    startedAt: number,
  ): Promise<WorkflowNodeStepOutput> {
    const store = this.requireStore();
    const logs: string[] = [];
    const plan: StageRenamePlan = {
      columns: new Map(Object.entries(node.columns)),
      dropUnnamed: workflowRenameUnnamed(node) === 'drop',
    };
    const fast = supportsStagePayloads(store);

    const matched = new Set<string>();
    let rows = 0;
    let batch = 0;
    let shapesRewritten = 0;
    // Starts true and is turned off by any batch that had to move a value, so a
    // run whose store took the fallback path cannot report the fast one.
    let metadataOnly = fast;

    for (const ref of input.inputs) {
      for (let number = 1; number <= ref.batches; number += 1) {
        batch += 1;
        const source = { runId: ref.runId, nodeId: ref.nodeId, batch: number };
        // `readStage` answers `[]` for a batch that is not there and
        // `readStagePayload` answers `undefined`; both mean "nothing was staged
        // here", and both are written back as an empty batch so the tail stays
        // aligned with what this node claims to have produced.
        const stored = fast
          ? await store.readStagePayload(source)
          : encodeStageRows(await store.readStage(source));
        if (stored === undefined) {
          await store.writeStage({ runId: input.runId, nodeId: node.id, batch, rows: [] });
          continue;
        }

        const renamed = renameStagePayload(stored, plan);
        for (const column of renamed.matched) matched.add(column);
        rows += renamed.rows;
        shapesRewritten += renamed.shapesRewritten;
        if (!renamed.metadataOnly) metadataOnly = false;

        if (fast) {
          await store.writeStagePayload({
            runId: input.runId,
            nodeId: node.id,
            batch,
            payload: renamed.payload,
            rows: renamed.rows,
          });
        } else {
          await store.writeStage({
            runId: input.runId,
            nodeId: node.id,
            batch,
            rows: decodeStageRows(renamed.payload),
          });
        }
      }
    }

    logs.push(
      ...renameLogLines(node, { rows, batches: batch, shapesRewritten, metadataOnly, matched }),
    );
    await this.clearStaleTail(input.runId, node.id, batch, logs);

    return {
      nodeId: node.id,
      output: { runId: input.runId, nodeId: node.id, batches: batch, rowCount: rows },
      rows,
      elapsedMs: Date.now() - startedAt,
      logs: safeLogLines(logs, LOG_LINES_PER_NODE),
    };
  }

  /**
   * Group the rows and summarise each group — **one staged batch in, groups
   * held, one pass out.**
   *
   * ## The shape of the loop is the whole feature
   *
   * The obvious implementation is `readInputs()` and then a `reduce`, and it is
   * the thing this node exists to stop doing. `readInputs` materialises the
   * whole of a node's input in this process's heap, which is the transform
   * contract and is what flip's `wo` derivation has to use today: 44,720
   * records in memory, handed to a child process as 65.51 MiB of stdin, which
   * answers with a single 25.01 MiB JSON line — **78.2% of the hard 32 MiB
   * output cap**, buffered by the parent as one string. At 1.28× that file it is
   * killed at the cap.
   *
   * So this reads one staged batch, folds it into {@link AggregateTable}, and
   * drops it. What is held between batches is the **group table** and nothing
   * else: 16,119 accumulator rows for that same derivation, against 44,720
   * records. The input side of this node does not scale with the size of the
   * load at all.
   *
   * ## It is not a stream on the way out, and that is arithmetic
   *
   * No aggregate can emit its first group before it has read its last record —
   * the next record might belong to that group. This is the one node in the
   * graph that is a genuine barrier, and pretending otherwise would mean
   * emitting groups that are later revised, which the stage cannot express. What
   * it can promise, and does, is that the barrier costs **groups** rather than
   * **rows**.
   *
   * The output is coalesced into full batches, the rule {@link runFilter} states
   * and for the same reason: an aggregate that produces three rows per input
   * batch would otherwise write a stage row per batch.
   *
   * ## Numbering, and what a retry does
   *
   * Batch numbering is a running count of the batches actually written, which is
   * a pure function of `input.inputs` and the node's config — both checkpointed
   * — so a retried aggregate writes the same numbers over the same stage and
   * each one replaces itself. The stale tail is cleared through the same helper
   * {@link stage} uses. The fold is deterministic given the same staged input,
   * so "the same numbers" is a claim about the values too and not only the
   * count.
   *
   * ## Refusals come out as 400s with the sentence intact
   *
   * `WorkflowAggregateError` is the fold saying the data cannot be summarised
   * the way the node says — a mixed-type `min`, text in a `sum`, a `join` past
   * its bound, more groups than the ceiling. Every one of those has a message
   * naming the column, the group and the values, and every one of them is a case
   * where MySQL would have answered something plausible and wrong. Rethrown as a
   * `BadRequestException` so the run records the sentence rather than a stack.
   */
  private async runAggregate(
    node: WorkflowAggregateNode,
    input: WorkflowNodeStepInput,
    startedAt: number,
  ): Promise<WorkflowNodeStepOutput> {
    const store = this.requireStore();
    const logs: string[] = [];
    const table = this.buildAggregateTable(node);

    let batches = 0;
    const carry: Array<Record<string, unknown>> = [];
    const flush = async (rows: Array<Record<string, unknown>>) => {
      batches += 1;
      await store.writeStage({ runId: input.runId, nodeId: node.id, batch: batches, rows });
    };

    try {
      for await (const rows of stagedBatches(store, input.inputs)) {
        for (const row of rows) table.push(row);
      }

      for (const row of table.emit()) {
        carry.push(row);
        // Awaited inside the emit loop rather than after it, so the groups are
        // handed off as they are read and the heap never holds the table *and*
        // a full copy of its output.
        while (carry.length >= BATCH_SIZE) await flush(carry.splice(0, BATCH_SIZE));
      }
      if (carry.length > 0) await flush(carry.splice(0, carry.length));
    } catch (error) {
      // Narrowed rather than asserted: anything else is a bug and keeps its own
      // stack, which is the difference between "this data cannot be aggregated"
      // and "this code is broken".
      if (error instanceof WorkflowAggregateError) throw new BadRequestException(error.message);
      throw error;
    }

    const stats = table.stats();
    logs.push(...aggregateLogLines(node, stats));
    await this.clearStaleTail(input.runId, node.id, batches, logs);

    return {
      nodeId: node.id,
      output: { runId: input.runId, nodeId: node.id, batches, rowCount: stats.groups },
      rows: stats.groups,
      rowsIn: stats.rowsIn,
      elapsedMs: Date.now() - startedAt,
      logs: safeLogLines(logs, LOG_LINES_PER_NODE),
    };
  }

  /**
   * Enriching each row from a reference dataset, with only one side held.
   *
   * ## The shape, and it is the whole node
   *
   * The reference stage is read **once**, into a `Map` keyed by
   * {@link workflowLookupKey} and holding only the values of the named fields.
   * Then the driving stages stream past it a batch at a time, and nothing
   * accumulates: the heap holds the map plus two batches, whatever the driving side
   * weighs. That is why this is a node kind and not a transform — a transform is
   * a function over what it is given, so a join written as one is handed both
   * sides at once, and the whole-batch version of this exact join reached 78% of
   * a hard 32 MiB output bound on 44,720 rows.
   *
   * The map holds the **named fields**, not the reference rows. A reference table
   * is usually far wider than the two or three columns anybody wants off it, and
   * retaining the rows would make the memory bill a property of somebody else's
   * schema rather than of this node's config.
   *
   * ## The bound, checked before anything is held
   *
   * A staged input announces its `rowCount`, so the reference is refused for
   * being too large *before* the first row is read back. A bound discovered by
   * allocating until it hurts is a bound that has already done the damage — and
   * the damage here is a pod killed by the kernel, which produces no run log, no
   * failed node and no message at all.
   *
   * ## Why it decodes rows, unlike a rename
   *
   * {@link runRename} reads the staged *payload* and never decodes a row, because
   * a rename is a rewrite of the column list. A lookup cannot do that: it adds
   * values that differ per row, so the output batch is genuinely new data and
   * `readStage`/`writeStage` are the honest interface. Reading the reference
   * through the payload path would save materialising its rows once, which is not
   * the cost that matters — the map is built either way and outlives them.
   *
   * ## Retries
   *
   * Batch numbering is a running count of the batches actually written, the rule
   * {@link runFilter} follows and for the same reason: under
   * `unmatched: 'drop'` the output batch count is not the input's. It is a pure
   * function of `input.inputs` and the node's config — both checkpointed — so a
   * retried lookup writes the same numbers over the same stage and each one
   * replaces itself. The stale tail is cleared through the same helper.
   */
  private async runLookup(
    node: WorkflowLookupNode,
    input: WorkflowNodeStepInput,
    startedAt: number,
  ): Promise<WorkflowNodeStepOutput> {
    const store = this.requireStore();
    const logs: string[] = [];
    const fields = Object.entries(node.fields);
    const { referenceRefs, drivingRefs, referenceRows } = lookupInputs(node, input);
    const reference = await this.buildLookupReference(node, referenceRefs, fields, logs);

    const tally = lookupTally();
    let batches = 0;
    const carry: Array<Record<string, unknown>> = [];
    const flush = async (rows: Array<Record<string, unknown>>) => {
      batches += 1;
      await store.writeStage({ runId: input.runId, nodeId: node.id, batch: batches, rows });
    };

    for await (const rows of stagedBatches(store, drivingRefs)) {
      tally.rowsIn += rows.length;
      joinBatch({ node, rows, reference, fields, tally, carry });
      while (carry.length >= BATCH_SIZE) await flush(carry.splice(0, BATCH_SIZE));
    }
    if (carry.length > 0) await flush(carry.splice(0, carry.length));

    const rows = workflowLookupUnmatched(node) === 'drop' ? tally.matched : tally.rowsIn;
    logs.push(...lookupLogLines(node, { ...tally, rows, referenceRows }));
    await this.clearStaleTail(input.runId, node.id, batches, logs);

    return {
      nodeId: node.id,
      output: { runId: input.runId, nodeId: node.id, batches, rowCount: rows },
      rows,
      rowsIn: tally.rowsIn,
      elapsedMs: Date.now() - startedAt,
      logs: safeLogLines(logs, LOG_LINES_PER_NODE),
    };
  }

  /**
   * The fold, built before a row is read.
   *
   * Separate so the refusal a *configuration* earns is told apart from the
   * refusal the *data* earns: a node that could never have been stored fails
   * here, before any staged batch is opened, and says so.
   */
  private buildAggregateTable(node: WorkflowAggregateNode): AggregateTable {
    try {
      return new AggregateTable(node);
    } catch (error) {
      if (error instanceof WorkflowAggregateError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  /**
   * The reference side, read once and indexed by key.
   *
   * ## What it refuses, and what it merely counts
   *
   * **Two reference rows for one key are refused when they disagree** about any
   * named field, and collapsed when they agree — the rule
   * {@link WorkflowLookupNode.fields} argues for. Agreeing costs nobody anything
   * because there is no winner to pick; disagreeing means one row's data would
   * survive and the other's would not, and every rule for choosing which is
   * arbitrary. flip's own reader is the argument: it keeps the *last* duplicate
   * for the plan map and the *first* for the unit dictionary, forty lines apart
   * in one file, and neither key column has a unique constraint.
   *
   * It fails here rather than at the first driving row that hits the key, so a
   * conflicted reference stops the node before any output is written rather than
   * at row ninety thousand.
   *
   * **A reference row with no key is not indexed, and is counted.** Refusing the
   * whole reference over one of those would make the node unusable against the
   * data it was built for — flip writes `planId: row.planId ?? ""` when a load
   * has no code, so an empty-string key is in the table by construction — and
   * indexing it would make one keyless row the answer for every keyless driving
   * row.
   *
   * The values are held as a positional array parallel to `fields` rather than as
   * an object per key, which is the same argument the stage encoding makes one
   * layer down: the names are the same for every entry, so storing them per entry
   * is the map's largest cost and none of it is information.
   */
  private async buildLookupReference(
    node: WorkflowLookupNode,
    refs: readonly WorkflowStageRef[],
    fields: ReadonlyArray<[string, string]>,
    logs: string[],
  ): Promise<Map<string, unknown[]>> {
    const store = this.requireStore();
    const reference = new Map<string, unknown[]>();
    let rowsRead = 0;
    let keyless = 0;
    let repeated = 0;

    for await (const rows of stagedBatches(store, refs)) {
      rowsRead += rows.length;
      for (const row of rows) {
        const key = workflowLookupKey(row[node.referenceKey]);
        if (key === undefined) {
          keyless += 1;
          continue;
        }
        const values = fields.map(([from]) => row[from]);
        const already = reference.get(key);
        if (already === undefined) {
          reference.set(key, values);
          continue;
        }
        repeated += 1;
        refuseDisagreeingReference(node, key, fields, already, values);
      }
    }

    logs.push(
      ...lookupReferenceLogLines(node, { rowsRead, keyless, repeated, keys: reference.size }),
    );
    return reference;
  }

  /**
   * The only node that writes, and the only node that commits.
   *
   * It publishes through `appendRowsAsSystem` and `commitAsSystem` — the same
   * pair the single-transform connector uses, with the same numbered batches —
   * so a workflow run is a snapshot load like any other and there is one way
   * rows arrive rather than two to keep in agreement.
   */
  private async runSink(
    drawn: WorkflowSinkNode,
    workflow: CatalogWorkflow,
    input: WorkflowNodeStepInput,
    startedAt: number,
  ): Promise<WorkflowNodeStepOutput> {
    const logs: string[] = [];
    const store = this.requireStore();
    // Resolved before anything is written, and `applyReusableNode` refuses a
    // body whose `targetType` has moved away from the one on the node. So the
    // type this commits into is always the type the graph was grant-checked
    // against when it was saved — a shared sink cannot repoint a load into a
    // type nobody here was granted, and the attempt fails naming both.
    const node = await this.applyReuse(drawn);
    const labels = sinkLabels(workflow.name, input.expectShrink);
    if (labels[EXPECT_SHRINK_LABEL]) {
      // Said in the run's own log, because the label lives on the snapshot and
      // nobody reads a snapshot's labels while wondering why a load was allowed
      // through. Read back off the labels rather than off the input, so the line
      // and the snapshot cannot disagree about what was acknowledged.
      logs.push(
        `This load is allowed to lose rows: ${labels[EXPECT_SHRINK_LABEL]} — the row-count bound stands down for this snapshot only.`,
      );
    }
    const incremental = node.mode === 'incremental';

    // The batch number is a position in the ordered list of the stages this
    // node reads, and never a running count of the batches that had rows. That
    // makes it a pure function of `input.inputs`, which is checkpointed — so a
    // retried sink writes the *same* batch numbers over the same snapshot and
    // each one replaces itself, rather than shifting by one and leaving the
    // previous attempt's tail behind in the committed data.
    let batch = 0;
    let written = 0;
    const staged = input.inputs.map((ref) => ({ ...ref, runId: input.runId }));
    for await (const rows of stagedBatches(store, staged)) {
      batch += 1;
      if (rows.length === 0) continue;
      const result = await this.publish.appendRowsAsSystem(
        input.principalId,
        node.targetType,
        input.runId,
        rows,
        labels,
        batch,
      );
      written += result.written;
    }

    // A full load that produced nothing must not commit. The snapshot model
    // repoints the live view at whatever was committed, so an empty full
    // snapshot deletes a good dataset — and the source being briefly empty, or
    // a transform quietly returning `[]`, is exactly how that happens. An
    // incremental load producing nothing is a different fact entirely: the
    // carry-forward below turns "nothing changed" into the complete dataset.
    if (written === 0 && !incremental) {
      throw new BadRequestException(
        `Nothing reached the sink "${node.name}", so there is nothing to commit for ${node.targetType}. Committing an empty snapshot would repoint the live view at no rows, so this run stops instead and leaves the previous snapshot serving.`,
      );
    }

    if (incremental) {
      // After the last batch and before the commit, exactly where the
      // single-transform runner puts it: the merge is decided against the rows
      // present when it runs, and the store refuses to commit a snapshot whose
      // batches arrived after its merge.
      const merged = await this.publish.carryForwardAsSystem(
        input.principalId,
        node.targetType,
        input.runId,
        labels,
      );
      logs.push(
        merged.from
          ? `Carried ${merged.carried} unchanged rows forward from snapshot ${merged.from}; ${merged.total} rows in this snapshot.`
          : `Nothing committed for ${node.targetType} yet, so this run stands as the whole dataset (${merged.total} rows).`,
      );
    }

    const ref = await this.publish.commitAsSystem(input.principalId, node.targetType, input.runId);
    logs.push(
      `Committed snapshot ${input.runId}: ${ref.rowCount} rows, ${written} of them from this run.`,
    );

    await this.promoteWatermarks(workflow, logs);

    return {
      nodeId: node.id,
      committed: { snapshotId: input.runId, rowCount: ref.rowCount },
      // What this node wrote, not what the snapshot holds. For an incremental
      // load the two differ by everything that did not change, and reporting
      // the dataset's size as the node's output would make a small delta look
      // like a full reload.
      rows: written,
      elapsedMs: Date.now() - startedAt,
      logs: safeLogLines(logs, LOG_LINES_PER_NODE),
    };
  }

  /* --- the pieces those kinds share ------------------------------------ */

  /**
   * Write a node's rows into the stage store, and clear whatever a longer
   * previous attempt left behind.
   *
   * The write itself is idempotent per `(runId, nodeId, batch)`, so a retried
   * node replaces its own batches rather than doubling them. What that does
   * *not* cover is a re-run that is **shorter** than the attempt before it — a
   * source that fetched ten batches and died, then fetched two — which leaves
   * batches three to ten sitting in the stage under this node's name. The
   * downstream node reads `1..batches` from the returned ref and would not see
   * them, so this is not a wrong answer today; it is orphaned data that the
   * next thing to read a stage by iteration would silently include. The
   * warehouse store hit the same shape in `carryForward` and answers it the
   * same way: delete unconditionally before writing, so a second call replaces
   * rather than adds.
   *
   * The tail is emptied rather than deleted because {@link CatalogStageStore}
   * has no per-batch delete — `dropStages` takes a whole run, and calling it
   * here would delete this attempt's own work along with the previous one's.
   * An emptied batch costs one row holding `[]` until the run's stages are
   * dropped, which is the cheapest honest thing available.
   */
  private async stage(
    runId: string,
    nodeId: string,
    rows: Array<Record<string, unknown>>,
    logs: string[],
  ): Promise<WorkflowStageRef> {
    const store = this.requireStore();
    const batches = Math.ceil(rows.length / BATCH_SIZE);
    // Several at once, which nothing downstream can tell: a batch is keyed by
    // its own number, and no ref names any of them until all of them are in.
    await eachInFlight(batches, STAGE_CALLS_IN_FLIGHT, (index) =>
      store.writeStage({
        runId,
        nodeId,
        batch: index + 1,
        rows: rows.slice(index * BATCH_SIZE, (index + 1) * BATCH_SIZE),
      }),
    );

    await this.clearStaleTail(runId, nodeId, batches, logs);

    return { runId, nodeId, batches, rowCount: rows.length };
  }

  /**
   * The same staging, over records that are still arriving.
   *
   * ## Why it is a second method rather than a widening of {@link stage}
   *
   * They differ in the one thing a caller has to decide about: `stage` is handed
   * a finished array and can therefore sweep the tail itself, because it knows
   * its own last batch number the moment it is called. This does not know it
   * until the stream has drained, and its caller has things to say — the record
   * count, the parse notes, whether the read was streamed — that are only
   * knowable at that same moment and belong *above* the sweep's line in the run
   * log. So the sweep is the caller's call here, exactly as it is in
   * {@link runFilter} and {@link streamTransform}, and this returns the counts
   * the caller needs to make it.
   *
   * ## Batch numbering, and a retry
   *
   * A batch is the position of a group of rows in the source's record order, and
   * this produces exactly the numbering `stage` produced over the same read:
   * batch *n* is staged rows `(n-1) * BATCH_SIZE` to `n * BATCH_SIZE`, with no
   * number ever skipped. That is the rule {@link runSink} states — a position and
   * never a running count of the batches that happened to have rows — and it is
   * what makes a retry safe: a second attempt at the same source writes the
   * *same* numbers over the same stage and each one replaces itself, rather than
   * shifting by one and leaving half of the first attempt readable under this
   * node's name.
   *
   * The one thing that changes versus buffering is *when* a batch becomes
   * readable, and it changes nothing about who may read it: a downstream node
   * reads `1..batches` off the ref this node returns, and the ref does not exist
   * until the stream has drained. A failure part way through leaves batches
   * staged that no ref covers — nothing reads them, the next attempt overwrites
   * them, and {@link clearStaleTail} empties whatever a longer earlier attempt
   * left past the end.
   *
   * ## The heap
   *
   * One `carry` of at most `BATCH_SIZE` rows, plus whatever the fetcher holds to
   * produce the next record. Nothing here scales with the size of the load.
   */
  private async stageStream(
    runId: string,
    nodeId: string,
    records: AsyncIterable<unknown>,
  ): Promise<{ ref: WorkflowStageRef; seen: number; dropped: number }> {
    const store = this.requireStore();
    let seen = 0;
    let kept = 0;
    let batches = 0;
    const carry: Array<Record<string, unknown>> = [];
    const flush = async (rows: Array<Record<string, unknown>>): Promise<void> => {
      batches += 1;
      await store.writeStage({ runId, nodeId, batch: batches, rows });
    };

    for await (const record of records) {
      seen += 1;
      // Records that are not objects cannot be staged as rows, and dropping them
      // silently is how a load comes out short with nothing to explain it. The
      // single-transform runner applies the same filter for the same reason —
      // and applying it here rather than after the read is what keeps the batch
      // boundaries identical to the ones the buffered path produced, which
      // filtered before it sliced.
      if (!isRowRecord(record)) continue;
      kept += 1;
      carry.push(record);
      if (carry.length >= BATCH_SIZE) await flush(carry.splice(0, BATCH_SIZE));
    }
    if (carry.length > 0) await flush(carry.splice(0, carry.length));

    return {
      ref: { runId, nodeId, batches, rowCount: kept },
      seen,
      dropped: seen - kept,
    };
  }

  /**
   * Empty whatever a longer previous attempt at this node left past its end.
   *
   * Lifted out of {@link stage} when the filter node turned out to need the
   * identical sweep and could not use `stage` itself — a filter writes its
   * batches as it goes rather than handing over a finished array, which is the
   * whole point of it. Two copies of this loop would be two opinions about
   * `STALE_TAIL_LIMIT` and about whether an emptied batch counts as cleared, and
   * the one that drifted would leave orphaned rows under a node's name.
   *
   * The full argument for why the tail is emptied rather than deleted, and why
   * it is bounded, is on {@link stage}.
   */
  private async clearStaleTail(
    runId: string,
    nodeId: string,
    batches: number,
    logs: string[],
  ): Promise<void> {
    const store = this.requireStore();
    let cleared = 0;
    for (let batch = batches + 1; batch <= batches + STALE_TAIL_LIMIT; batch += 1) {
      const stale = await store.readStage({ runId, nodeId, batch });
      if (stale.length === 0) break;
      await store.writeStage({ runId, nodeId, batch, rows: [] });
      cleared += 1;
    }
    if (cleared > 0) {
      logs.push(
        `Cleared ${cleared} stale staged batches left by an earlier, longer attempt at this node.`,
      );
    }
  }

  /**
   * Read a node's inputs, concatenated **in edge order**.
   *
   * The order comes from `input.inputs`, which the plan built from the graph's
   * edge array, and not from the iteration order of anything keyed by node id.
   * That order is what a merge sees, it is part of the graph fingerprint, and
   * getting it from a `Map` would make what a join produces depend on insertion
   * order rather than on what somebody drew.
   */
  private async readInputs(inputs: WorkflowStageRef[]): Promise<Array<Record<string, unknown>>> {
    const store = this.requireStore();
    const records: Array<Record<string, unknown>> = [];
    // Further ahead than the streaming nodes read, because all of it is about to
    // be in memory anyway: that is what this method is for.
    for await (const rows of stagedBatches(store, inputs, STAGE_CALLS_IN_FLIGHT - 1)) {
      for (const row of rows) records.push(row);
    }
    return records;
  }

  /**
   * What a source node actually reads through.
   *
   * A node may name a connector, in which case the connector is the authority
   * for the address and the credential and is resolved *now* rather than at the
   * time the graph was drawn — the same rule `applyConnection` follows for a
   * named connection, and for the same reason: an edited connector has to take
   * effect on the next run, which is the whole point of naming it once. The
   * node's own config still wins key by key, so a graph can narrow one
   * connector's query without a second connector to manage.
   *
   * A node that names nothing carries its own configuration, and the value
   * built here is a plain description of a source rather than a row that
   * exists: the fetchers take a connector shape, and inventing one is cheaper
   * than a second fetcher interface that means the same thing.
   *
   * **Public, because schema discovery resolves through it too.** That is not
   * convenience — it is the property `schema-discovery.ts` claims in its own
   * docblock and could not previously keep: "the read is the same read a run
   * does, through the same fetcher". A second resolution written for the
   * discovery route would fold a connection in slightly differently the first
   * time either side was edited, and the symptom would be a discovery that
   * described a source the load never touches. One method, both callers.
   */
  async resolveSourceNode(
    node: WorkflowSourceNode,
  ): Promise<{ connector: CatalogConnector; owner?: CatalogConnector }> {
    const store = this.requireStore();
    // Before the connector and the connection are folded in, because the
    // reusable body is what says which connector or connection this node reads
    // through. Resolved now rather than trusted off the node, which is the same
    // rule `applyConnection` follows one line down and for the same reason: an
    // edit to a shared node has to take effect on the next run, and that is the
    // whole point of naming one once.
    // `read` rather than `node` from here down: everything about *what this
    // reads* comes off the resolved node, and only its identity — the id, which
    // is the durable step name, and the name, which is cosmetic and the graph's
    // — comes off the node as drawn.
    const read = await this.applyReuse(node);
    const named = read.config.connectorId;
    const now = new Date().toISOString();

    if (typeof named === 'string' && named.length > 0) {
      const owner = await store.getConnector(named);
      if (!owner) {
        throw new NotFoundException(
          `Source "${node.name}" reads through connector ${named}, which no longer exists. Point it at one that does rather than letting it load from a half-configured source.`,
        );
      }
      const connection = owner.connectionId
        ? await store.getConnection(owner.connectionId)
        : undefined;
      if (owner.connectionId && !connection) {
        throw new NotFoundException(
          `Connector "${owner.name}" reads through a connection that no longer exists (${owner.connectionId}).`,
        );
      }
      const resolved = applyConnection(owner, connection);
      const { connectorId: _ignored, ...overrides } = read.config;
      return {
        connector: {
          ...resolved,
          config: { ...resolved.config, ...overrides },
          secretEnvVar: read.secretEnvVar ?? resolved.secretEnvVar,
        },
        owner,
      };
    }

    const connection = read.connectionId ? await store.getConnection(read.connectionId) : undefined;
    if (read.connectionId && !connection) {
      throw new NotFoundException(
        `Source "${node.name}" reads through a connection that no longer exists (${read.connectionId}).`,
      );
    }
    const inline: CatalogConnector = {
      id: node.id,
      name: node.name,
      kind: read.sourceKind,
      targetType: '',
      config: read.config,
      connectionId: read.connectionId,
      secretEnvVar: read.secretEnvVar,
      mode: read.mode,
      enabled: true,
      createdBy: 'workflow',
      createdAt: now,
      updatedAt: now,
    };
    return { connector: applyConnection(inline, connection) };
  }

  /**
   * The reusable body this node stands for, folded on — or the node unchanged.
   *
   * ## Why this happens at run time and not only at save time
   *
   * `MySqlPipelineStore.saveWorkflow` already folds, so the stored node carries
   * resolved fields and everything that reads them keeps working. Those fields
   * are a **cache**. This is the read of record, and the difference between the
   * two is the whole reason a reusable node is worth having: a graph that
   * follows the latest picks up an edit to "the nightly warehouse pull" on its
   * next run, without four graphs each needing to be opened and re-saved. That
   * is the identical rule `resolveSourceNode` states for a connector one method
   * up — "execution re-reads the connector, so an edited connector takes effect
   * on the next run".
   *
   * A **pinned** reference resolves the version it named, and if that version
   * can no longer be produced the node fails. It does not fall back to the
   * latest. That is the stand `WorkflowRunSteps.checkCall` takes about a call's
   * version, in the same words: a pin nobody could honour is not a pin, and
   * running the newest thing available while the graph says otherwise is exactly
   * the substitution somebody wrote the pin down to prevent.
   *
   * ## And why a missing reusable node is fatal rather than a fall-back
   *
   * The node still carries the cached fields, so "just use those" is available
   * and is wrong. The graph says this node is an instance of something; if that
   * something is gone, what the node would run is a stale copy nobody can see or
   * edit, on a schedule. `deleteReusableNode` refuses while any graph references
   * one, so reaching this is already a repair job — and it should look like one.
   */
  private async applyReuse<T extends WorkflowSourceNode | WorkflowSinkNode>(node: T): Promise<T> {
    if (node.useId === undefined) return node;
    const store = this.requireStore();
    if (!supportsReusableNodes(store)) {
      throw new BadRequestException(
        `Node "${node.name}" (${node.id}) uses reusable node ${node.useId}, and this deployment's catalog store cannot hold reusable nodes — so there is nothing to resolve it against. The fields cached on the node would run, and a node running a stale copy that nobody can see or edit is worse than a load that stops.`,
      );
    }
    const held =
      node.useVersion === undefined
        ? await store.getReusableNode(node.useId)
        : await store.getReusableNodeAt(node.useId, node.useVersion);
    if (!held) {
      throw new NotFoundException(
        node.useVersion === undefined
          ? `Node "${node.name}" (${node.id}) uses reusable node ${node.useId}, which is gone. A node standing for something that no longer exists must fail rather than quietly run the copy cached on it.`
          : `Node "${node.name}" (${node.id}) is pinned to v${node.useVersion} of reusable node ${node.useId}, and that version can no longer be produced — it has been superseded more than ${CATALOG_REVISION_LIMIT} times, or the reusable node is gone. Running the latest instead is the substitution the pin was written down to prevent, so this load stops. Repoint the node, which is an edit to this graph and a new version of it.`,
      );
    }
    const folded = applyReusableNode(node, held.body);
    // Narrowed rather than asserted, even though `applyReusableNode` already
    // refuses a kind mismatch. The fold returns the union, and a `kind` that
    // came back different from the one that went in would mean the fold changed
    // what this node is — which is worth catching here rather than discovering
    // as a source being handed to the sink's code path.
    if (folded.kind !== node.kind) {
      throw new BadRequestException(
        `Resolving reusable node ${node.useId} turned "${node.name}" (${node.id}) from a ${node.kind} into a ${folded.kind}.`,
      );
    }
    return { ...node, ...folded, kind: node.kind };
  }

  /**
   * The code a transform node runs: the version it pinned, or the latest.
   *
   * The unpinned branch is byte-for-byte what this method replaced, and that
   * matters — every transform node in every deployment is unpinned, and a
   * release that changed what they run would be a behaviour change dressed as a
   * feature. What is new is that following the latest is now one of two stated
   * positions rather than the only one, and the other is honoured strictly:
   * `getTransformAt` answers `undefined` for a version it cannot produce, and
   * that becomes a failed node instead of the newest code.
   */
  private async resolveTransform(node: WorkflowTransformNode): Promise<CatalogTransform> {
    const store = this.requireStore();
    if (node.transformVersion === undefined) {
      const latest = await store.getTransform(node.transformId);
      if (!latest) {
        throw new NotFoundException(
          `Node "${node.name}" runs transform ${node.transformId}, which is gone. A node pointing at code that no longer exists must fail rather than pass its input through under a shape nobody chose.`,
        );
      }
      return latest;
    }
    if (!supportsTransformPins(store)) {
      throw new BadRequestException(
        `Node "${node.name}" (${node.id}) is pinned to v${node.transformVersion} of transform ${node.transformId}, and this deployment's catalog store keeps no history to resolve that from. A pin nobody can check is not a pin, so this run stops rather than using whichever version happens to be current.`,
      );
    }
    const pinned = await store.getTransformAt(node.transformId, node.transformVersion);
    if (!pinned) {
      throw new NotFoundException(
        `Node "${node.name}" (${node.id}) is pinned to v${node.transformVersion} of transform ${node.transformId}, and that version's code can no longer be produced — it predates this catalog's revision archive, or it has been superseded more than ${CATALOG_REVISION_LIMIT} times. Running the current version instead is exactly the substitution the pin was written down to prevent, so this load stops.`,
      );
    }
    return pinned;
  }

  /**
   * Turn every source node's pending watermark into its committed one.
   *
   * After the commit and nowhere else. A watermark is a promise never to read
   * those records again, and a promise made by a run that had not yet committed
   * is how the next run starts after data nobody stored.
   */
  private async promoteWatermarks(workflow: CatalogWorkflow, logs: string[]): Promise<void> {
    const store = this.requireStore();
    for (const node of workflow.nodes) {
      if (node.kind !== 'source') continue;
      const named = node.config.connectorId;
      if (typeof named !== 'string' || named.length === 0) continue;
      const owner = await store.getConnector(named);
      if (!owner) continue;
      const state = nodeState(owner, node.id);
      if (!state.pending) continue;
      await store.saveConnectorState(owner.id, {
        ...(owner.state ?? {}),
        [node.id]: { committed: state.pending },
      });
      logs.push(
        `Advanced the watermark for "${node.name}": ${Object.keys(state.pending).join(', ')}.`,
      );
    }
  }
}

/**
 * The graph, flattened into the plan both executors iterate.
 *
 * One derivation, two callers, for the reason the docblock on
 * {@link WorkflowRunnerService} gives about node execution: the durable path
 * checkpoints this and the inline path holds it in memory, and two mappings of a
 * graph into a plan would let the same workflow run in a different order, or
 * skip a different set of nodes, depending on whether a Redis was reachable.
 *
 * `workflowRunOrder` rather than a traversal here: it enforces the same wiring
 * rules `validateWorkflow` does, and two implementations of one rule is how a
 * graph that validated comes out executing differently.
 */
export function workflowPlanEntries(workflow: CatalogWorkflow): WorkflowPlanEntry[] {
  return workflowRunOrder(workflow).map((entry) => ({
    nodeId: entry.node.id,
    name: entry.node.name,
    kind: entry.node.kind,
    inputs: entry.inputs,
    inputBranches: entry.inputBranches,
    commits: entry.node.kind === 'sink' ? entry.node.targetType : undefined,
    call:
      entry.node.kind === 'call'
        ? {
            name: entry.node.callName,
            version: entry.node.callVersion,
            config: entry.node.config,
            mode: workflowCallMode(entry.node),
          }
        : undefined,
  }));
}

/**
 * The refs a node reads, in the order its inbound edges appear.
 *
 * A node whose upstream produced nothing gets an empty ref rather than being
 * left out, so the positions a merge sees stay aligned with the edges that were
 * drawn — dropping it would silently shift every later input by one.
 */
export function stageRefsFor(
  inputs: string[],
  stages: Map<string, WorkflowStageRef>,
  runId: string,
): WorkflowStageRef[] {
  return inputs.map((nodeId) => stages.get(nodeId) ?? { runId, nodeId, batches: 0, rowCount: 0 });
}

/**
 * Answer the gate's question, once.
 *
 * Split per predicate kind and ending in `unreachablePredicateKind`, so a third
 * kind added to the model is a build failure here rather than a gate that runs
 * and picks a branch nobody authored. Returns the answer *and* the sentence the
 * run log will carry, together, because the two are the same decision written
 * twice and a log that disagreed with the branch would be worse than no log.
 */
function evaluatePredicate(
  node: WorkflowIfNode,
  input: WorkflowNodeStepInput,
): { matched: boolean; tested: string } {
  const predicate = node.predicate;
  if (predicate.kind === 'env') return evaluateEnv(node, predicate);
  if (predicate.kind === 'rowCount') return evaluateRowCount(node, predicate, input);
  return unreachablePredicateKind(predicate, 'WorkflowRunnerService.runIf');
}

/** The deployment test. Reads the environment, and reports only "set" or "not set". */
function evaluateEnv(
  node: WorkflowIfNode,
  predicate: WorkflowEnvPredicate,
): { matched: boolean; tested: string } {
  const name = predicate.envVar.trim();
  if (name.length === 0) {
    // A graph that validated cannot reach this, so reaching it means the
    // graph was edited under the run or stored by something that skipped the
    // validator. Guessing a branch would be a decision nobody authored.
    throw new BadRequestException(
      `If node "${node.name}" (${node.id}) names no environment variable, so there is nothing for it to decide on and no honest branch to take.`,
    );
  }

  const value = readPredicateEnv(name);
  const matched =
    predicate.equals === undefined
      ? value !== undefined && value.length > 0
      : value === predicate.equals;

  // Says what was tested and what was found, and never the value itself: a
  // variable holding a ClickHouse URL holds a password, and a run log is read
  // at `catalog:read`. "set" and "not set" is the whole of what decided this.
  const tested =
    predicate.equals === undefined
      ? `checked the deployment: ${name} is ${value !== undefined && value.length > 0 ? 'set' : 'not set'}`
      : `checked the deployment: ${name} ${value === predicate.equals ? 'matches' : 'does not match'} the expected value`;
  return { matched, tested };
}

/**
 * The "was there anything to load" test.
 *
 * ## It reads a checkpoint, not the data
 *
 * The count comes off `input.inputs[0].rowCount` — a {@link WorkflowStageRef}
 * the workflow body assembled from the upstream node's *recorded output* and
 * handed to this step as part of its input. That input is checkpointed, so this
 * function is a pure function of what the run already wrote down: a replay on
 * another pod computes the same answer from the same number, and in practice
 * never even gets here, because the branch itself was checkpointed on the step's
 * output. Counting the staged rows instead — a read against the stage store —
 * would put a live query on the replay path, which is the one thing a predicate
 * must not do.
 *
 * ## One input, so one meaning of "how many"
 *
 * `validateWorkflow` allows a gate exactly one inbound edge, so `inputs` has one
 * entry and it is the same ref the gate hands on. Anything else means the graph
 * was edited under the run or stored past the validator, and it is refused
 * rather than resolved: summing would count rows this node is not passing on,
 * and taking the first would silently test one of two streams. Both are a
 * decision nobody authored, which is the failure this node exists to prevent.
 */
function evaluateRowCount(
  node: WorkflowIfNode,
  predicate: WorkflowRowCountPredicate,
  input: WorkflowNodeStepInput,
): { matched: boolean; tested: string } {
  const only = input.inputs.length === 1 ? input.inputs[0] : undefined;
  if (!only) {
    throw new BadRequestException(
      `If node "${node.name}" (${node.id}) branches on how many rows reach it, and ${input.inputs.length} stages reached it — a gate carries exactly one. There is no honest count to test, so no branch to take.`,
    );
  }
  if (!Number.isInteger(predicate.atLeast) || predicate.atLeast < 1) {
    throw new BadRequestException(
      `If node "${node.name}" (${node.id}) branches on a row count of ${JSON.stringify(predicate.atLeast)}, and a threshold has to be a whole number of at least 1. A gate that can only answer one way is half a graph that never runs.`,
    );
  }

  const carried = only.rowCount;
  return {
    matched: carried >= predicate.atLeast,
    // The count is worth saying out loud even though it is also on the node's
    // outcome: "0 rows reached it" beside "the else branch runs" is the whole
    // explanation of why a type was not refreshed, in one line, where somebody
    // asking that question is already looking.
    tested: `counted what reached it: ${carried} ${carried === 1 ? 'row' : 'rows'}, against a threshold of ${predicate.atLeast}`,
  };
}

/**
 * What an `if` node's predicate reads, and the one impure read in the branch.
 *
 * One function, one line, and a name worth grepping for, because this is the
 * only place in the workflow runner that consults the process environment on
 * behalf of something an author typed.
 *
 * ## Where it is called from, which is the whole safety argument
 *
 * From `runIf`, and `runIf` is only ever reached from `executeNode` — which the
 * durable path calls **inside a step** (`WorkflowRunSteps.runNode`) and the
 * inline path calls in one process with no replay to worry about. A step's
 * output is checkpointed, so the branch this decides is written into the run's
 * history once and handed back verbatim on every later turn. The workflow body
 * never calls this and never evaluates a predicate: it reads
 * `progress.outcomes[...].branch`, which came off that checkpoint. A body that
 * asked the environment itself would be a body whose control flow depends on
 * which pod it woke up on, and the engine would report it as non-determinism
 * two nodes later, naming neither the branch nor the variable.
 *
 * ## Why this does *not* go through the code allow-list
 *
 * `@dudousxd/nestjs-catalog`'s `CatalogCodeContext` bounds what **user code**
 * may see, with an allow-list that admits nothing by default. A predicate is not
 * user code, and routing it through that list would be worse rather than safer:
 * branching on whether a ClickHouse exists means testing the variable that holds
 * its URL, and that URL holds a password — so allow-listing it would put a
 * credential in reach of every transform in the deployment in order to answer a
 * yes/no question that never needed the value at all.
 *
 * What is true instead, and is what makes that defensible: the value never
 * leaves this module. `runIf` reduces it to "set"/"not set" or "matches"/"does
 * not match" and records only that, so nothing derived from a credential reaches
 * a run log, a checkpoint, or the run panel. A predicate has strictly less reach
 * than a transform, and is bounded by construction rather than by a list.
 *
 * When a `code` predicate is eventually wanted — a real one, running user code —
 * it is a second shape on `WorkflowIfNode` and it *does* belong under the
 * allow-list, resolved into a `CatalogCodeContext` inside this same step so the
 * checkpoint carries it. Nothing about how a branch is recorded, propagated or
 * replayed would change, because none of that reads the predicate.
 */
function readPredicateEnv(name: string): string | undefined {
  return process.env[name];
}

/**
 * Why this node is being skipped, in words, for the run's log.
 *
 * Derived from the recorded outcomes rather than from the graph, so it says what
 * actually happened on *this* run — and so it stays available on the durable
 * path, where the body has the plan and the outcomes and no graph at all.
 *
 * It names the gate whose decision cut this node off. With several gates it
 * names the first one found among this node's own feeders, which is the nearest
 * one and therefore the one somebody would look at first; a chain of them still
 * leads there one hop at a time. Falling back to a plain sentence rather than to
 * nothing: a node can also be cut off by a feeder that was itself skipped, and
 * "an earlier branch" is the honest description of that.
 */
function branchSkipReason(
  entry: WorkflowPlanEntry,
  order: readonly WorkflowPlanEntry[],
  outcomes: Readonly<Record<string, WorkflowNodeOutcome>>,
): string {
  for (const from of entry.inputs) {
    const label = entry.inputBranches?.[from];
    const upstream = outcomes[from];
    if (label === undefined || upstream?.status !== 'succeeded') continue;
    if (upstream.branch === label) continue;
    const gate = order.find((candidate) => candidate.nodeId === from);
    return `"${gate?.name ?? from}" took its "${upstream.branch}" branch, and this is on its "${label}" branch`;
  }
  return 'nothing on a branch that ran feeds it';
}

/** A fresh snapshot id for a run nobody supplied one for. */
/**
 * Everything a filter has to say about what it just did.
 *
 * A pure function of the counters, out of the loop that produced them, so the
 * method above is the reading of rows and this is the accounting of them.
 *
 * The order is the order somebody reads them in: what happened, then why fewer
 * rows survived than expected, then what it means for what is published.
 */
/**
 * What a rename did, including what it cost — which is the unusual part.
 *
 * Most nodes report what happened to the rows. This one reports **how** as
 * well, and it has to: the whole argument for the kind is that a pure rename
 * moves no data, and a claim like that is worth nothing if a run cannot say
 * whether it held this time. So the line names the mechanism — shapes rewritten
 * against rows rebuilt — and a reader who sees the second one on a node they
 * thought was a pure rename has the answer in front of them (`unnamed: drop`, or
 * a store that cannot hand over a payload).
 *
 * The unmatched columns are said out loud for the reason `property-names.ts`
 * exists: a source column that was in **no** row is almost always a typo in a
 * header, and its symptom is a target column that is absent everywhere, a sink
 * that writes NULL into every row, and a green run. Not a failure, because a
 * column that is legitimately absent from one drop is a real thing, but never
 * silent.
 */
function renameLogLines(
  node: WorkflowRenameNode,
  outcome: {
    rows: number;
    batches: number;
    shapesRewritten: number;
    metadataOnly: boolean;
    matched: ReadonlySet<string>;
  },
): string[] {
  const named = Object.keys(node.columns);
  const lines = [
    `"${node.name}" renamed ${named.length} column${named.length === 1 ? '' : 's'} across ${outcome.rows} rows in ${outcome.batches} batches.`,
    outcome.metadataOnly
      ? `No values were moved: ${outcome.shapesRewritten} staged column list${outcome.shapesRewritten === 1 ? ' was' : 's were'} rewritten and every row's data was left exactly where it was.`
      : workflowRenameUnnamed(node) === 'drop'
        ? 'Every row was rebuilt, because this node drops the columns it does not name — removing a column removes a position from each row, so the data has to move. Set it to keep unnamed columns if you only meant to rename.'
        : "Every row was rebuilt, because this deployment's stage store cannot hand a batch over without decoding it. The rename is the same; only the cost is.",
  ];

  const unmatched = named.filter((column) => !outcome.matched.has(column));
  if (unmatched.length > 0 && outcome.rows > 0) {
    lines.push(
      `${unmatched.map((column) => JSON.stringify(column)).join(', ')} ${unmatched.length === 1 ? 'was' : 'were'} not found in any row, so ${unmatched.length === 1 ? 'the column it renames to is' : 'the columns they rename to are'} absent from everything this node passed on. Check the spelling against the source's own headers — a sink writing a column that is not in the record commits NULL into every row and reports success.`,
    );
  }

  return lines;
}

/**
 * What an aggregate says about the pass it just made.
 *
 * The first line is the number that decides whether the node was a good idea:
 * rows in, groups out, and the ratio between them. A hash aggregate is cheap
 * exactly to the extent that ratio is large, so it is the first thing on the
 * run and not something to work out from two other numbers.
 *
 * Every line after it is a case where the answer is *plausible and possibly
 * wrong*, which is the only kind of thing worth spending a log line on.
 */
function aggregateLogLines(node: WorkflowAggregateNode, stats: AggregateTableStats): string[] {
  const { rowsIn, groups, unseenColumns, coercedFromString, longestJoin } = stats;
  const ratio = groups > 0 ? (rowsIn / groups).toFixed(1) : '0';
  const lines = [
    `"${node.name}" read ${rowsIn} records and held ${groups} groups (${ratio} records per group), grouping on ${node.groupBy.map((column) => JSON.stringify(column)).join(', ')} and computing ${node.aggregates.length} ${node.aggregates.length === 1 ? 'aggregate' : 'aggregates'}. The memory this node used is the ${groups} groups, not the ${rowsIn} records.`,
  ];

  // Said out loud whenever the grouping is not actually buying anything, and
  // said as a warning rather than a refusal because it is legal and sometimes
  // meant. What it usually is, is the wrong group-by column: a hash aggregate
  // that holds one group per record has silently become the whole-batch
  // behaviour this node replaces.
  if (groups > 0 && rowsIn > 0 && groups > rowsIn * 0.9) {
    lines.push(
      `${groups} groups out of ${rowsIn} records means this grouping is nearly one-to-one, so the node held essentially the whole load in memory rather than a summary of it. That is legal and it is usually the wrong group-by column; the ceiling that would have refused it is ${workflowAggregateMaxGroups(node)}.`,
    );
  }

  if (unseenColumns.length > 0 && rowsIn > 0) {
    lines.push(
      `${unseenColumns.map((column) => JSON.stringify(column)).join(', ')} ${unseenColumns.length === 1 ? 'was' : 'were'} not found in any record, so anything grouped on ${unseenColumns.length === 1 ? 'it' : 'them'} collapsed into one null key and anything aggregating ${unseenColumns.length === 1 ? 'it' : 'them'} answered null for every group. Check the spelling against the source's own headers — a sink writing a column that is not in the record commits NULL into every row and reports success.`,
    );
  }

  if (coercedFromString > 0) {
    lines.push(
      `${coercedFromString} values were read out of text to be summed or averaged. That is normal for a CSV, where every number arrives as text; it is worth a look if this source is a database, because a numeric column arriving as text usually means the column is not the one anybody thinks it is.`,
    );
  }

  if (longestJoin > 0) {
    lines.push(
      `The longest joined value was ${longestJoin} characters. This node refuses at its bound rather than truncating: MySQL's GROUP_CONCAT stops at group_concat_max_len — 1024 by default — and raises a warning most drivers never surface, which is how a committed column ends up quietly missing its tail.`,
    );
  }

  if (rowsIn === 0) {
    lines.push(
      `"${node.name}" was given nothing, so it produced no groups — which is what GROUP BY over an empty table produces, and not one row of nulls. A full sink downstream will refuse to commit an empty snapshot rather than replace what is live.`,
    );
  }

  return lines;
}

/**
 * How many distinct unmatched keys a lookup writes into the run log.
 *
 * Enough to see a pattern, few enough that a run missing forty thousand rows
 * does not write forty thousand keys into a log column. Five is what it takes to
 * tell "the reference is empty" from "the two sides spell the key differently",
 * which is the diagnosis this list exists for.
 */
const LOOKUP_MISSES_LOGGED = 5;

/** What a lookup counts while it works, and what the run log is built from. */
interface LookupTally {
  rowsIn: number;
  matched: number;
  unmatched: number;
  keyless: number;
  /**
   * A few of the keys the reference did not hold, not all of them.
   *
   * The point is to turn "nothing matched" into "nothing matched, and the keys
   * look like this", which is what tells somebody in one glance that the two
   * sides disagree about type or about whitespace. Capped, so a run that misses
   * forty thousand rows does not write forty thousand keys into a log column.
   */
  misses: Set<string>;
}

function lookupTally(): LookupTally {
  return { rowsIn: 0, matched: 0, unmatched: 0, keyless: 0, misses: new Set() };
}

/**
 * A lookup's two sides, told apart, and the three refusals that come before any
 * of them is read.
 *
 * Here rather than inline in {@link WorkflowRunnerService.runLookup} because it
 * is the part with no loop in it: three conditions, each of which ends the node,
 * and none of which is allowed to hold a row first.
 *
 * The first two mean the graph moved under a run in flight — `validateWorkflow`
 * refuses both at save time — and carrying on would produce the exact defect
 * this node exists to end: no reference to match against, every row enriched
 * with nulls, and a green run.
 *
 * The third is the memory bound, and it is answered from the announced
 * `rowCount` rather than by reading. See
 * {@link WORKFLOW_LOOKUP_MAX_REFERENCE_ROWS}.
 */
function lookupInputs(
  node: WorkflowLookupNode,
  input: WorkflowNodeStepInput,
): {
  referenceRefs: WorkflowStageRef[];
  drivingRefs: WorkflowStageRef[];
  referenceRows: number;
} {
  const referenceRefs = input.inputs.filter((ref) => ref.nodeId === node.reference);
  const drivingRefs = input.inputs.filter((ref) => ref.nodeId !== node.reference);
  if (referenceRefs.length === 0) {
    throw new BadRequestException(
      `Lookup "${node.name}" (${node.id}) takes its reference rows from ${node.reference}, and no stage by that name reached it. The graph was edited while this run was in flight; finishing it would enrich every row with nulls and commit the result.`,
    );
  }
  if (drivingRefs.length === 0) {
    throw new BadRequestException(
      `Lookup "${node.name}" (${node.id}) was given nothing but its reference, so there are no rows for it to enrich. The graph was edited while this run was in flight; finishing it would commit an empty snapshot.`,
    );
  }
  const referenceRows = referenceRefs.reduce((total, ref) => total + ref.rowCount, 0);
  if (referenceRows > WORKFLOW_LOOKUP_MAX_REFERENCE_ROWS) {
    throw new BadRequestException(
      `Lookup "${node.name}" (${node.id}) would hold ${referenceRows} reference rows in memory, and at most ${WORKFLOW_LOOKUP_MAX_REFERENCE_ROWS} may be held. Exactly one side of a join can stream and this node streams the other one, so the reference is the side that has to fit. Filter it down before it reaches this node — or, if the reference is the larger dataset by accident, point this node's reference at the other input instead.`,
    );
  }
  return { referenceRefs, drivingRefs, referenceRows };
}

/**
 * One batch of driving rows, joined against the map.
 *
 * The only synchronous part of the node, and it is deliberately the only part:
 * everything above it is a read, a write or a decision, and everything about
 * *this* is per record. Nothing here holds a batch beyond the one it was given —
 * `carry` is the caller's coalescing buffer and is capped at `BATCH_SIZE` by the
 * caller, so the heap holds the map plus two batches whatever the driving side
 * weighs.
 */
function joinBatch(work: {
  node: WorkflowLookupNode;
  rows: ReadonlyArray<Record<string, unknown>>;
  reference: ReadonlyMap<string, unknown[]>;
  fields: ReadonlyArray<[string, string]>;
  tally: LookupTally;
  carry: Array<Record<string, unknown>>;
}): void {
  const { node, rows, reference, fields, tally, carry } = work;
  for (const row of rows) {
    const key = workflowLookupKey(row[node.key]);
    const found = key === undefined ? undefined : reference.get(key);
    if (found === undefined && lookupMiss(node, key, tally) === 'drop') continue;
    if (found !== undefined) tally.matched += 1;
    carry.push(withLookupFields(node, row, fields, found));
  }
}

/**
 * Two reference rows for one key: collapsed when they agree, refused when they do
 * not.
 *
 * The rule {@link WorkflowLookupNode.fields} argues for, and it is decided over
 * the **named fields only** — two reference rows that differ in a column this
 * node does not bring across are not a conflict, because nothing about them
 * reaches the output, so there is no winner to pick.
 *
 * `Object.is` rather than `===`, so two rows holding `NaN` in the same field
 * agree — which they plainly do — and `0` and `-0` do not silently fold together.
 */
function refuseDisagreeingReference(
  node: WorkflowLookupNode,
  key: string,
  fields: ReadonlyArray<[string, string]>,
  already: readonly unknown[],
  values: readonly unknown[],
): void {
  const at = fields.findIndex((_field, index) => !Object.is(already[index], values[index]));
  if (at < 0) return;
  throw new BadRequestException(
    `Lookup "${node.name}" (${node.id}) found two reference rows keyed ${JSON.stringify(key)} that disagree about ${JSON.stringify(fields[at]?.[0] ?? '')}: ${JSON.stringify(already[at])} and ${JSON.stringify(values[at])}. One of them would have to win on every row that matched this key, and every rule for picking which is a rule about whose data survives. Make the reference one row per key — a filter or a transform on the reference side is where that decision belongs, because it is a decision somebody has to make rather than one this node can make for them.`,
  );
}

/**
 * What the reference side says about itself, before a driving row is read.
 *
 * The distinct-key count is the load-bearing line: it is how "the reference read
 * fine and indexed nothing" — a wrong key column — is told apart from "the
 * reference was empty", which is a different fix in a different place.
 */
function lookupReferenceLogLines(
  node: WorkflowLookupNode,
  counts: { rowsRead: number; keyless: number; repeated: number; keys: number },
): string[] {
  const { rowsRead, keyless, repeated, keys } = counts;
  const lines = [
    `"${node.name}" read ${rowsRead} reference rows from "${node.reference}" and indexed ${keys} distinct keys off "${node.referenceKey}".`,
  ];
  if (repeated > 0) {
    lines.push(
      `${repeated} reference rows repeated a key that was already indexed and agreed with it about every field this node brings across, so they were collapsed. Nothing was chosen over anything.`,
    );
  }
  if (keyless > 0) {
    lines.push(
      `${keyless} reference rows had no value in "${node.referenceKey}" and were not indexed. A row with no key cannot be matched by anything; nothing can reach it.`,
    );
  }
  if (rowsRead > 0 && keys === 0) {
    lines.push(
      `Not one reference row had a key, so this lookup will match nothing at all. Check that "${node.referenceKey}" is the column the reference rows actually carry.`,
    );
  }
  return lines;
}

/**
 * One row that matched nothing: counted, and then disposed of as the node says.
 *
 * The counting happens whichever disposition is chosen, and that is the point —
 * `fail` and `drop` and `null` are three answers to what the row should *become*,
 * and none of them is an answer to whether anybody is told. A missing key and a
 * key the reference does not hold are counted apart because they have different
 * causes and different fixes; flip's reader folds both into the same NULL.
 */
function lookupMiss(
  node: WorkflowLookupNode,
  key: string | undefined,
  tally: LookupTally,
): 'pass' | 'drop' {
  if (key === undefined) tally.keyless += 1;
  else {
    tally.unmatched += 1;
    if (tally.misses.size < LOOKUP_MISSES_LOGGED) tally.misses.add(key);
  }
  const disposition = workflowLookupUnmatched(node);
  if (disposition === 'drop') return 'drop';
  if (disposition === 'null') return 'pass';
  if (disposition === 'fail') {
    throw new BadRequestException(
      `Lookup "${node.name}" (${node.id}) found no reference row for ${
        key === undefined
          ? `a row with no value in "${node.key}"`
          : `${JSON.stringify(key)} in "${node.key}"`
      }, and this node is set to fail rather than enrich that row with nulls. ${tally.matched} rows had matched before it. Either the reference is missing rows it is meant to hold, or the two sides do not spell their keys the same way.`,
    );
  }
  return unreachableLookupUnmatched(disposition, 'WorkflowRunnerService.runLookup');
}

/**
 * One driving row, with the reference's fields on it.
 *
 * A new object rather than a mutation of the row, because the row came out of
 * `readStage` and the batch it belongs to is still being iterated — writing into
 * it would be fine today and would be the kind of thing that stops being fine the
 * moment a store hands back a cached decode.
 *
 * ## A name the row already carries: empty is filled, occupied is refused
 *
 * The rule is about **destroying a value**, not about a name being taken, and the
 * difference is the whole usefulness of the node. It was got wrong first and the
 * real data said so: `SubwoReplica` *declares* `planName`, `planDescription` and
 * `unitMel` as properties, so every one of its 44,720 rows arrives carrying those
 * keys with `null` in them — and a rule that refused a taken name refused this
 * node's own motivating case, with no way to express the graph at all. There is
 * no node that drops one column; a rename that dropped what it did not name would
 * have to list all 76.
 *
 * So a target holding `null` or `undefined`, or absent from the row, is filled.
 * A target holding an actual value fails the node, naming the column, the row's
 * key and the value that would have been lost, because *that* is two columns and
 * one name and every rule for picking a winner is a rule about whose data
 * survives.
 *
 * Per row rather than per batch, because a batch legitimately holds rows with
 * different key-sets — the same reason the stage encoding is a shape
 * *dictionary*. It is also genuinely a per-row fact here: the column can hold a
 * value on one row and nothing on the next.
 *
 * `undefined` is written as `null` rather than left off. A reference row that
 * simply has nothing in a field and a row that was never matched at all are both
 * "no value here", and a column that is *absent* from some rows and present in
 * others makes the staged batch grow a second shape for no reason.
 */
function withLookupFields(
  node: WorkflowLookupNode,
  row: Record<string, unknown>,
  fields: ReadonlyArray<[string, string]>,
  found: readonly unknown[] | undefined,
): Record<string, unknown> {
  const enriched: Record<string, unknown> = { ...row };
  for (const [at, entry] of fields.entries()) {
    const to = entry[1];
    const standing = row[to];
    if (standing !== undefined && standing !== null) {
      throw new BadRequestException(
        `Lookup "${node.name}" (${node.id}) brings ${JSON.stringify(entry[0])} across as ${JSON.stringify(to)}, and a row it is enriching already holds ${JSON.stringify(standing)} there — the row keyed ${JSON.stringify(row[node.key])} in ${JSON.stringify(node.key)}. A column that is present and empty is what this node is for and is filled; one that holds a value is two columns and one name, and every rule for picking a winner is a rule about which of somebody's data survives. Rename one of them before this node, or filter out the rows that are already populated.`,
      );
    }
    const value = found === undefined ? null : found[at];
    enriched[to] = value === undefined ? null : value;
  }
  return enriched;
}

/**
 * What a lookup says about a run, and the three numbers are the point.
 *
 * `matched`, `unmatched` and `keyless`, always, whatever the disposition — because
 * the failure this node was built against is not a crash. flip's SUBWO reader
 * builds the same two maps and reads them per row, and against an unseeded
 * reference it produces 44,720 rows with three columns hard null, no error and no
 * warning. A zero-match join and a working one are indistinguishable from the
 * outside unless somebody counts.
 *
 * `keyless` is reported separately from `unmatched` on purpose. They have
 * different causes — a driving row with nothing in the key column, versus a key
 * that the reference does not hold — and different fixes, and flip's reader folds
 * both into the same NULL.
 */
function lookupLogLines(
  node: WorkflowLookupNode,
  counts: {
    rowsIn: number;
    rows: number;
    matched: number;
    unmatched: number;
    keyless: number;
    misses: ReadonlySet<string>;
    referenceRows: number;
  },
): string[] {
  const { rowsIn, rows, matched, unmatched, keyless, misses, referenceRows } = counts;
  const disposition = workflowLookupUnmatched(node);
  const lines = [
    `"${node.name}" was given ${rowsIn} rows and matched ${matched} of them against "${node.reference}" on "${node.key}" = "${node.referenceKey}"; ${unmatched} had a key that matched nothing and ${keyless} had no key at all.`,
  ];

  if (unmatched > 0 || keyless > 0) {
    if (disposition === 'drop') {
      lines.push(
        `Those ${unmatched + keyless} rows were dropped rather than passed on, so this node passed ${rows} of the ${rowsIn} it was given. A full sink downstream will publish only these.`,
      );
    } else {
      lines.push(
        `Those ${unmatched + keyless} rows were passed on with ${Object.values(node.fields)
          .map((to) => JSON.stringify(to))
          .join(', ')} set to null.`,
      );
    }
  }

  if (misses.size > 0) {
    lines.push(
      `Keys the reference did not hold, up to ${LOOKUP_MISSES_LOGGED} of them: ${[...misses].map((key) => JSON.stringify(key)).join(', ')}. Keys are compared as text, exactly as written — if these look like they ought to have matched, the two sides differ in spacing, case or type rather than in content.`,
    );
  }

  if (rowsIn > 0 && matched === 0) {
    // The loudest thing this node can do short of failing, and it deliberately
    // does not fail: `unmatched: 'fail'` is how somebody asks for that, and a
    // reference that legitimately covers none of today's rows is a real outcome.
    // What it must never be is quiet, because "the reference was never seeded"
    // and "the load worked" produce the same green run otherwise.
    lines.push(
      referenceRows === 0
        ? `"${node.name}" matched nothing at all, because the reference side produced no rows. Check that "${node.reference}" ran and that it reads what you think it does — an unseeded reference table is the single most common cause, and it is the failure this node reports rather than commits.`
        : `"${node.name}" matched nothing at all, and the reference was not empty: ${referenceRows} rows were read from it. The two sides simply share no key, so check that "${node.key}" and "${node.referenceKey}" are the columns you meant.`,
    );
  }
  return lines;
}

function filterLogLines(
  node: WorkflowFilterNode,
  counts: { rowsIn: number; kept: number; incomparable: ReadonlyMap<string, number> },
): string[] {
  const { rowsIn, kept, incomparable } = counts;
  const lines = [
    `"${node.name}" was given ${rowsIn} rows and passed ${kept}; ${rowsIn - kept} did not match and were dropped.`,
  ];

  for (const [column, count] of incomparable) {
    // Said out loud, per column, because it is the one way a filter is wrong
    // without being broken: the predicate is fine, the data is a different type
    // from what it compares against, and every one of those rows silently failed
    // the test. A number here turns "the load came out short" into "the load
    // came out short because `qty` is text".
    lines.push(
      `${count} rows held a value in "${column}" that the test could not compare against — a different type from the value in the predicate — so they did not pass. Convert the column in a transform before filtering on it.`,
    );
  }

  if (rowsIn > 0 && kept === 0) {
    // The loudest thing this node can do short of failing, and it deliberately
    // does not fail: a filter that matched nothing is a legitimate outcome for
    // an incremental load with nothing new. What it must not be is *quiet* — a
    // full sink downstream refuses to commit an empty snapshot, and that refusal
    // names the sink rather than the filter that emptied it.
    lines.push(
      `"${node.name}" passed nothing at all. A full sink downstream will refuse to commit an empty snapshot rather than replace what is live; an incremental one will carry the previous rows forward unchanged.`,
    );
  }

  for (const type of node.narrows ?? []) {
    lines.push(
      `This filter is acknowledged to narrow ${type}: the snapshot this run publishes for ${type} holds only the ${kept} rows that passed. The type's row-count bound still applies and can still refuse the commit.`,
    );
  }
  return lines;
}

export function newSnapshotId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

/**
 * Whether a fetched record can be stored as a row.
 *
 * A predicate rather than a cast: these values came out of a source or out of
 * user code and can be anything at all, and an array stored as a row produces
 * columns named after its indices.
 */
function isRowRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One node's slice of a connector's state, narrowed rather than trusted. */
function nodeState(
  connector: CatalogConnector | undefined,
  nodeId: string,
): {
  raw: Record<string, unknown>;
  committed: Record<string, unknown>;
  pending?: Record<string, unknown>;
} {
  const slice = connector?.state?.[nodeId];
  if (typeof slice !== 'object' || slice === null || Array.isArray(slice)) {
    return { raw: {}, committed: {} };
  }
  const raw: Record<string, unknown> = { ...slice };
  const committed = raw.committed;
  const pending = raw.pending;
  return {
    raw,
    committed: isRowRecord(committed) ? committed : {},
    pending: isRowRecord(pending) ? pending : undefined,
  };
}

/**
 * Every node outcome with its `error` redacted, and every other field untouched.
 *
 * Rebuilt rather than mutated, because `input.nodeOutcomes` on the durable path
 * is the object the finish step was handed as its checkpointed input — editing
 * it in place would edit what a replay reads back, so a second attempt would
 * redact an already-redacted string and, more to the point, the step's recorded
 * input would stop matching what the engine actually delivered.
 *
 * The counters and the status are left alone deliberately: they are the part of
 * a failed node an operator reads first, and there is no credential in a row
 * count.
 */
function redactOutcomes(
  outcomes: Record<string, WorkflowNodeOutcome>,
): Record<string, WorkflowNodeOutcome> {
  const redacted: Record<string, WorkflowNodeOutcome> = {};
  for (const [nodeId, outcome] of Object.entries(outcomes)) {
    redacted[nodeId] =
      outcome.error === undefined ? outcome : { ...outcome, error: redactSecrets(outcome.error) };
  }
  return redacted;
}

/**
 * What every write of one sink is labelled with.
 *
 * The sibling of `labelsFor` in `connector-runner.service.ts`, and it refuses a
 * blank reason for exactly the same reason that one does: the reason is the
 * whole value of the acknowledgement — it is stored in the snapshot's labels and
 * is the only answer anybody has in six months to "why was this load allowed to
 * lose most of the data?".
 *
 * Built once per sink and used by both writes in it — the batches and the
 * incremental carry-forward — because the store creates the snapshot row from
 * whichever reaches it first. An acknowledgement attached to only one of them
 * would land or not depending on whether this run happened to stage any rows,
 * which is precisely the intermittent failure the connector runner's version
 * documents.
 *
 * `BadRequestException` rather than a refusal further out, and here rather than
 * only at the route, because this method is reached from the durable step as
 * well as from the controller: a rule that lived in one of them would be a rule
 * the other does not have.
 */
function sinkLabels(workflowName: string, expectShrink?: string): Record<string, string> {
  const labels: Record<string, string> = { source: 'workflow', workflow: workflowName };
  if (expectShrink === undefined) return labels;

  const because = expectShrink.trim();
  if (because.length === 0) {
    throw new BadRequestException(
      `This run of "${workflowName}" was told to expect a shrink and given no reason for it. The reason is what makes the acknowledgement worth anything: it is stored in the snapshot's labels and is the only answer anybody will have in six months to "why was this load allowed to lose most of the data?". Say what happened at the source — a truncation, a migration, a base being cut — or drop the acknowledgement and let the bound decide.`,
    );
  }
  labels[EXPECT_SHRINK_LABEL] = because;
  return labels;
}

/**
 * When a run recorded its outcome, as something two rows can be compared on.
 *
 * A run with no `finishedAt` has not recorded one, and falling back to
 * `startedAt` would let an attempt that is merely *older* outrank the one that
 * actually finished last. `-Infinity` says "this never finished" and loses to
 * anything that did, which is what {@link WorkflowRunnerService.findRun} is
 * asking. An unparseable timestamp goes the same way rather than becoming
 * `NaN`, which loses every comparison it appears in and would make the answer
 * depend on the order the rows arrived.
 */
function finishedOrder(run: ConnectorRun): number {
  if (run.finishedAt === undefined) return Number.NEGATIVE_INFINITY;
  const at = Date.parse(run.finishedAt);
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function say(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The line a node writes when its version pin was never actually checked, or
 * `undefined` when it was.
 *
 * Written here rather than in the step that discovered it because the step's
 * warning lands on the durable step log and this lands on the node's outcome,
 * and those are two screens: a reader looking at a load's nodes would otherwise
 * see `Called processing@1` — a sentence naming a version — with nothing saying
 * that the version in it was assumed. The whole of the change this belongs to is
 * that a pin must never report a guarantee it did not obtain, and a log line is
 * where a run reports.
 *
 * Only `false` produces it. `undefined` means nothing asked, which is what a
 * step checkpoint written before the field existed replays as, and inventing a
 * caveat for those would be the same offence in the other direction.
 *
 * Written to fit inside `LOG_LINE_CHARS` with a real child run id in it. A line
 * this one truncates loses its last sentence, and the last sentence is the
 * remedy — measured at 422 characters against a 400-character cap on a live
 * run, which is exactly the part a reader came for.
 */
function unverifiedPinLine(
  input: { versionDeclared?: boolean; childRunId: string },
  called: string,
): string | undefined {
  if (input.versionDeclared !== false) return undefined;
  return `Nothing verified the pin on ${called}: no live worker announces a version for it, so child run ${input.childRunId} carries the routing default and the tag version:undeclared. It ran rather than being refused — refusing would make every worker on an older SDK uncallable — but the pin met a placeholder. Deploy the callee on a worker that publishes a version.`;
}

/**
 * Every staged batch the refs cover, in edge order and then batch order.
 *
 * One batch is read ahead of the one being worked on, so a node that writes what
 * it reads waits for the next read and its own write together instead of in
 * turn. The bound on memory stays a constant: one more batch of input.
 */
function stagedBatches(
  store: Pick<CatalogStageStore, 'readStage'>,
  refs: readonly WorkflowStageRef[],
  ahead = 1,
): AsyncGenerator<Array<Record<string, unknown>>> {
  const count = refs.reduce((total, ref) => total + ref.batches, 0);
  // Walked as the batches are asked for, which `readAhead` does in order, so a
  // load of any length costs a cursor and not a descriptor per batch.
  let at = 0;
  let batch = 0;
  return readAhead(count, ahead, () => {
    batch += 1;
    while (batch > refs[at].batches) {
      at += 1;
      batch = 1;
    }
    const { runId, nodeId } = refs[at];
    return store.readStage({ runId, nodeId, batch });
  });
}
