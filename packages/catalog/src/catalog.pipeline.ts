/**
 * Getting data in: where it comes from, and what turns it into rows.
 *
 * The shape NiFi and Airflow both settle on — a source, a transform, a sink —
 * with the sink fixed, because the sink is the whole point of a catalog. What
 * is deliberately *not* here is a scheduler: the durable engine already
 * schedules, retries and checkpoints, and writing a second one would mean two
 * systems each believing they decide when a load runs.
 */

// The revision shape is declared beside the audit trail rather than here,
// because it is one shape over two subjects — a transform's code and a saved
// query's SQL — and neither of them owns it. This is a type-only import, and the
// edge only ever points this way: `catalog.workspace.ts` knows nothing about
// pipelines.
import { CATALOG_REVISION_LIMIT, type CatalogRevision } from './catalog.workspace';
// The one rule that tells a module-shaped transform from a bare body, used here
// to refuse a per-record transform written as a body. The edge only points this
// way: `transform-shape.ts` imports nothing at all, so it can be read on its own
// and cannot be dragged into a cycle.
import { transformShape } from './transform-shape';

/**
 * Where a connector pulls from.
 *
 * Deliberately a short list. Every kind here is one this service can actually
 * execute — a kind that exists in the type and throws at run time is worse than
 * one that is absent, because the first looks supported in a dropdown.
 */
export const CONNECTOR_KINDS = [
  /** A JSON endpoint. */
  'http',
  /** A SQL database, by connection URL. Read-only by construction. */
  'sql',
  /** A file: local path, or anything `fetch` can GET — CSV, NDJSON, JSON. */
  'file',
  /** An object store bucket and prefix — S3, MinIO, anything S3-compatible. */
  's3',
  /** Records pasted into the config. For trying a transform against real shapes. */
  'inline',
  /**
   * The catalog's own data: the **current snapshot** of one object type.
   *
   * ## Why this is a kind and not a `sql` connector with a clever query
   *
   * Because that is what it was, and it was silently wrong. A workflow that
   * needed rows the catalog already holds had exactly one way to get them — a
   * `sql` connector naming the physical table, `SELECT … FROM obj_subworeplica`
   * — and the store **retains every committed snapshot in that table**. So the
   * read is not the dataset, it is every load that has ever run, stacked.
   *
   * Measured, with two snapshots present: the source read 89,440 rows against a
   * type holding 44,720; the run finished `succeeded`; the rows *written* were
   * unchanged at 16,119 because the downstream `GROUP BY` collapsed the
   * duplicates; and every `SUM` doubled — `actualLaborCost` from 212,192,113 to
   * 424,384,226. The row count, which is the one number anybody checks, did not
   * move. The graph had been correct once, by the accident of exactly one
   * snapshot existing at the time it was first run.
   *
   * Three things follow, and each of them is why this is a kind of its own
   * rather than a documented convention about which table to name:
   *
   * - **The author names a type, not a table.** `obj_<type>` and `_snapshot_id`
   *   are internal schema. A graph that spells them is coupled to a storage
   *   layout it does not own and — as measured — quietly wrong about it.
   * - **There is no URL and no credential.** Every other kind that reaches a
   *   database needs an address and a secret, and pointing the catalog at its
   *   own database meant an operator putting a connection URL on the pod and on
   *   the secret allowlist: a credential that did not need to exist. This kind
   *   reads through the store the process already holds.
   * - **"Current" is resolved when the run starts**, by asking the store which
   *   snapshot it serves, and a type with nothing committed is refused rather
   *   than read as zero rows. See `fetchCatalog` in the pipeline package.
   *
   * A node may instead name **one snapshot by id** — see
   * {@link CATALOG_SOURCE_SNAPSHOT_KEY}, which is how a graph diffs two versions
   * of a type or reprocesses an old one without leaving the model. It is an id
   * and only an id: nothing relative, and nothing that could mean "all of them",
   * which is the reading that produced the measurement above.
   *
   * Not connectable — see `CONNECTION_KINDS` in the react package. A connection
   * is an address and a credential shared by several loads, and this kind has
   * neither.
   */
  'catalog',
] as const;

export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

/**
 * The type is derived from the list, not written beside it.
 *
 * A second hand-maintained copy of these names is the bug this shape exists to
 * prevent: a store that narrows a database string against its own stale array
 * and falls back to a default turns "the kind you chose" into "the kind that
 * happened to be first", and the resulting failure names the wrong source
 * entirely. Anything narrowing a stored value narrows against *this*.
 */
export function isConnectorKind(value: unknown): value is ConnectorKind {
  return CONNECTOR_KINDS.some((kind) => kind === value);
}

/**
 * The connector kind that never compiles quietly.
 *
 * The {@link unreachableNodeKind} of source kinds, and it arrived with
 * `'catalog'` for the reason that kind arrived: two of the places that decide
 * something *per source kind* — the fetcher map and the column question below —
 * were keyed by `string` or answered for `source` as a whole, so a sixth kind
 * could be added and be picked up by neither. A palette that offers a kind
 * nothing can read is the failure {@link CONNECTOR_KINDS} opens by describing,
 * one level down.
 *
 * It throws as well as failing to compile, for the reason its sibling does: a
 * connector's `kind` is a string in a database row, so one written by a newer
 * deployment and read by an older one is possible, and returning a default for
 * it would read the wrong system entirely.
 */
export function unreachableConnectorKind(kind: never, where: string): never {
  throw new Error(
    `${where} does not handle a source of kind ${JSON.stringify(kind)}. The kind list and every decision made per kind are meant to move together.`,
  );
}

/**
 * The config key a `catalog` source names its object type in.
 *
 * A constant rather than a literal in four files, because it is the one field
 * that kind has and it is written by a form, read by a fetcher, checked by a
 * validator and hashed into the graph's fingerprint.
 */
export const CATALOG_SOURCE_TYPE_KEY = 'objectType';

/**
 * Which object type a source reads, when it is a `catalog` source that names one.
 *
 * `undefined` covers both "not that kind" and "that kind, unconfigured", and the
 * two callers want the same thing from both: a source that does not name a type
 * is not one whose columns are known, and it is one the validator refuses. The
 * string is trimmed, because a name that differs from a published type only by
 * surrounding whitespace is a load that resolves nothing at run time and a
 * refusal nobody can see the cause of.
 */
export function workflowSourceObjectType(
  node: WorkflowNode | Record<string, unknown>,
): string | undefined {
  // Both fields read reflectively rather than promised by the signature, for two
  // reasons that point the same way: the parameter has to accept any node of the
  // union — a sink carries neither field — and a node arrives out of a JSON
  // column, where a `config` can be anything at all.
  if (Reflect.get(node, 'sourceKind') !== 'catalog') return undefined;
  const config = Reflect.get(node, 'config');
  if (typeof config !== 'object' || config === null) return undefined;
  const named = Reflect.get(config, CATALOG_SOURCE_TYPE_KEY);
  if (typeof named !== 'string') return undefined;
  const trimmed = named.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/**
 * The config key a `catalog` source names **one snapshot** in.
 *
 * ## Why the key is not called `snapshotId`
 *
 * Because `snapshotId` is already taken, by something that is not this, in a
 * place a person reads on the same afternoon. A run body carries a `snapshotId`
 * and it is the **durable run id** — reusing one that already succeeded replays
 * that run and returns its old counts as a fresh success. The two are especially
 * confusable because they are frequently the *same string*: a snapshot's id is
 * caller-supplied and a durable pipeline passes its run id (see
 * {@link SnapshotRef.id}), so `snapshotId` in one field means "run this again"
 * and in the other means "read that load", and nothing about the spelling says
 * which. `objectSnapshot` pairs with {@link CATALOG_SOURCE_TYPE_KEY} instead —
 * the two fields of this kind read as one sentence, *this object type, this
 * snapshot of it* — and cannot be pasted into each other's place by accident.
 *
 * Absent is the ordinary case and means the snapshot the type is **currently
 * serving**, resolved when the node runs. That default is not spelled: there is
 * no `objectSnapshot: "current"`, because a second spelling of the default is a
 * second thing to keep in step, and because the words it would be spelled with
 * are exactly the ones {@link catalogSnapshotRefusal} refuses.
 */
export const CATALOG_SOURCE_SNAPSHOT_KEY = 'objectSnapshot';

/**
 * The words a snapshot may not be named by, whatever a store's ids look like.
 *
 * Two different mistakes, refused together because they are refused for one
 * reason — that a name here has to mean the same load on every run:
 *
 * - **Relative references.** `previous`, `last`, `newest`. The thing somebody
 *   actually wants when diffing, and the property a graph must not have: it
 *   resolves against whatever has been committed by the time the node runs, so
 *   the same stored graph reads different data on Tuesday than it did on Monday
 *   while its {@link workflowGraphHash} says nothing changed. And it is not
 *   merely unstable, it is unstable *per node*: a diff graph with one source on
 *   `current` and one on `previous` resolves them at two different instants, so
 *   a commit landing between the two probes leaves both pointing at the same
 *   load — an empty diff, reported as success, which is the exact green-and-
 *   silent failure this kind was built to end. The friction they would have
 *   saved is answered by the picker instead: the inspector lists the snapshots,
 *   so an id is chosen from a list rather than looked up.
 * - **Anything that could mean "all of them".** `all`, `*`, `%`. The measurement
 *   in {@link CONNECTOR_KINDS} is what a read of every retained snapshot at once
 *   looks like — 89,440 rows where 44,720 were current, `succeeded`, every `SUM`
 *   doubled — and the whole reason this kind names a type rather than a table is
 *   that a type cannot be named that way. A snapshot must not reintroduce it.
 *
 * Folded to lower case before comparison, so `Latest` is refused too. An id that
 * genuinely *is* one of these words cannot be named here, and that is the trade:
 * a handful of unusable ids against a name whose meaning a reader cannot get
 * wrong.
 */
export const CATALOG_SNAPSHOT_RESERVED_NAMES = [
  'current',
  'latest',
  'newest',
  'head',
  'previous',
  'prior',
  'last',
  'oldest',
  'first',
  'all',
  'any',
  'none',
] as const;

/**
 * Why a snapshot name cannot be used, or `undefined` when it can.
 *
 * A sentence rather than a boolean because three callers say it — the canvas,
 * `validateWorkflow`, and `fetchCatalog` at the moment of the read — and three
 * hand-written phrasings of one rule is how a refusal on the canvas stops
 * matching the refusal on the run.
 *
 * A blank name is not a refusal: absent means the current snapshot, which is the
 * default and the overwhelmingly common case.
 */
export function catalogSnapshotRefusal(named: string): string | undefined {
  const trimmed = named.trim();
  if (trimmed.length === 0) return undefined;
  const folded = trimmed.toLowerCase();

  if (CATALOG_SNAPSHOT_RESERVED_NAMES.some((reserved) => reserved === folded)) {
    return `"${trimmed}" is not a snapshot id, it is a way of describing one. A source reads the snapshot with the id it names, and nothing else: a relative reference would resolve against whatever had been committed by the time the node ran, so the same graph would read different data on different days with no version change to show for it — and two nodes resolving "current" and "previous" a second apart can end up on the same load and report an empty diff as success. Leave this blank for the snapshot the type is currently serving, or name one id from the list. The reserved words are ${CATALOG_SNAPSHOT_RESERVED_NAMES.join(', ')}.`;
  }

  // A wildcard is the "all of them" reading wearing punctuation, and a leading
  // `-`, `~` or `^` is how every version-control system in the world spells "one
  // before". Both are refused by shape rather than by membership, because there
  // is no end to the list of ways to write them.
  if (/[*%?]/.test(trimmed) || /^[-~^+]/.test(trimmed)) {
    return `"${trimmed}" cannot name a snapshot. A wildcard or an offset would either match several loads at once — which is the read this source kind exists to make impossible, because the physical table holds every load ever committed — or resolve to a different one on every run. Name one snapshot id, or leave this blank for the one the type is currently serving.`;
  }

  return undefined;
}

/**
 * Which snapshot a `catalog` source reads, when it names one rather than taking
 * the current one.
 *
 * `undefined` covers "not that kind", "no snapshot named", and "named as blank
 * space", and every caller wants the same thing from all three: read whatever
 * the type is serving. Trimmed for the reason {@link workflowSourceObjectType}
 * trims — an id differing from a real one by a trailing space resolves nothing,
 * and the refusal it earns names a string that looks correct.
 *
 * Deliberately **not** validating: a name this returns may still be one
 * {@link catalogSnapshotRefusal} refuses. Splitting the two is what lets the
 * canvas show the field's contents while telling somebody why it will not run.
 */
export function workflowSourceSnapshot(
  node: WorkflowNode | Record<string, unknown>,
): string | undefined {
  if (Reflect.get(node, 'sourceKind') !== 'catalog') return undefined;
  const config = Reflect.get(node, 'config');
  if (typeof config !== 'object' || config === null) return undefined;
  const named = Reflect.get(config, CATALOG_SOURCE_SNAPSHOT_KEY);
  if (typeof named !== 'string') return undefined;
  const trimmed = named.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/**
 * How the bytes behind a `file` or `s3` connector are read as records.
 *
 * A list rather than a loose string, for the reason {@link CONNECTOR_KINDS} is
 * one: this used to be compared against string literals in the parser and
 * spelled out again in a dropdown, and the two had no way to disagree loudly.
 * The parser's chain also *ended* in JSON, so a format it did not recognise was
 * not refused — it was read as JSON, so a spreadsheet handed to `JSON.parse`
 * failed with a syntax error naming a byte offset rather than the format, and
 * so did `format: "parquet"`.
 *
 * Two things distinguish the members, and everything downstream turns on one or
 * the other. **Text or binary:** `xlsx` and `parquet` are binary, so everything
 * that reads them takes bytes, and the other two are decoded first. **Whether
 * there is a row boundary a reader can find without holding the whole
 * payload:** `csv` and `ndjson` have one at every newline and `parquet` has one
 * at every row group, so those three are read as a stream; `json` is a single
 * value whose array may be nested inside an envelope that is only found by
 * parsing down to it, and `xlsx` is a ZIP whose shared-string table generally
 * has to be read before the sheet. Anything deciding something *per format*
 * narrows against this list and answers {@link unreachableSourceFormat}.
 */
export const SOURCE_FORMATS = [
  /** Delimited text with a header row. The delimiter is configurable. */
  'csv',
  /** One JSON value per line. */
  'ndjson',
  /** A JSON document, optionally with the array nested in an envelope. */
  'json',
  /**
   * A spreadsheet workbook — binary, and read whole.
   *
   * Named for the modern extension, but the reader identifies the container
   * from its own bytes, so the legacy `.xls` and the macro-enabled `.xlsm` are
   * this format too rather than three names for one decision.
   */
  'xlsx',
  /**
   * Apache Parquet — binary, and read a row group at a time.
   *
   * A row group is a chunk boundary the format supplies rather than one a
   * reader has to invent, which is what separates it from `xlsx`. It also
   * carries a real type system, so unlike the text formats a value arrives as
   * the type the writer meant rather than as a string.
   */
  'parquet',
] as const;

export type SourceFormat = (typeof SOURCE_FORMATS)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isSourceFormat(value: unknown): value is SourceFormat {
  return SOURCE_FORMATS.some((format) => format === value);
}

/**
 * The format that never compiles quietly.
 *
 * The {@link unreachableNodeKind} of formats, and it exists for the same reason:
 * a member added to {@link SOURCE_FORMATS} without a branch in the parser should
 * be a type error naming the file, not a connector that offers a format in a
 * dropdown and then reads the file as JSON.
 *
 * It throws as well as failing to compile, because a connector config is JSON
 * that outlives the build that wrote it: a `format` stored by a newer deployment
 * and read by an older one is possible, and falling back to a default for it
 * would be exactly the silent path this closes.
 */
export function unreachableSourceFormat(format: never, where: string): never {
  throw new Error(
    `${where} does not handle a source format of ${JSON.stringify(format)}. The format list and every decision made per format are meant to move together.`,
  );
}

/**
 * What a published workflow runs as. **Not an authored object.**
 *
 * This used to be the thing somebody created: a screen, a `POST connectors`, a
 * kind and a config and a schedule typed into a form. It is not that any more,
 * and every route that let anybody make one directly has been removed. A
 * connector is now minted by {@link CatalogWorkflowStore.publishWorkflow} and
 * exists for the four jobs a graph cannot do for itself:
 *
 * - **It is the mutex key.** `singleton: { key: connectorMutexKey }` on the
 *   durable workflow serialises runs per connector id, which is what stops two
 *   workers loading one type at once.
 * - **It is the run's owner.** `ConnectorRun.connectorId` is how `listRuns`
 *   groups a history, so a stable id across edits of the graph is what makes
 *   "what has this pipeline done" answerable at all.
 * - **It holds the watermark.** `state`, keyed by source-node id — see
 *   {@link CatalogConnector.state}.
 * - **It answers "which connectors write this type".** `targetType` is kept
 *   equal to the workflow's sink type, so that query keeps working.
 *
 * Everything else on it is derived. `kind`, `config`, `connectionId` and
 * `secretEnvVar` are **not read** on a connector that has a `workflowId`, and
 * every connector has one now; they survive only because a row adopted from
 * before this change still carries what it was configured with, and throwing
 * that away would destroy the evidence of what a load used to do.
 *
 * The reason for keeping a record at all rather than running graphs directly is
 * that all four jobs above need an identity that outlives an edit. A graph's
 * version changes when anybody drags a node; the thing a run belongs to must
 * not.
 */
export interface CatalogConnector {
  id: string;
  name: string;
  description?: string;
  kind: ConnectorKind;
  /** Which object type its records become. */
  targetType: string;
  /**
   * Source configuration. Never credentials — those are referenced by the name
   * of an environment variable, so the catalog stores the *name* of a secret
   * and never the secret.
   */
  config: Record<string, unknown>;
  /**
   * The named connection this reads through, if it uses one.
   *
   * When set, the connection supplies the address and the credential and the
   * connector's own `config` carries only what is specific to this load — the
   * query, the prefix, the path. Inline configuration stays supported because a
   * one-off source does not deserve a second object to manage.
   */
  connectionId?: string;
  /** Env var holding the credential, if the source needs one. */
  secretEnvVar?: string;
  /** The transform that turns source records into rows of `targetType`. */
  transformId?: string;
  /**
   * The graph this connector runs. **The only thing that says what it does.**
   *
   * Optional in the type and mandatory in practice: `publishWorkflow` sets it on
   * every connector it mints, and adoption sets it on every connector that
   * predates this change. It stays optional here because a store read must be
   * able to represent a row written before adoption ran without asserting
   * something about it that is not yet true — narrowing this to `string` would
   * turn "we have not migrated yet" into a type error at the read.
   *
   * Mutually exclusive with {@link transformId}, and the store refuses a
   * connector that sets both: two answers to "what shapes this data" means the
   * runner picks one, and which one it picked is invisible until the load comes
   * out wrong.
   *
   * When this is set the connector's own `kind`, `config`, `connectionId` and
   * `secretEnvVar` are **not read**: the workflow's source nodes say where the
   * data comes from, and letting the connector also say would be two
   * authorities for one question. `targetType` is kept equal to the workflow's
   * sink type, so every existing "which connectors write this type" answer
   * keeps working.
   */
  workflowId?: string;
  /**
   * A **copy** of {@link CatalogWorkflow.schedule}, and nothing reads it.
   *
   * Kept, and kept honest by the store, for exactly one reason: it is the
   * evidence of what a connector was doing before its schedule moved onto the
   * graph. The authority is the workflow, {@link CatalogWorkflowStore} writes
   * this from there on every publish, and the scheduler deliberately does not
   * consult it — see the note on `ConnectorScheduler`, which used to read this
   * field and now reads workflows, because a second copy of a column is how the
   * two come to disagree the first time somebody edits one.
   */
  schedule?: string;
  /**
   * Whether a run replaces the dataset or adds to it.
   *
   * `full` is the default and the one the snapshot model is shaped for: a run
   * reads everything, writes a complete snapshot, and the commit repoints the
   * view atomically. `incremental` reads only what changed since the last run
   * and carries the rest forward, which is cheaper but needs the source to
   * offer a watermark and the type to have a primary key to merge on.
   *
   * **`incremental` is blind to deletes, and that is structural rather than a
   * gap in any particular fetcher.** A run asks its source for what changed
   * since a watermark; a row physically removed from the source never changes
   * again, so it is never returned again, so the carry-forward copies it into
   * every subsequent snapshot indefinitely. Nothing goes wrong at any single
   * step — the catalog simply never finds out, and every count and dashboard
   * built on the type is quietly wrong from then on.
   *
   * Because that failure is silent, the pipeline **refuses an incremental load
   * of a type for which no reconciliation strategy has been declared**: a full
   * read on an interval, a source that soft-deletes where the watermark can see
   * it, or an explicit "stale rows are acceptable here, because …". The
   * declaration is per object type and lives in the host's
   * `CATALOG_LOAD_EXPECTATIONS` (see `load-expectations.ts` in
   * `@dudousxd/nestjs-catalog-pipeline`), because it is a statement about the
   * data rather than about the connector reading it — the same type loaded by a
   * workflow sink or by an application POSTing to the publish API has exactly
   * the same problem.
   */
  mode?: 'full' | 'incremental';
  /**
   * Where the last run got to. Written by the runner, never by a person.
   *
   * Separate from `config` on purpose: config is authored and reviewed, state
   * is a consequence. Mixing them means a person editing a connector can
   * silently rewind or skip data, and a diff of the config stops meaning what
   * somebody decided.
   *
   * **Keyed by source-node id**, because a graph with two sources has two
   * watermarks and one flat blob would let them overwrite each other. A
   * connector adopted from before workflows existed had a flat blob, and
   * adoption re-keys it under the id of the single source node it was wrapped
   * into — losing that would make the first run after an upgrade re-read an
   * incremental source from the beginning.
   */
  state?: Record<string, unknown>;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  lastRunStatus?: 'succeeded' | 'failed' | 'running';
}

// ---------------------------------------------------------------------------
// Load expectations: the shapes here, the policy functions in the pipeline
// package.
//
// The split is the same one `CatalogConnector` above already lives under. These
// four are *data* — they are stored, served over HTTP, rendered in a console and
// now written by an operator — and the store package has to name them to persist
// them. It depends on this package and deliberately not on
// `@dudousxd/nestjs-catalog-pipeline`, so shapes it must name cannot live there.
//
// What did NOT move: `CATALOG_LOAD_EXPECTATIONS`, `DEFAULT_ROW_COUNT_BOUND`,
// `EXPECT_SHRINK_LABEL`, `CARRIED_FROM_LABEL`, `expectationFor`,
// `rowCountBoundFor`, `refuseUndeclaredDeletes`, `refuseStaleReconciliation`,
// `refuseRowCountDrift` and `LoadExpectationError`. They are the enforcement, they
// stay pure and synchronous, and they stay in `pipeline/src/load-expectations.ts`
// — which re-exports the four below, so every existing import keeps working. The
// `{@link}`s in the docblocks that follow therefore point across that boundary on
// purpose: the reasoning was written as one argument and is kept as one.
// ---------------------------------------------------------------------------

/**
 * What a load has to be true of before it is allowed to become the data
 * everybody reads.
 *
 * Two failures live here, and they are the same failure seen from two ends: a
 * load that is *fresh and wrong*. Every signal this catalog publishes about a
 * type — `lastCommittedAt`, the age badge on the Model screen, a green run in
 * the runs list — reports on whether a load HAPPENED. None of them reports on
 * whether what it loaded resembles the dataset it replaced, and a snapshot
 * commit is atomic, so the moment a wrong load commits it is indistinguishable
 * from a right one until somebody counts rows by hand.
 *
 * - **Deletes.** An incremental connector asks its source for what changed
 *   since a watermark. A row physically removed from the source never changes
 *   again, so it is never returned again, so `carryForward` copies it into
 *   every subsequent snapshot forever. The catalog does not go wrong at any
 *   point; it simply never finds out. See {@link DeleteReconciliation}.
 * - **Collapse.** A source-side filter change, a broken `WHERE`, a partial
 *   outage: the connector returns 12 rows where it returned 40,000, the
 *   snapshot commits, and the freshness signals all say healthy — correctly,
 *   because it IS fresh. See {@link RowCountBound}.
 *
 * **Why a policy object and not a column on the connector.** Both facts are
 * statements about a *type*, not about the reader of a source. "It is
 * acceptable that `Employee` accumulates rows deleted upstream" and "`Employee`
 * must never lose half its rows in one load" stay true whether the rows arrive
 * from a connector, from a workflow sink, or from an application POSTing to the
 * publish API — and all three of those paths end at the same two methods on
 * `PublishService`, which is where these are enforced. A per-connector field
 * would have covered one of the three and would have had to be checked in three
 * places to cover the rest.
 *
 * The second reason is who should be able to change it. Accepting that a
 * dataset silently accumulates deleted rows is not a checkbox decision; it is
 * the kind of thing that should appear in a diff with a reason attached, which
 * is why {@link DeleteReconciliation} makes the reason a required field.
 */
export interface CatalogLoadExpectations {
  /** Applied to every type that has no entry of its own. */
  default?: LoadExpectation;
  /**
   * Keyed by object type name. Merged OVER {@link default} field by field, so a
   * host can set one house-wide row-count bound and still say something about
   * deletes for the three types that are loaded incrementally.
   */
  byType?: Record<string, LoadExpectation>;
}

export interface LoadExpectation {
  /**
   * How deletions at the source reach this type. **Absent means the load is
   * refused**, which is the whole mechanism — see {@link
   * refuseUndeclaredDeletes}.
   */
  deletes?: DeleteReconciliation;
  /**
   * How far one load may move this type's row count. Merged over
   * {@link DEFAULT_ROW_COUNT_BOUND}, so a host that only wants to raise
   * `maxShrink` writes exactly that one field.
   */
  rowCount?: Partial<RowCountBound>;
}

/**
 * How a type that is loaded incrementally learns about rows that were deleted.
 *
 * Three answers, and the honest thing to say about them up front is that only
 * one is *policed*. What this file enforces is that somebody chose one and
 * wrote down why — because the state being prevented is nobody having thought
 * about it at all, and that state is invisible by construction.
 *
 * The fourth answer, tombstones off a change feed, is the correct one and is
 * deliberately not here. It needs the source to publish a delete stream, the
 * catalog to hold a delete log per type, and the merge to apply it — which is
 * a larger machine than the problem justifies today, and adding a strategy name
 * that nothing implements would be exactly the dropdown-with-a-lie this
 * codebase refuses everywhere else.
 */
export type DeleteReconciliation =
  /**
   * Nothing reconciles them, and that is a decision somebody made.
   *
   * The legitimate cases are real and common: an append-only ledger where rows
   * are never removed, a source that only ever soft-retires records by changing
   * a status the transform can see, or a dataset where a handful of stale rows
   * is genuinely cheaper than a nightly full read. What is not legitimate is
   * arriving here by default, which is why {@link because} cannot be omitted.
   */
  | { strategy: 'accepted'; because: string }
  /**
   * The source marks a deletion instead of performing one, and the watermark
   * therefore sees it — a `deleted_at` that moves, a status column that flips —
   * so the deleted row arrives as an ordinary change and the transform drops it
   * or the type keeps it flagged.
   *
   * The strongest of the three, and the one that pushes a requirement onto a
   * source that may refuse it. Not verifiable from here: the catalog cannot
   * tell a source that soft-deletes from one that claims to, so this is a
   * declaration like the one above. It is a separate value anyway because the
   * two say completely different things to the next person who reads the
   * config, and collapsing them would lose that.
   */
  | { strategy: 'soft-deleted-at-source'; because: string; column?: string }
  /**
   * Full reads reconcile, incremental reads fill the gaps between them.
   *
   * The interval is the trade-off, and it is stated in time rather than in runs
   * because "reconciled daily" is what anybody actually means and because the
   * only thing the catalog can count is the snapshots a store chooses to
   * report, which is a window of unknown depth. {@link refuseStaleReconciliation}
   * makes the interval real: once the newest full load of the type is older
   * than `withinMs`, incremental loads of it stop committing.
   */
  | { strategy: 'periodic-full-reload'; because: string; withinMs: number };

/**
 * How far a single load may move a type's row count before it is refused.
 *
 * **Asymmetric on purpose.** A type that doubles has usually had a good day —
 * a backfill landed, a new base was onboarded, a source finished catching up.
 * A type that loses 90% has almost never had a good day. Bounding both sides by
 * the same number would mean picking a growth bound loose enough to be useless
 * as a shrink bound, or a shrink bound tight enough to refuse every backfill.
 *
 * **Conditional on the store, and a host configuring this should know which
 * condition.** {@link refuseRowCountDrift} is pure and decides on two numbers;
 * somebody has to fetch them, and both come from members that are optional on
 * the store interface. Without `currentSnapshot` there is no served baseline;
 * without `listSnapshots`, or from a `listSnapshots` whose window does not
 * reach the snapshot about to be committed, there is no count for the pending
 * one. Either way the bound is not applied to that commit. That is the same
 * permissive-rather-than-punishing stance {@link CARRIED_FROM_LABEL} takes for
 * the same reason — an adapter that records less than the bundled one is not
 * the failure this file exists for — but it means a number written here is a
 * bound the store has to be able to measure, not one it is guaranteed to have.
 * `PublishService.assertRowCountIsPlausible` is where that is decided; a skip
 * that is not said out loud there is a bound believed to be on and off, which
 * is the one outcome neither this file nor that one may produce.
 */
export interface RowCountBound {
  /**
   * The largest fraction of the previously served snapshot a load may lose.
   * `0.5` refuses a load that comes back with less than half of what is live.
   */
  maxShrink: number;
  /**
   * The ratio above which growth is refused — `10` refuses a load ten times the
   * size of the previous one. **Absent means growth is never refused**, which is
   * the default, because the failure this file exists for is collapse and a
   * growth bound that fires on a legitimate backfill teaches people to raise
   * every bound in this object until none of them do anything.
   */
  maxGrowth?: number;
  /**
   * Below this many rows in the previously served snapshot, no ratio applies.
   *
   * A percentage of a small number is noise. A four-row lookup table dropping to
   * one is a 75% collapse and is also a Tuesday, and a bound that fires on it is
   * a bound somebody switches off — taking the forty-thousand-row types with it.
   */
  minRows: number;
}

/**
 * A per-type expectation as an operator set it, with who and when.
 *
 * The layer between a host's `byType` entry and its `default`. It exists because
 * the control the docblocks above argue for was never "it must be in code" —
 * it is that **somebody chose a strategy and wrote down why**, which needs
 * attribution and visibility rather than compilation. A host object gives the
 * reason a place to live and gives attribution to nobody: a `git blame` on a
 * deployment's wiring names whoever last reformatted the file. So the reason
 * arrives with the principal that set it and the instant they did, and the
 * declaration requirement is unchanged — {@link refuseUndeclaredDeletes} asks
 * the same question of a stored row as it does of a host one.
 *
 * The grain is still the type, and only the type. A connector, a workflow sink
 * and an application POSTing to the publish API all end at the same two
 * `PublishService` methods and all have the same delete problem, so a per-
 * connector or per-workflow row would give one dataset several answers to one
 * question — see {@link CatalogLoadExpectations}, which argues it at length and
 * is unaffected by this layer existing.
 *
 * Both policy fields are optional, and a row may carry either, both or neither:
 * precedence is resolved field by field, so an operator raising a shrink bound
 * says nothing about deletes and does not have to.
 */
export interface StoredLoadExpectation {
  typeName: string;
  deletes?: DeleteReconciliation;
  rowCount?: Partial<RowCountBound>;
  /** Principal id of whoever set it. */
  setBy: string;
  /** Actor id when a person was behind the principal — the audit's real subject. */
  setByActor?: string;
  /** ISO 8601. */
  setAt: string;
}

/**
 * TypeScript is Node's own type stripping, so it costs no compiler and no build
 * step — and types are erased, never checked. A transform with a wrong type
 * still runs; the editor's try pane is what catches it.
 */
export const TRANSFORM_LANGUAGES = ['javascript', 'typescript', 'python'] as const;

export type TransformLanguage = (typeof TRANSFORM_LANGUAGES)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isTransformLanguage(value: unknown): value is TransformLanguage {
  return TRANSFORM_LANGUAGES.some((language) => language === value);
}

/**
 * Whether a transform is a function over the whole batch or over one record.
 *
 * ## Why this is declared and never inferred
 *
 * The two are not interchangeable and the difference is invisible in the code.
 * `records.map(...)` and a body that returns one object read almost identically,
 * and a detector that guessed from destructuring — `{ records }` versus
 * `{ record }` — would be reading a *parameter name*, which is the author's to
 * choose and which minification, a rename, or a rest parameter changes without
 * changing what the function computes. Guess wrong towards `record` and an
 * aggregation is called 102,520 times and returns 102,520 partial answers, none
 * of which fails; guess wrong towards `batch` and a per-record function is handed
 * an array and reads `undefined` off every property. Both commit. Neither errors.
 * So the mode is a field somebody set, and the cost of setting it is one control
 * in the editor.
 *
 * ## Why a closed list rather than `streaming?: boolean`
 *
 * The identical argument {@link WORKFLOW_CALL_MODES} makes one level up. A flag
 * beside a future third calling convention — a windowed transform, a keyed one —
 * is two optional booleans whose combinations nobody defined, and each reader
 * invents its own rule for which wins. A closed list with an exhaustiveness guard
 * ({@link unreachableTransformMode}) makes a third convention a compile error
 * naming the files that have to answer for it: the harness that generates the
 * call, the runner that chooses a transport, and the two runners that consume
 * the result.
 *
 * ## What the default has to be, and why it is not a choice
 *
 * Absent means {@link CatalogTransform.mode} was never set, which is every
 * transform stored before this field existed, and every one of them is a function
 * over the whole batch — the harness handed it `records` and there was no other
 * shape to write. Reading absence as anything else would silently change what a
 * deployment's existing loads compute. Read it through {@link transformMode}
 * rather than defaulting it a second time.
 */
export const TRANSFORM_MODES = [
  /**
   * The code is called **once**, with every record the node received.
   *
   * What every stored transform is, and what aggregating, deduplicating,
   * sorting and joining require: none of them can be done a row at a time, and
   * chunking the calls would not fail — it would return one answer per chunk and
   * commit. The whole input is therefore in the running process's heap, which is
   * the honest cost of the promise.
   */
  'batch',
  /**
   * The code is called **once per record**, and never sees the batch.
   *
   * What a rename, a projection or a normalisation is by construction — and,
   * since `WORKFLOW_FILTER_COLUMN_PATTERN` and `property-names.ts` both refuse a
   * header with a space in it, what every DPAS file this catalog ingests needs
   * before anything else can touch it. The records arrive as a stream and the
   * rows leave as one, so nothing anywhere holds the dataset.
   */
  'record',
] as const;

export type TransformMode = (typeof TRANSFORM_MODES)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isTransformMode(value: unknown): value is TransformMode {
  return TRANSFORM_MODES.some((mode) => mode === value);
}

/**
 * {@link unreachableCallMode}, for transforms, and for the identical reason.
 *
 * Every branch over {@link TransformMode} ends here, so a third calling
 * convention added to the list without a harness to generate it, a transport to
 * carry it and a consumer to read its output is a type error naming the file. It
 * throws as well, because a mode arrives as JSON out of a column and a build
 * older than the data is a thing that happens.
 */
export function unreachableTransformMode(mode: never, where: string): never {
  throw new Error(
    `${where} has no rule for the transform mode ${JSON.stringify(mode)}. It was added to TRANSFORM_MODES without teaching this code how to call user code written for it, and guessing would run somebody's transform under a contract they did not write it against.`,
  );
}

/**
 * The mode this transform runs in, with the default applied once.
 *
 * Absent means `'batch'` — see {@link TRANSFORM_MODES}. One function so that the
 * store, the runner, the two consumers, the editor and the try pane cannot each
 * carry their own `?? 'batch'` and have one of them drift.
 */
export function transformMode(transform: Pick<CatalogTransform, 'mode'>): TransformMode {
  return transform.mode ?? 'batch';
}

/**
 * User code that maps a source record to a row.
 *
 * Versioned, because a load that produced surprising numbers is investigated
 * afterwards, and "which code ran" is the first question. Bumping the version
 * on every change costs a row and answers it.
 *
 * The version used to be the *whole* answer, and it was half of one: it named
 * code that no longer existed anywhere, because one row per transform is
 * overwritten in place. Each version's code is now recorded as a
 * {@link CatalogRevision}, read through
 * {@link CatalogPipelineStore.listTransformRevisions}, so the number on a run
 * and the text it names are both retrievable. `version` still counts saves that
 * changed the code and nothing else — see `saveTransform`.
 */
export interface CatalogTransform {
  id: string;
  name: string;
  description?: string;
  language: TransformLanguage;
  /**
   * A function over one batch, in either of two shapes.
   *
   * A batch rather than a record at a time: a transform that needs to look up,
   * deduplicate or aggregate cannot do it one row at a time, and paying one
   * process spawn per record would make any real load unusable.
   *
   * **The supported shape** is a module exporting a function that takes one
   * object — a {@link CatalogTransformInput} — and returns the rows to store:
   *
   * ```js
   * export default function transform({ records, context }) {
   *   return records.map((r) => ({ mgmtCd: r["Mgmt Cd"] }));
   * }
   * ```
   *
   * One object rather than positional parameters, because the object is the
   * only shape that can gain a field later. `context` arrived as a second
   * positional parameter and got away with it; a third would have redefined
   * what every signature already written means.
   *
   * **The bare-body shape** — the text between a function's braces, with
   * `records` and `context` simply in scope — is what every transform stored
   * before that shape existed is written in, and it keeps running byte for
   * byte: same wrapper, same interpreter flags, same everything. See
   * `transform-shape.ts` for how the two are told apart and why the rule cannot
   * misread one for the other.
   *
   * `context` is a {@link CatalogCodeContext} — the run, the node, the counts
   * of what fed it, and the environment variables this deployment admits.
   *
   * Python has neither shape and needs neither: its harness writes the `def`
   * itself, so a Python transform is a body that never states a signature, and
   * a new field costs one generated line rather than an edit to stored code.
   */
  code: string;
  /**
   * Whether {@link code} is called once with the batch or once per record.
   *
   * Absent means `'batch'`, which is what every transform stored before this
   * field existed is. See {@link TRANSFORM_MODES} for why it is declared rather
   * than inferred, and read it through {@link transformMode}.
   *
   * A `'record'` transform is constrained in two ways the mode alone does not
   * say, and both are refused rather than discovered at run time — see
   * {@link recordModeRefusal}: it must be a **module**, because a bare body has
   * `records` in scope by the harness's own construction, and it cannot be
   * **Python**, because that harness writes the `def` and has no second one yet.
   */
  mode?: TransformMode;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Why this transform cannot run in the mode it declares, if it cannot.
 *
 * Two combinations are representable and neither can work, so both are refused
 * at the point somebody presses save rather than at three in the morning when a
 * schedule fires. `undefined` means there is nothing wrong.
 *
 * Asked in both places on purpose. The controller asks so the author is told
 * while they are still looking at the code; the runner asks because a row can
 * reach it that no controller in this build ever validated — promoted from
 * another environment, restored from a backup, written by an older version — and
 * the failure a runner must never have is the silent one where a per-record
 * module is handed an array and quietly reads `undefined` off every property.
 */
export function recordModeRefusal(
  transform: Pick<CatalogTransform, 'language' | 'code' | 'mode'>,
): string | undefined {
  if (transformMode(transform) !== 'record') return undefined;
  if (transform.language === 'python') {
    return 'A per-record transform cannot be written in Python yet. The Python harness writes `def transform(records, context):` around the code, so a Python transform never states its own signature and there is no second `def` for the per-record shape — see TRANSFORM_MODES. Use javascript or typescript for a per-record transform, or leave this one as a whole-batch transform.';
  }
  if (transformShape(transform.code) === 'body') {
    return 'A per-record transform must be a module that exports a function — `export default function transform({ record, context }) { … }` — and this code has no `export` at the start of a statement, so the catalog would run it as a bare function body. A body is handed `records`, the whole array, by the wrapper the catalog writes around it; there is no honest way to give it one record under a name it never wrote. Add the `export`, or set this transform back to whole-batch.';
  }
  return undefined;
}

/**
 * The single argument a module-shaped transform is called with.
 *
 * ## Why one object
 *
 * So that the next thing a transform needs can be added without changing what
 * any existing transform's signature means. Positional parameters spend that
 * option the first time they are used: `(records, context)` fixed the list at
 * two, and a third would silently redefine every signature ever written —
 * including the ones in a database somewhere that nobody will re-read. A field
 * on an object is additive by construction, and a transform that never names it
 * is untouched by it.
 *
 * ## What is on it, and what is not
 *
 * {@link records} and {@link context}, and deliberately nothing else yet.
 *
 * - **No `log`.** Python's harness has one, because Python's `print` used to go
 *   nowhere; JavaScript's `console.log` — and `info`, `warn`, `error`, `debug`,
 *   `trace` — is already captured in call order. A second spelling that worked
 *   only in the new shape would split the idiom for no gain.
 * - **No `env` shortcut.** It is already `context.env`, filtered by the same
 *   credential allow-list that governs connectors. Two paths to one value is
 *   how the two come to disagree.
 * - **No `signal`.** The timeout is a `SIGKILL` to the whole process group;
 *   there is nothing for user code to cooperate with, and an `AbortSignal` that
 *   never fires would be a promise the runner cannot keep.
 *
 * The point of the object is that each of those can be reconsidered later
 * without a migration. That is the argument, not the current field list.
 *
 * @typeParam TRecord - what one inbound record looks like. Editor help only:
 * types are erased before the code runs, so a wrong one is a squiggle, never a
 * failed run. See {@link CatalogTransformFunction}.
 */
export interface CatalogTransformInput<TRecord = Record<string, unknown>> {
  /** The batch, exactly as the source produced it. */
  records: TRecord[];
  /** The run, the node, the counts, and the admitted environment variables. */
  context: CatalogCodeContext;
}

/**
 * The function a module-shaped transform exports, as `export default` or as a
 * named export called `transform`.
 *
 * **This type is for the editor and for nothing else.** TypeScript transforms
 * run through Node's own type *stripping* — the annotations are erased on the
 * way in and never checked, by this runner or by anything else — so a transform
 * whose types are wrong runs anyway, and produces exactly the rows its code
 * produces. What the type buys is completion on `records` and `context` while
 * writing, and a red underline in an editor that happens to be type-aware. What
 * it does not buy is a single guarantee at run time; the try pane is what
 * catches a mistake.
 *
 * Referencing it costs nothing at run time either, and that is a property of
 * `import type` specifically: the stripper erases the whole statement, so
 * nothing tries to resolve `@dudousxd/nestjs-catalog/client` inside a child
 * process that has no `node_modules` to resolve it in. A *value* import of the
 * same module would fail — there is no package to find from the temporary
 * directory a transform runs in.
 *
 * ```ts
 * import type { CatalogTransformFunction } from '@dudousxd/nestjs-catalog/client';
 *
 * const transform: CatalogTransformFunction<{ 'Mgmt Cd': string }> = ({ records }) =>
 *   records.map((r) => ({ mgmtCd: r['Mgmt Cd'] }));
 *
 * export default transform;
 * ```
 */
export type CatalogTransformFunction<TRecord = Record<string, unknown>> = (
  input: CatalogTransformInput<TRecord>,
) => Array<Record<string, unknown>> | Promise<Array<Record<string, unknown>>>;

/**
 * The single argument a `'record'`-mode transform is called with, once per
 * record.
 *
 * One object, for the reason {@link CatalogTransformInput} gives and not a
 * second time: a field can be added later without redefining what any signature
 * already written means.
 *
 * ## `record` rather than `records`, deliberately one letter apart
 *
 * Which is a real risk and was weighed against the alternatives. A name like
 * `row` or `item` would be further from its sibling and would be *wrong*: what
 * arrives is a record exactly as the source produced it, and a row is what the
 * transform returns — the two words already mean different things everywhere
 * else in this package, and borrowing one of them here to reduce a typo would
 * make the vocabulary lie.
 *
 * The typo it invites is also the one mistake in this area that cannot go quiet.
 * `{ records }` in a per-record transform destructures `undefined`, and the first
 * thing anybody does with it — `.map`, `.length`, `.filter` — throws on the very
 * first record, with a stack frame in the author's own file. The dangerous
 * direction is the other one, and that is exactly what {@link TRANSFORM_MODES}
 * refuses to guess about.
 *
 * ## What is not on it
 *
 * No index, no total, no `isFirst`. Each of those is a way to write a transform
 * whose answer depends on where a record fell in the stream, which is the
 * property this mode exists to *not* have — a record's row must be a function of
 * that record. `context.rowCount` is a count of what reached the node and is
 * already there for anything that legitimately needs the size of the load.
 */
export interface CatalogRecordTransformInput<TRecord = Record<string, unknown>> {
  /** One record, exactly as the source produced it. */
  record: TRecord;
  /** The run, the node, the counts, and the admitted environment variables. */
  context: CatalogCodeContext;
}

/**
 * The function a `'record'`-mode transform exports.
 *
 * **For the editor and nothing else**, exactly as {@link CatalogTransformFunction}
 * is: TypeScript transforms run through Node's own type *stripping*, so the
 * annotations are erased on the way in and a wrong one is a squiggle rather than
 * a failed run.
 *
 * The return type is the whole contract of the mode and it is deliberately four
 * things at once:
 *
 * - **an object** — one row, the ordinary case;
 * - **an array** — several rows, so one record can fan out;
 * - **an empty array** — no rows, so a record can be dropped;
 * - **`null` or `undefined`** — no rows either, because that is what a function
 *   with a bare `return` or a missed branch produces and reading it as anything
 *   else would invent a row nobody wrote.
 *
 * Map, filter and flatMap under one rule, and no ambiguity between the first two
 * cases: an array is never a row, because a row is a plain object everywhere in
 * this package and the runners have always dropped anything else.
 *
 * ```ts
 * import type { CatalogRecordTransformFunction } from '@dudousxd/nestjs-catalog/client';
 *
 * const transform: CatalogRecordTransformFunction<{ 'Mgmt Cd': string }> = ({ record }) => ({
 *   mgmtCd: record['Mgmt Cd'],
 * });
 *
 * export default transform;
 * ```
 */
export type CatalogRecordTransformFunction<TRecord = Record<string, unknown>> = (
  input: CatalogRecordTransformInput<TRecord>,
) =>
  | Record<string, unknown>
  | Array<Record<string, unknown>>
  | null
  | undefined
  | Promise<Record<string, unknown> | Array<Record<string, unknown>> | null | undefined>;

export interface TransformResult {
  rows: Array<Record<string, unknown>>;
  /**
   * Anything the code logged. Surfaced in the run, never in the rows.
   *
   * "Anything the code logged" is meant literally, and in whichever language the
   * transform is written: `console.log` and its siblings in JavaScript and
   * TypeScript, `print` and anything written to `sys.stderr` in Python. A
   * transform author's first instinct for finding out what their code is doing
   * has to be the thing that works, because the alternative — an empty panel and
   * no explanation — reads as "my code never ran" rather than as "you used the
   * wrong function".
   *
   * In call order, with the channels interleaved rather than separated: a reader
   * is reconstructing a sequence, and two lists cannot be zipped back together.
   *
   * **Bounded, by the runner, before it is returned.** These are lines user code
   * chose and they cross a durable step boundary into the run record, so an
   * unbounded capture would make the size of a `finishRun` write a property of
   * somebody's source data. The bundled runner keeps the first 500 lines at
   * 2,000 characters each and appends a line saying how many it dropped — a
   * truncation nobody is told about is the same failure as a log nobody is told
   * about. Consumers cap again for display, more tightly.
   */
  logs: string[];
  elapsedMs: number;
}

/**
 * Runs user code.
 *
 * An interface because the isolation a deployment needs is a deployment
 * decision. The bundled runner spawns a child process with a timeout and no
 * inherited environment, which stops an accident — an infinite loop, a stray
 * `process.env.DATABASE_PASSWORD` — but it is **not a security boundary**
 * against code written to escape one. A catalog that accepts transforms from
 * people who are not already trusted with the database needs a container or a
 * sandboxed runtime, and this interface is where that gets plugged in.
 */
/**
 * What a per-record run produced, asked **only after {@link TransformStream.rows}
 * is exhausted**.
 *
 * The stream equivalent of {@link TransformResult}, and it is a separate shape
 * rather than the same one because the fields genuinely differ in *when they are
 * knowable*. `rows` is not a value here — the whole point is that nothing holds
 * them — so what is left is the counts and the log, and neither is final until
 * the last record has gone past. `recordsIn` is new and is the one number a
 * batch call never needed: a caller that streamed its source has no `.length` to
 * report as `fetched`.
 */
export interface TransformStreamSummary {
  /** How many records the runner fed the code. */
  recordsIn: number;
  /** How many rows came back, over every record. */
  rowsOut: number;
  /** {@link TransformResult.logs}, bounded by the runner in exactly the same way. */
  logs: string[];
  elapsedMs: number;
}

/**
 * A per-record run in progress: the rows as they arrive, and the counts once
 * they have.
 *
 * The same two-part shape `StreamedFetchResult` uses in the pipeline package —
 * an iterable plus a function asked afterwards — and copied from it on purpose
 * rather than invented. The reason it gives is the reason here: a stream is not
 * complete until it has been drained, so anything computed *over* it is not yet
 * known when the call returns, and a field would hand a caller a number that
 * stops short of the rows they have already written.
 *
 * {@link summary} before {@link rows} is exhausted is a programming error and
 * the bundled runner throws rather than answering with a running total, because
 * a running total is exactly what somebody would then record as `fetched`.
 */
export interface TransformStream {
  /**
   * The rows, in record order, in the order the code emitted them.
   *
   * Pulled, not pushed: the next record is not fed to the code until the row
   * before it has been taken, so a consumer that writes to a database
   * back-pressures all the way to the source. That is the property the mode
   * exists for and it is the caller's to keep — a consumer that collects this
   * into an array has re-created the whole-batch memory profile with extra
   * steps.
   *
   * Throws where the code threw, naming the record. See the runner.
   */
  rows: AsyncIterable<Record<string, unknown>>;
  /** The counts and the log. Call only after {@link rows} is exhausted. */
  summary(): TransformStreamSummary;
}

export interface TransformRunner {
  run(
    transform: Pick<CatalogTransform, 'language' | 'code'>,
    records: unknown[],
    options?: { timeoutMs?: number; context?: CatalogCodeContext },
  ): Promise<TransformResult>;
  /**
   * Run a `'record'`-mode transform over a stream of records, streaming the rows
   * back.
   *
   * **Optional**, mixed in for the reason every optional member of
   * {@link CatalogPipelineStore} is: a runner written against the previous shape
   * of this interface still satisfies it, and a purely additive capability must
   * not turn that into a compile error. {@link supportsTransformStreaming} is how
   * a caller asks; a deployment whose runner cannot stream runs a per-record
   * transform through {@link run} against a buffered batch instead, which is
   * slower and holds more but computes the identical rows.
   *
   * Not a widening of {@link run}. The two differ in what the caller must hand
   * over (an array against an iterable), in what comes back (rows against a
   * stream of them), in when the counts are knowable, and in what the timeout
   * measures — see the bundled runner, where a stream is bounded by a stall
   * rather than by total wall clock. One method doing both would have four
   * optional fields and a reader could not tell which combination was legal.
   */
  runStream?(
    transform: Pick<CatalogTransform, 'language' | 'code' | 'mode'>,
    records: AsyncIterable<unknown>,
    options?: { timeoutMs?: number; context?: CatalogCodeContext },
  ): Promise<TransformStream>;
  /** Languages this runner can actually execute in this environment. */
  available(): Promise<TransformLanguage[]>;
  /**
   * Python libraries importable here, if the runner can tell.
   *
   * Reported rather than assumed: "pandas is available" is a property of the
   * image, and a UI that promises it on an image without it turns a deployment
   * difference into a traceback the transform's author cannot act on.
   */
  pythonPackages?(): Promise<string[]>;
}

/**
 * Whether this runner can stream a per-record transform.
 *
 * The method rather than a flag, exactly as {@link supportsTransformRevisions}
 * argues one interface along: a flag is a claim and a method is the thing
 * itself. A runner that answers `false` still runs `'record'` transforms — the
 * consumers buffer and call {@link TransformRunner.run} — so this is a question
 * about *how much is held*, never about whether the load works.
 */
export function supportsTransformStreaming(
  runner: TransformRunner,
): runner is TransformRunner & Required<Pick<TransformRunner, 'runStream'>> {
  return typeof runner.runStream === 'function';
}

export const TRANSFORM_RUNNER = Symbol('TRANSFORM_RUNNER');

/**
 * The number in {@link CatalogCodeContext.contract}.
 *
 * Its own version, separate from {@link WORKFLOW_CALL_CONTRACT}, because the
 * two travel to different places for different reasons — a call envelope
 * crosses to another SDK over the durable wire, a code context crosses to a
 * child process this repository spawned — and a transform written against one
 * has to be able to say which it read.
 */
export const CODE_CONTEXT_CONTRACT = 1;

/**
 * The second argument every code-bearing node's code is handed.
 *
 * ## Why this exists at all
 *
 * A transform is a function over a batch, and a batch is not the whole of what
 * the code needs to know. It needs the credential for the API it enriches
 * against; it needs to say which run it belongs to when it logs; and — the case
 * that motivated this — a conditional node's predicate has no `records` at all
 * and still has to answer "did the source return anything", which is the guard
 * that stops an empty snapshot being committed over live data.
 *
 * ## Why it is not `process.env`
 *
 * The obvious answer to "code needs environment variables" is to stop trimming
 * the child's environment. It is the wrong one, and this repository has already
 * argued the case in `secret-env-allowlist.ts`: a `secretEnvVar` is chosen by
 * whoever writes the connector, so `process.env[name]` with nothing in between
 * let anyone holding `catalog:write` on one narrow object type read the host
 * application's own `DATABASE_URL`. Transform code is *the same principal by a
 * shorter route* — it is a string that principal saved, and it can print
 * whatever it reads into `logs`, which land in the run record and are served at
 * `catalog:read`.
 *
 * So {@link env} is the allow-listed environment and nothing else: the same
 * policy, the same two levers, the same boot warning. One rule across the
 * product rather than a second one that quietly undoes the first. What the
 * child's *own* `process.env` holds is unchanged — still `{PATH, NODE_ENV}` —
 * and the admitted values arrive as data on stdin instead.
 *
 * ## Replay
 *
 * Everything here is plain JSON, and everything except {@link env} and
 * {@link environment} is derived from a durable step's checkpointed input: the
 * run id, the node, the graph's version and the stage handles are byte-
 * identical on every attempt and on every replay. Those two are reads of
 * pod-local state, which for a transform is harmless — a transform runs inside
 * a step whose *output* is checkpointed, so replay returns the answer rather
 * than re-running the code — and for a predicate evaluated in a workflow body
 * is not. A caller in that position must resolve the context inside a step and
 * let the checkpoint carry it, so that a redeploy between the original run and
 * the replay cannot move the branch. The shape is JSON precisely so that it can
 * be.
 */
export interface CatalogCodeContext {
  /** {@link CODE_CONTEXT_CONTRACT} at the time the code ran. */
  contract: number;
  /**
   * The run this code belongs to, which is also the snapshot id.
   *
   * Absent means there is no run: the editor's try pane executes code against
   * sample records and stores nothing. Anything derived from this — an
   * idempotency key, a filename — should refuse rather than invent one, and the
   * absence is the signal that lets it.
   */
  runId?: string;
  /** The graph, when the code is a node in one. Absent for a connector's single transform. */
  workflow?: { id: string; name: string; version: number };
  /** The node, when the code is a node. Absent for a connector's single transform. */
  node?: { id: string; name: string };
  /** The connector, when the code runs as a connector's transform rather than in a graph. */
  connectorId?: string;
  /**
   * The host's name for this copy of the world — `dev`, `prod` — when the host
   * declared one.
   *
   * Nothing in the catalog can work this out for itself: a process may serve
   * several environments and the choice arrives per request, so the only
   * honest source is the host saying so. Present because branching on a named
   * environment is legible in a way that sniffing a variable is not, and absent
   * whenever the host stayed silent, which is a different thing from `dev`.
   */
  environment?: string;
  /**
   * How many records reached this code.
   *
   * Redundant with `records.length` for a transform and the whole payload for a
   * predicate, which has no records. Stated as one number because the line a
   * predicate is written to hold is "did anything arrive", and making that a
   * sum over {@link inputs} invites `inputs[0].rowCount`, which is wrong the
   * moment somebody draws a second edge.
   */
  rowCount: number;
  /**
   * Per inbound edge, in edge order — handles and counts, never the rows.
   *
   * The same {@link WorkflowStageRef} the call node hands a callee, deliberately
   * rather than a second vocabulary for the same fact. Empty outside a graph.
   */
  inputs: WorkflowStageRef[];
  /**
   * The environment variables this deployment admits, and only those.
   *
   * Filtered by the credential allow-list — see `secret-env-allowlist.ts` — so
   * a name nobody admitted is not here, and an empty object is the ordinary
   * answer on a deployment that has declared no policy. The run's logs say
   * which it was.
   */
  env: Record<string, string>;
}

export interface ConnectorRun {
  id: string;
  connectorId: string;
  /** The snapshot this run wrote, which is also the durable run id. */
  snapshotId: string;
  principalId: string;
  status: 'running' | 'succeeded' | 'failed';
  fetched: number;
  written: number;
  logs: string[];
  error?: string;
  startedAt: string;
  finishedAt?: string;
  /**
   * Which transform version ran, so a surprising load can be traced to code.
   *
   * Traced to the code itself, now, and not only to a number: the version this
   * names is the version of a {@link CatalogRevision}, so `transforms/:id/revisions`
   * answers with the body that produced these rows. Until that route existed
   * this field could only establish *that* the transform had been edited since.
   */
  transformVersion?: number;

  /** Which workflow ran, when the connector delegated to one. */
  workflowId?: string;
  /**
   * Which *version* of it ran.
   *
   * The same question `transformVersion` answers, asked of the graph — and no
   * longer answered as well, which is worth knowing before relying on it. A
   * workflow keeps only its latest shape (see {@link CatalogWorkflow} for why it
   * is excluded from revisions while a transform is not), so this number
   * connects a run to the graph that produced it and is the only way to know a
   * graph has changed since. It cannot produce the graph.
   */
  workflowVersion?: number;
  /**
   * The fingerprint of the graph at that version.
   *
   * Recorded beside the version rather than instead of it, because a version
   * number is only unique within one catalog database. A workflow promoted from
   * dev to production carries its own numbering, so two runs in two
   * environments can both say "version 4" and mean different graphs; the hash
   * cannot. Cheap enough that not storing it would be the only reason to face
   * that question later with nothing to answer it.
   */
  graphHash?: string;
  /**
   * How this run actually executed — checkpointed per node, or not.
   *
   * A fact about what happened, not a setting. A deployment with
   * `CATALOG_DURABLE=off` still runs workflows; it simply restarts them from
   * the first node when they fail, and a run list that did not say so would let
   * an operator believe a ten-node graph resumed at node seven when it did not.
   */
  executionMode?: WorkflowExecutionMode;
  /**
   * What each node did, keyed by node id.
   *
   * One JSON column rather than a `failedNodeId` scalar plus a version map,
   * because both questions asked of a failed run — "where did it stop" and
   * "which code ran up to there" — are answered by the same per-node record,
   * and two half-answers can disagree. Bounded by the node count, never by the
   * row count: no rows are ever put in here.
   */
  nodeOutcomes?: Record<string, WorkflowNodeOutcome>;
}

/**
 * Why a `skipped` node did not run, when there is more to say than "the run
 * stopped".
 *
 * **One entry, and the omission is the point.** `skipped` already meant one
 * thing before branches existed — the run failed upstream and never reached
 * this node — and every outcome ever stored records that meaning by *not*
 * carrying a reason. Adding `run-stopped` to this list would not describe those
 * rows, it would leave them describing an unknown reason, so the pre-existing
 * meaning stays the absent one and this names only the new fact: the node is on
 * a branch an {@link WorkflowIfNode} did not take.
 *
 * The distinction is not cosmetic. A sink skipped by a branch **committed
 * nothing and left the live snapshot alone**, which is a correct, successful
 * outcome; a sink skipped by a failure is part of a load that went wrong. A run
 * panel that rendered both as "did not run" would answer "why is there no data
 * in X" with the same shrug in both cases.
 */
export const WORKFLOW_SKIP_REASONS = ['branch-not-taken'] as const;

export type WorkflowSkipReason = (typeof WORKFLOW_SKIP_REASONS)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowSkipReason(value: unknown): value is WorkflowSkipReason {
  return WORKFLOW_SKIP_REASONS.some((reason) => reason === value);
}

/** What one node did during a run. Small by construction — counters, not rows. */
export interface WorkflowNodeOutcome {
  /**
   * `skipped` exists for the nodes downstream of a failure. Without it, a
   * ten-node graph that died at node seven records three nodes with no entry at
   * all, which reads the same as three nodes nobody has looked at yet.
   *
   * It now carries a second, legitimate meaning as well — a node on the branch
   * an `if` did not take — and {@link skippedBecause} is what tells the two
   * apart.
   */
  status: 'succeeded' | 'failed' | 'skipped';
  /** Rows this node produced, or committed if it is the sink. */
  rows: number;
  /**
   * Rows this node was *given*, for a node whose whole purpose is that the two
   * numbers differ. Set by {@link WorkflowFilterNode} and absent everywhere else.
   *
   * Two numbers rather than a `dropped` counter, because `dropped` is
   * `rowsIn - rows` and a third stored number is a third thing that can
   * disagree with the other two. A run panel subtracts.
   *
   * Optional, so an outcome written before filters existed reads back as what it
   * is — a node that never reported an input count — rather than as one that
   * received nothing. Absent and zero are different facts here, and conflating
   * them would make every historical transform look like it dropped everything.
   */
  rowsIn?: number;
  /** For a transform node: which version of its code ran. */
  transformVersion?: number;
  /**
   * For an {@link WorkflowIfNode}: the branch this run took.
   *
   * **Written once, on the first evaluation, and read back on every replay.**
   * This is the record the durable path replays from rather than re-evaluating:
   * a predicate reads the environment, and an environment is pod-local, so a
   * replay landing on another pod could otherwise take the other branch halfway
   * through a run and load through a shape nobody chose. See
   * `WorkflowRunnerService.runIf`.
   *
   * It is also the answer to "why did nothing load into X", which is the
   * question a branch makes askable and nothing else on a run can answer.
   */
  branch?: WorkflowBranchLabel;
  /** See {@link WORKFLOW_SKIP_REASONS}. Absent means the run stopped short. */
  skippedBecause?: WorkflowSkipReason;
  elapsedMs?: number;
  error?: string;
}

/* ---------------------------------------------------------------------------
 * Workflows: a graph of steps that ends in exactly one commit.
 *
 * **Why "workflow" and not "flow".** `FlowView` in the React package is
 * deliberately *derived* lineage: it reconstructs who fed what from the audit
 * trail, on the argument that the graph is whatever the publishers actually
 * did, which is more truthful than a diagram someone has to remember to update.
 * This is the opposite object — authored by a person, executed as written, and
 * wrong the moment it disagrees with intent rather than with history. Sharing
 * the word would put a screen called "Flow" that infers and a screen called
 * "Flow" that declares next to each other in the same console, and the first
 * question every reader would ask is which one is real.
 *
 * "Workflow" is the word the rest of this ecosystem already uses for authored,
 * ordered, resumable work — `@dudousxd/nestjs-durable` calls its unit a
 * workflow and its parts steps — and that agreement is earned rather than
 * borrowed: when durable is available a catalog workflow *is* compiled into a
 * durable workflow, one step per node. "Pipeline" was the other candidate and
 * is already taken by this file's subject as a whole (`CatalogPipelineStore`
 * holds connectors, transforms and connections), so it would have named both
 * the container and one thing inside it.
 * ------------------------------------------------------------------------- */

/**
 * What a node can be.
 *
 * The first three are exactly the three verbs the existing connector runner
 * already performs in sequence: fetch, transform, publish. The fourth hands a
 * position in the graph to a durable workflow that already exists in the
 * deployment. Nothing here is a kind this service cannot execute, which is the
 * same rule {@link CONNECTOR_KINDS} follows — a kind that exists in the type
 * and throws at run time is worse than one that is absent, because the first
 * looks supported in a palette.
 *
 * The kinds that were considered and rejected, since a small vocabulary is only
 * defensible if the omissions are:
 *
 * - **filter** — *this entry used to be a rejection, and it is worth leaving the
 *   reversal visible rather than editing the history out.* The argument was that
 *   a transform whose code returns a subset already filters, so the kind bought
 *   a second way to drop rows and a second place to look when rows went missing.
 *   That argument is sound about *code* and it is the reason
 *   {@link WorkflowFilterNode} does not take any: what changed is that the
 *   predicate is a **closed structure** rather than a body, and a closed
 *   structure can be read by something other than a JavaScript engine. Only a
 *   declarative predicate can be translated into a `WHERE` and pushed into the
 *   query the source already runs, and that is not a micro-optimisation — a
 *   transform filtering `obj_pribuybuylistdetail` reads all 7,637,391 rows off
 *   disk, over the network, and into JS objects of ~80 properties each before
 *   anything decides they were unwanted. See {@link WorkflowFilterNode} for what
 *   is actually built today (an in-memory, per-batch pass) and for where the
 *   pushdown seam is, which is a promise about a shape rather than a claim about
 *   a measurement.
 * - **branch / split (unconditional)** — already expressible, and still is: a
 *   node with two outbound edges is read by both successors, each of which
 *   filters differently. There is nothing for an *unconditional* split to do.
 *   {@link WorkflowIfNode} is the conditional one, and it earns its kind by
 *   doing something no wiring can express — deciding that one of those
 *   successors, and everything only it feeds, does not run at all.
 * - **merge (unkeyed)** — a node with several inbound edges already receives its
 *   inputs concatenated in edge order (see {@link WorkflowEdge}), so a `merge`
 *   kind would be a box that draws what the wires already say. It would also
 *   have had to carry a strategy field whose values the runner implements one by
 *   one, and an unimplemented strategy in a dropdown is the failure this list
 *   exists to avoid.
 * - **join (keyed)** — *this half used to be refused with the entry above, and
 *   the reversal is left visible rather than edited out*, the way the `filter`
 *   entry leaves its own. The old argument was that a keyed join is ordinary
 *   code inside a transform, which can already see every record. Every word of
 *   that is true and it is exactly the problem: "can already see every record"
 *   is the same sentence as "holds the whole load", and it is why a transform
 *   makes `ConnectorRunnerService` log *"Held all N records in memory"*. A join
 *   does not need both sides held. It needs **one** side held — as a map, keyed
 *   — while the other streams past it, and that asymmetry is a property of the
 *   operation that a function over a batch cannot express and a runner therefore
 *   cannot exploit. {@link WorkflowLookupNode} is the keyed half, built narrow:
 *   one key, named enrichment fields, and a reference side that is bounded and
 *   refused loudly rather than held quietly.
 * - **call a durable *step*** — the sibling of {@link WorkflowCallNode} that
 *   somebody will eventually come looking for, and it cannot be built. A
 *   durable step has no global identity: it is dispatched by a routing name
 *   that a worker subscribes to, and within a run it is addressed by its `seq`
 *   — a position in one workflow's history. There is no "run step X" entry
 *   point on the engine to call, no lifecycle of its own to await, and nothing
 *   to cancel. A workflow is the smallest thing that is addressable from
 *   outside a run, which is why `call` names one and not a step. If a step is
 *   what you want, the thing to call is a one-step workflow wrapping it.
 */
export const WORKFLOW_NODE_KINDS = [
  /** Reads records out of a system. The roots of the graph. */
  'source',
  /** Runs a {@link CatalogTransform} over what it is given. */
  'transform',
  /** Writes into an object type and commits. Exactly one per workflow. */
  'sink',
  /** Hands this position to an existing durable workflow. See {@link WorkflowCallNode}. */
  'call',
  /** Sends the rows down one of its outbound branches. See {@link WorkflowIfNode}. */
  'if',
  /** Drops the rows that fail a declarative test. See {@link WorkflowFilterNode}. */
  'filter',
  /** Renames columns, declaratively. See {@link WorkflowRenameNode}. */
  'rename',
  /** Groups records and summarises each group. See {@link WorkflowAggregateNode}. */
  'aggregate',
  /** Enriches each row from a reference dataset, by key. See {@link WorkflowLookupNode}. */
  'lookup',
] as const;

export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowNodeKind(value: unknown): value is WorkflowNodeKind {
  return WORKFLOW_NODE_KINDS.some((kind) => kind === value);
}

/**
 * The kind that never compiles quietly.
 *
 * Every place that decides something *per kind* ends in a call to this, so a
 * kind added to {@link WORKFLOW_NODE_KINDS} without a branch there is a type
 * error naming the file rather than a graph that saves, validates, draws and
 * then does the wrong thing. This codebase has been bitten by exactly that
 * shape — a `toGraph` branch forgetting a field, a node-kind map missing a kind
 * — and the fix each time was to make the omission impossible rather than to
 * remember harder.
 *
 * It throws as well as failing to compile, because the narrowing that reaches
 * it is over data that arrives as JSON: a node whose `kind` passed
 * {@link isWorkflowNodeKind} in an older build and reaches a newer one is
 * possible, and returning a default for it would be the silent path this exists
 * to close.
 */
export function unreachableNodeKind(node: never, where: string): never {
  // Takes either the node or its kind, because the call sites differ: a
  // narrowing chain over a union hands it the node, while one over the kind
  // string — which is what a boundary reading JSON has before it has a node —
  // hands it the string.
  const kind = typeof node === 'string' ? node : Reflect.get(Object(node), 'kind');
  throw new Error(
    `${where} does not handle a workflow node of kind ${JSON.stringify(kind)}. The kind list and every decision made per kind are meant to move together.`,
  );
}

/**
 * The longest a node id may be, and the alphabet it may use.
 *
 * Constrained rather than free-form for two concrete reasons. A node id becomes
 * the name of a durable step, and durable step names are how a replay finds the
 * checkpoint it already wrote — a step renamed between runs re-executes work
 * that was already done. And staged rows are addressed by a key built from the
 * run id, the node id and the batch number, so a node id containing the
 * separator would let one node read another's rows.
 */
export const WORKFLOW_NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

interface WorkflowNodeBase {
  /** Unique within the workflow. Also the durable step name. */
  id: string;
  /** What a person calls it. Cosmetic: changing it does not bump the version. */
  name: string;
  /**
   * Where the canvas drew it.
   *
   * Persisted even though it changes nothing about execution, because a layout
   * a person arranged and the server then forgot is a canvas that loses work.
   * Excluded from the graph fingerprint for the same reason a rename is: moving
   * a box is not a new version of the graph.
   *
   * A position is in the units {@link WORKFLOW_NODE_WIDTH} is measured in, and
   * anything **generating** one should space it with {@link workflowColumnX} and
   * {@link workflowRowY} rather than by picking a number.
   */
  position?: { x: number; y: number };
}

/**
 * How big a node is on the canvas, and therefore how far apart two of them have
 * to be.
 *
 * ## Why the server owns a number about pixels
 *
 * Because the server *writes positions*. `adoptConnector` lays a connector out
 * as a graph, and anything else that mints a graph without a person drawing it —
 * a promotion, a template, a script — has the same job. A writer that does not
 * know how wide a node is can only guess, and the guess was wrong: adoption used
 * to place columns 220 apart against a node 224 wide, so every adopted graph
 * drew each box overlapping the next by four pixels. Nothing was stacked and
 * nothing was missing, so it read as boxes glued together rather than as a bug,
 * and it survived until somebody opened thirteen of them.
 *
 * The fix is not a bigger number. 220 was not too small, it was **derived from
 * nothing** — it had no relationship to the width it was supposed to clear, so
 * it was only ever correct by luck and would go wrong again the next time the
 * node's styling changed. These constants are the relationship, stated once, in
 * the one package both the writer and the canvas already depend on.
 *
 * ## What pins them to the drawing
 *
 * {@link WORKFLOW_NODE_WIDTH} is not a description of the node — it is the
 * *source of* the node's width. `WorkflowNodeBody` in
 * `@dudousxd/nestjs-catalog-react` sets its own width from this constant rather
 * than from a Tailwind class, so the two cannot drift: changing this changes the
 * box, and there is no second number to forget.
 */
export const WORKFLOW_NODE_WIDTH = 224;

/** How tall a node is. The other half of {@link WORKFLOW_NODE_WIDTH}'s contract. */
export const WORKFLOW_NODE_HEIGHT = 80;

/**
 * Clear space between one column and the next, on top of the node's own width.
 *
 * Wide enough for the edge between two nodes to be read as a line with a
 * direction rather than as a join. This is the part that is taste; the width it
 * is added to is not.
 */
export const WORKFLOW_COLUMN_GAP = 96;

/** Clear space between two nodes sharing a column. */
export const WORKFLOW_ROW_GAP = 32;

/**
 * The x of the nth column, counting from zero.
 *
 * Every generator of a layout goes through this rather than multiplying by a
 * literal, which is what makes "columns never overlap" a property of one
 * function instead of a coincidence repeated at each call site.
 */
export function workflowColumnX(column: number): number {
  return column * (WORKFLOW_NODE_WIDTH + WORKFLOW_COLUMN_GAP);
}

/** The y of the nth row within a column, counting from zero. */
export function workflowRowY(row: number): number {
  return row * (WORKFLOW_NODE_HEIGHT + WORKFLOW_ROW_GAP);
}

/**
 * Reads records out of a system.
 *
 * Carries the same vocabulary a connector does — a kind, an optional named
 * connection, a config, the *name* of an env var holding the credential — and
 * for the same reason {@link CatalogConnection} does: a source and a connector
 * reaching the same system must agree about what they are talking to, and two
 * vocabularies would let them disagree. Credentials stay out of the catalog
 * here exactly as they do everywhere else.
 */
export interface WorkflowSourceNode extends WorkflowNodeBase, ReusableNodeRef {
  kind: 'source';
  /** Named `sourceKind` rather than `kind`, which the union already uses. */
  sourceKind: ConnectorKind;
  connectionId?: string;
  config: Record<string, unknown>;
  secretEnvVar?: string;
  /**
   * Whether this source reads everything or only what changed. Per node,
   * because a graph can perfectly well enrich a full pull against an
   * incrementally-read lookup table.
   */
  mode?: 'full' | 'incremental';
}

/** Runs user code over the rows its inbound edges carry. */
export interface WorkflowTransformNode extends WorkflowNodeBase {
  kind: 'transform';
  /**
   * The transform to run. A reference rather than inline code, so one piece of
   * logic used at three points in a graph is versioned once and fixed once.
   */
  transformId: string;
  /**
   * Which version of that code to run. Absent follows the latest.
   *
   * ## The claim this field exists to make true
   *
   * The line above says a shared transform is "versioned once and fixed once",
   * and until this field there was nothing here to fix it *to*. A transform node
   * named a `transformId` and nothing else, `runTransform` resolved it with
   * `getTransform`, and `getTransform` answers with whatever is in the row
   * today. So editing a transform changed every graph that referenced it, at
   * once, with nothing in anybody else's diff and nothing in their run history
   * to explain the change — the graph's fingerprint does not move (see
   * `workflowGraphHash`, which excludes the transform's version on purpose and
   * still does) so there is not even a new graph version to look at.
   *
   * That was survivable only because almost nothing was shared. It stops being
   * survivable the moment reusable nodes make sharing the point, which is why
   * this landed with them rather than after them.
   *
   * The precedent is {@link WorkflowCallNode.callVersion}, whose docblock makes
   * the same argument about somebody else's workflow: the version is authored,
   * and a run that would have used a different one is refused rather than
   * quietly run. This is that rule pointed at code stored in the same database.
   *
   * ## Why absent is allowed to mean "latest" rather than being backfilled
   *
   * Because that is what every graph already in a deployment means, exactly, and
   * a backfill would be a behaviour change dressed as a migration. Pinning the
   * live version at upgrade time freezes graphs whose authors have been relying
   * on edits reaching them; pinning nothing but *refusing* an unpinned node
   * stops every scheduled load on the deployment. Both are an upgrade that
   * changes what runs, and neither is a decision this package gets to make for
   * somebody. So absent keeps meaning precisely what it has always meant, and
   * the repair is that following is now a **stated** position with a pinned
   * alternative beside it, rather than the only position and an unstated one.
   *
   * What does change is that it is no longer silent: `describeTransformPin`
   * turns either state into a sentence a screen can render, so "this follows
   * whatever that code becomes" is something the author is told rather than
   * something they find out.
   *
   * ## What a pin costs
   *
   * A pinned version is resolved out of `catalog_revision`, which is bounded per
   * subject (`CATALOG_REVISION_LIMIT`). A pin to a version that has been evicted
   * cannot be honoured, and the run fails saying so rather than falling back to
   * the latest — a pin nobody could check is not a pin, which is the sentence
   * `WorkflowRunSteps.checkCall` already stands on.
   */
  transformVersion?: number;
}

/**
 * Writes into an object type and commits.
 *
 * There is exactly one of these per workflow, and that is the load-bearing
 * decision of this whole model rather than a simplification. A workflow writing
 * both `Mvr` and `Subwo` makes "commit" ambiguous — both atomically, or one
 * succeeding while the other fails — which is the distributed-transaction
 * problem, and answering it is not something a catalog should take on to buy a
 * convenience that two workflows already provide. Branching inside the graph
 * stays fully supported; every path simply has to arrive here.
 */
export interface WorkflowSinkNode extends WorkflowNodeBase, ReusableNodeRef {
  kind: 'sink';
  /**
   * Which object type the rows become.
   *
   * Stays on the node even when the node is an instance of a reusable one, and
   * that is the one field a reusable body may **not** move under a graph. See
   * {@link ReusableNodeRef} — the write grants a graph was checked against are
   * checked against this string, so a reusable sink that could repoint it would
   * be a way to write a type the author was never granted.
   */
  targetType: string;
  /**
   * Whether the commit replaces the dataset or merges into it. Exactly the
   * meaning {@link CatalogConnector.mode} has, at the node that actually does
   * the committing.
   */
  mode?: 'full' | 'incremental';
}

/**
 * Hands this position in the graph to a durable workflow that already exists.
 *
 * The node the canvas cannot write the body of: the work happens in a workflow
 * somebody else registered, possibly in another SDK, and this node is the wire
 * from a graph to it. It runs as a **tracked child run** of the catalog's own
 * durable run — `ctx.startChild` then `ctx.child` — so the child has its own
 * lifetime, its own retries and its own history, and the catalog's run is
 * suspended at zero compute while it goes.
 *
 * ## Why the version is stored and not resolved
 *
 * A call names {@link callName} **and** {@link callVersion}, and the pair is
 * part of the graph fingerprint. Storing only the name would mean the person
 * who owns that workflow can change what your load does by registering a new
 * version — a behaviour change in your pipeline with nothing in your diff to
 * point at. So the version is authored, and a run that would have used a
 * different one is refused rather than silently run: see
 * `WorkflowRunSteps.checkCall`, which is where the pin is actually enforced,
 * and which documents exactly how strong the enforcement is.
 *
 * ## What crosses the boundary
 *
 * The same thing that crosses every other boundary here: **handles, never
 * rows.** The child receives a {@link WorkflowCallEnvelope} — the run id, this
 * node's id, and the {@link WorkflowStageRef}s of its inputs — and reads the
 * rows out of the stage store itself if it wants them. A child that produces
 * rows for the graph writes them into the stage store under *this node's* id
 * and returns their shape, which {@link readWorkflowCallOutput} narrows.
 *
 * There is no shared type between a catalog node and an arbitrary durable
 * workflow, and this model does not pretend there is. What it does instead is
 * make the mismatch loud: the envelope is one documented shape, the accepted
 * answers are two documented shapes, and anything else fails the node naming
 * the workflow, the version and the child run id.
 *
 * All of the paragraph above describes the **envelope** mode, which is the
 * default and what every stored call node is. {@link callMode} names the other
 * one: a plain call sends {@link config} verbatim, so a workflow that has never
 * heard of this catalog can be called without being edited — and gives up the
 * ability to hand rows back, because it is told no key to stage them under. See
 * {@link WORKFLOW_CALL_MODES}.
 *
 * ## `config` is not a credential store
 *
 * Named `config` rather than `input` so it travels the same path a source
 * node's config does — sealed under `encryptCredentials`, refused in plaintext
 * without it — because a parameter bag that reaches a worker over a queue is
 * exactly the shape a password ends up in. Prefer naming an env var the callee
 * already reads.
 */
export interface WorkflowCallNode extends WorkflowNodeBase {
  kind: 'call';
  /**
   * The workflow's registered name, on the wire — the string `engine.start`
   * takes. A class reference is unavailable by construction: the point of this
   * node is calling something the catalog does not compile against, including a
   * body that lives in Python.
   */
  callName: string;
  /**
   * The registered **version**, as the durable engine spells it: a string, and
   * `'1'` for anything registered without one.
   *
   * Not to be confused with {@link CatalogWorkflow.version}, which counts edits
   * to *this* graph and is a number. This one identifies somebody else's code.
   */
  callVersion: string;
  /**
   * Parameters the author typed. Where they land depends on
   * {@link WorkflowCallNode.callMode}: under `input` in an envelope call, and as
   * the whole of the child's payload in a plain one.
   */
  config: Record<string, unknown>;
  /**
   * Whether the child is handed a {@link WorkflowCallEnvelope} or the bare
   * {@link config}. See {@link WORKFLOW_CALL_MODES}, which is where the choice
   * is argued.
   *
   * Absent means `'envelope'`, which is what every call node stored before this
   * field existed is and what every one of them has always done. Read it through
   * {@link workflowCallMode} rather than defaulting it a second time — one
   * default, no second copy to drift.
   */
  callMode?: WorkflowCallMode;
}

/**
 * What a {@link WorkflowCallNode} puts on the wire, and the whole of it.
 *
 * ## Why there is a second mode at all
 *
 * The catalog could not call a workflow that does not know about the catalog.
 * A `call` node wraps the author's `config` in a {@link WorkflowCallEnvelope},
 * so a workflow that already exists — one registered years before this package,
 * whose body reads `data["proc"]` — receives `{catalog: {...}, input: {proc:
 * ...}}` and dies on the first key it looks for. The only repair available was
 * to edit the callee, which inverts the dependency exactly the wrong way round:
 * every workflow anybody wanted to call would have to start depending on this
 * package's contract, and a Python workflow registered in another repository
 * would have to be changed to be reachable from a graph.
 *
 * ## Why the nesting is not being loosened instead
 *
 * The envelope nests for one stated reason, which is on {@link
 * WorkflowCallEnvelope}: an author's parameter called `runId` must not be able
 * to shadow the run id. That reason is sound and it is not being weakened. It
 * simply does not reach the plain mode, because a plain call sends **no catalog
 * metadata at all** — there is no `runId`, no `nodeId`, no contract number on
 * the wire, so there is nothing a parameter could shadow. The flat payload is
 * not the envelope with its guard removed; it is a different, smaller promise.
 *
 * ## What the plain mode costs, which is not small
 *
 * No `runId` and no `nodeId` means the callee has no key to stage rows under.
 * Rows travel through the stage store addressed by `(runId, nodeId, batch)` —
 * see {@link WorkflowStageRef} — and a callee that was told neither cannot
 * write where the next node would read. So a plain call **cannot return rows to
 * the graph**, and that is not a convention anybody could follow more carefully:
 * it is arithmetic. `validateWorkflow` refuses a plain call with an outbound
 * edge for exactly this reason (`call-plain-has-output`), and its return value
 * is not read as a row count — see {@link readWorkflowCallOutput} for the shape
 * that is deliberately *not* consulted on this path.
 *
 * A plain call is therefore for its **effect**: run the thing, and let something
 * else in the graph produce what gets committed.
 *
 * ## Why a mode on the node rather than a second node kind or a boolean
 *
 * A boolean is the shape {@link WORKFLOW_PREDICATE_KINDS} argues against one
 * level down, and for the reason it gives: a `plain?: boolean` beside a future
 * third wire format is two optional flags whose combinations nobody defined, and
 * every reader invents its own rule for which wins. A closed list with an
 * exhaustiveness guard ({@link unreachableCallMode}) makes a third format a
 * compile error naming the files that have to answer for it.
 *
 * A second node *kind* was the other candidate and it is too big. The kind list
 * is deliberately small and every entry earns it by doing something no wiring
 * can express (see {@link WORKFLOW_NODE_KINDS}). A plain call does the same
 * thing a call does at the level the graph reasons about — it hands this
 * position to a workflow somebody else registered, pinned by name and version.
 * What differs is the payload. Splitting the kind would duplicate `callName`,
 * `callVersion`, `config`, the pin check, the picker, the plan entry and the
 * canvas node for a difference of one field, and every place that today writes
 * `node.kind === 'call'` would have to remember to write both — which is the
 * hand-maintained list going quiet that {@link NODE_KIND_IS_REUSABLE} exists to
 * stop.
 */
export const WORKFLOW_CALL_MODES = [
  /**
   * The child is handed a {@link WorkflowCallEnvelope}: the catalog's metadata
   * under `catalog`, the author's parameters under `input`. The callee can stage
   * rows back for the graph, and it has to have been written for this catalog.
   */
  'envelope',
  /**
   * The child is handed {@link WorkflowCallNode.config} verbatim, with nothing
   * added and nothing wrapped. The callee needs to know nothing about the
   * catalog — and cannot return rows to it.
   */
  'plain',
] as const;

export type WorkflowCallMode = (typeof WORKFLOW_CALL_MODES)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowCallMode(value: unknown): value is WorkflowCallMode {
  return WORKFLOW_CALL_MODES.some((mode) => mode === value);
}

/**
 * {@link unreachableNodeKind}, one level down, and for the identical reason.
 *
 * Every branch over {@link WorkflowCallMode} ends here, so a third wire format
 * added to the list without a rule for building its payload, hashing it,
 * validating it or reading its answer is a type error naming the file. It throws
 * as well, because a mode arrives as JSON out of a column and a build older than
 * the data is a thing that happens.
 */
export function unreachableCallMode(mode: never, where: string): never {
  throw new Error(
    `${where} has no rule for the call mode ${JSON.stringify(mode)}. It was added to WORKFLOW_CALL_MODES without teaching this code what to put on the wire for it, and guessing would send a workflow a payload nobody authored.`,
  );
}

/**
 * The mode this call node runs in, with the default applied once.
 *
 * Absent means `'envelope'` — that is what every node stored before the field
 * existed is, and reading it as anything else would silently change what a
 * deployment's graphs already do. One function so that the store, the runner,
 * the hash and the canvas cannot each carry their own `?? 'envelope'` and have
 * one of them drift.
 */
export function workflowCallMode(node: WorkflowCallNode): WorkflowCallMode {
  return node.callMode ?? 'envelope';
}

/**
 * The kinds of test an {@link WorkflowIfNode} can make.
 *
 * A second predicate shape was always going to arrive — the note on
 * {@link WorkflowIfNode} says so about `code` — and the shape it arrives into is
 * the decision worth arguing about, because the alternative was to keep both
 * tests' fields flat on the node and mark them optional. That version types a
 * gate as "an env var, maybe, and a threshold, maybe": a node carrying both is
 * representable, a node carrying neither is representable, and every reader has
 * to invent its own rule for which one wins. It is the same mistake the note on
 * {@link WorkflowNode} refuses for node kinds, one level down.
 *
 * So the predicate is a union with a discriminant of its own, and every decision
 * made per predicate kind ends in {@link unreachablePredicateKind} — a third
 * shape is then a build failure listing the files that have to answer for it,
 * rather than a gate that saves, draws, and quietly always takes the `else`.
 */
export const WORKFLOW_PREDICATE_KINDS = [
  /** Reads a variable where the load runs. See {@link WorkflowEnvPredicate}. */
  'env',
  /** Counts the rows handed to the gate. See {@link WorkflowRowCountPredicate}. */
  'rowCount',
] as const;

export type WorkflowPredicateKind = (typeof WORKFLOW_PREDICATE_KINDS)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowPredicateKind(value: unknown): value is WorkflowPredicateKind {
  return WORKFLOW_PREDICATE_KINDS.some((kind) => kind === value);
}

/**
 * {@link unreachableNodeKind}, one level down, and for the identical reason.
 *
 * Every branch over {@link WorkflowIfPredicate} ends here, so a predicate kind
 * added to the list without a rule for hashing it, validating it or evaluating
 * it is a type error naming the file — not a graph that runs and decides
 * something nobody authored. It throws as well, because predicates arrive as
 * JSON out of a column and a build older than the data is a thing that happens.
 */
export function unreachablePredicateKind(predicate: never, where: string): never {
  const kind = typeof predicate === 'string' ? predicate : Reflect.get(Object(predicate), 'kind');
  throw new Error(
    `${where} does not handle an if-node predicate of kind ${JSON.stringify(kind)}. The predicate kinds and every decision made per kind are meant to move together.`,
  );
}

/**
 * Tests a variable on the machine that runs the load.
 *
 * The original predicate, and the one the node was built for: a deployment that
 * has a ClickHouse has its URL and one that does not has nothing. It names the
 * variable and never its value — see the note on {@link WorkflowIfNode} for why
 * that is a safety property rather than a convenience.
 */
export interface WorkflowEnvPredicate {
  kind: 'env';
  /**
   * The name of the environment variable to read on the machine that runs the
   * node. **The name, never the value** — nothing about a credential is stored
   * in a catalog.
   */
  envVar: string;
  /**
   * What it has to equal for the `then` branch to be taken.
   *
   * Absent means "is it set to anything non-empty", which is the ClickHouse
   * case: a deployment that has one has the URL, a deployment that does not has
   * nothing. Present means an exact string comparison, which is the
   * `DEPLOY_ENV = local` case.
   */
  equals?: string;
}

/**
 * Tests how many rows reached the gate.
 *
 * ## The case
 *
 * "Only run the sink if the source returned anything." A nightly export that
 * comes back empty because the upstream system is mid-maintenance is not a
 * failure — nothing is broken, there is simply nothing to load — but committing
 * it repoints the live view of a type at an empty snapshot, and the run reports
 * success while doing it. A gate in front of the sink turns that into a skip,
 * and a skipped node is never executed, so nothing commits. That is the same
 * guarantee the `else` branch already gives, pointed at the case that actually
 * happens.
 *
 * ## Which rows
 *
 * The ones on the single inbound edge. `validateWorkflow` refuses a gate with
 * more than one (`if-needs-one-input`) and refuses one with none as unreachable,
 * so "how many rows" has exactly one answer — and it is the count on the very
 * {@link WorkflowStageRef} the gate hands on, so the number tested and the rows
 * carried cannot disagree.
 *
 * ## Where the number comes from, which is the replay argument
 *
 * `WorkflowStageRef.rowCount`, off {@link WorkflowNodeStepInput.inputs}, which
 * is part of the step's checkpointed input and was itself produced by an
 * upstream step's checkpointed output. Nothing counts rows at evaluation time
 * and nothing reads the stage store: a resumed run on another pod sees the same
 * number the first attempt saw, and the branch it produced is read back off
 * {@link WorkflowNodeStepOutput.branch} anyway.
 *
 * ## Why a threshold and not "greater than zero"
 *
 * `atLeast: 1` *is* "did anything arrive", so the common case costs nothing to
 * express — and "a full export is never under ten thousand rows, so treat a
 * hundred as a broken upstream rather than as data" is the next thing anybody
 * asks for, and it would otherwise need a second predicate kind for one integer.
 *
 * One comparison and one direction, deliberately. `atMost`, `equals` and a
 * chosen operator were all considered and are all the same mistake the node's
 * own `negate` flag would have been: the inverse test is already expressible by
 * swapping which successor is on `then` and which is on `else`, and two ways to
 * say one thing is two places to look when a load takes the branch nobody
 * expected.
 */
export interface WorkflowRowCountPredicate {
  kind: 'rowCount';
  /**
   * How many rows have to reach the gate for the `then` branch to be taken.
   *
   * A whole number of at least one, and `validateWorkflow` says so. Zero is
   * refused rather than treated as "always" because it is a gate that can only
   * ever answer one way — the `else` subtree would never run on any deployment,
   * which is the silent half-graph this node's whole design is arranged against.
   */
  atLeast: number;
}

/**
 * What an `if` node tests. See {@link WORKFLOW_PREDICATE_KINDS}.
 */
export type WorkflowIfPredicate = WorkflowEnvPredicate | WorkflowRowCountPredicate;

/**
 * Narrow a stored predicate, for the same reason {@link isWorkflowNode} narrows
 * a stored node: it arrives as JSON out of a column, and a gate read back
 * without its test is a gate that has to invent one.
 *
 * A row count that is not a whole number — `NaN` from a JSON round trip of an
 * unparsed field, an `Infinity` that serialised as `null` — is refused rather
 * than kept, because every comparison against it is false and the symptom is a
 * `then` branch that silently never runs again.
 */
export function isWorkflowIfPredicate(value: unknown): value is WorkflowIfPredicate {
  if (typeof value !== 'object' || value === null) return false;
  const kind = Reflect.get(value, 'kind');
  if (!isWorkflowPredicateKind(kind)) return false;
  if (kind === 'env') {
    // The variable name is required and its expected value is not, exactly as
    // the type says: an absent `equals` is the "is it set at all" test, so a
    // stored predicate without one is complete rather than half-narrowed.
    const equals = Reflect.get(value, 'equals');
    return (
      typeof Reflect.get(value, 'envVar') === 'string' &&
      (equals === undefined || typeof equals === 'string')
    );
  }
  if (kind === 'rowCount') {
    const atLeast = Reflect.get(value, 'atLeast');
    return typeof atLeast === 'number' && Number.isInteger(atLeast) && atLeast >= 0;
  }
  return isWorkflowPredicateKindUnhandled(kind);
}

/** The narrowing counterpart of {@link unreachablePredicateKind}. */
function isWorkflowPredicateKindUnhandled(kind: never): false {
  void kind;
  return false;
}

/**
 * Sends the rows down one of its two outbound branches, and skips the other.
 *
 * The node the maintainer asked for, and the reason it is a node rather than a
 * flag on an edge: a deployment that has a ClickHouse and a deployment that does
 * not are the *same graph*, and the difference between them is one decision made
 * at run time. Modelling it as two workflows means two things to keep in step;
 * modelling it as an edge flag means the decision has nowhere to be recorded and
 * nothing on the canvas to open.
 *
 * ## What it does to the rows: nothing
 *
 * An `if` is a gate, not a stage. It passes its input through untouched — its
 * output ref *is* its input's ref — so a branch costs no copy of the dataset and
 * no second write into the stage store. That is also why it takes **exactly one
 * inbound edge**: a node hands its successors one {@link WorkflowStageRef}, so a
 * gate fed by two inputs could only either copy the rows to merge them (paying
 * for the whole dataset to make a decision that reads none of it) or silently
 * drop one. Merging is what a transform is for; put one in front.
 *
 * That holds for {@link WorkflowRowCountPredicate} too, which is the one
 * predicate that sounds like it reads the data and does not: the count it tests
 * is the number already written on the {@link WorkflowStageRef} it was handed,
 * so a gate still touches no rows — and with one inbound edge there is exactly
 * one count for "how many rows" to mean.
 *
 * ## The predicate is declarative, and that is the safety property
 *
 * It is one of {@link WORKFLOW_PREDICATE_KINDS} — a variable's name, or a count
 * off a checkpoint — and never a value and never code. Three reasons, in order
 * of how much they cost to get wrong:
 *
 * 1. **Replay.** The durable engine replays a run, possibly on another pod. A
 *    predicate is by definition the thing whose answer decides which half of the
 *    graph exists, so an answer that can differ between the run and its replay
 *    is a run that loads through a shape nobody chose — and it would show up as
 *    a non-determinism error two nodes later, naming neither the branch nor the
 *    variable. The outcome is therefore recorded on first evaluation
 *    ({@link WorkflowNodeOutcome.branch}) and read back afterwards, and the
 *    declarative form is what keeps that record small enough to be a checkpoint.
 *    Both predicate kinds are answerable from what a step was handed:
 *    {@link WorkflowRowCountPredicate} reads a number that arrived on the step's
 *    own checkpointed input rather than counting anything.
 * 2. **A predicate is not a place for a secret.** A name is stored; a value
 *    never is. This is the same rule {@link WorkflowSourceNode.secretEnvVar}
 *    follows and for the same reason.
 * 3. **Code would need a context to read, and this node does not own it.** What
 *    code-bearing nodes may see — allow-listed variables, a `catalog` object —
 *    is a question being answered elsewhere. A `code` predicate is additive the
 *    day it lands: it becomes another member of {@link WorkflowIfPredicate}, and
 *    everything that reads a branch reads it off the recorded outcome exactly as
 *    it does now.
 *
 * To invert the test, swap which successor is on `then` and which is on `else`.
 * There is deliberately no `negate` flag: two ways to say one thing is two
 * places to look when a load takes the branch you did not expect.
 */
export interface WorkflowIfNode extends WorkflowNodeBase {
  kind: 'if';
  /**
   * What it tests. A union rather than a field per test — see
   * {@link WORKFLOW_PREDICATE_KINDS} for why that is the whole point.
   */
  predicate: WorkflowIfPredicate;
}

/* ---------------------------------------------------------------------------
 * The filter node, and the predicate language it drops rows by.
 * ------------------------------------------------------------------------- */

/**
 * The shapes a {@link WorkflowFilterPredicate} can take.
 *
 * Two leaf kinds plus a presence test plus two ways to combine them, and the
 * list is closed for the same reason {@link WORKFLOW_PREDICATE_KINDS} is: every
 * decision made per kind ends in {@link unreachableFilterPredicateKind}, so a
 * sixth shape is a build failure naming the files that owe it an answer rather
 * than a filter that saves, draws, and quietly keeps everything.
 *
 * **There is deliberately no `not`.** Every leaf carries its own inverse
 * ({@link WORKFLOW_FILTER_OPERATORS} pairs each operator with one, `oneOf` has
 * `notIn`, `present` has `isNotNull`) and `all`/`any` are duals, so De Morgan
 * already writes any negation with the kinds here. A `not` node would be a
 * second spelling of every predicate — two shapes to read when a load comes out
 * short, and a UI with a checkbox nobody agrees on the placement of. The one
 * case it does not cover is stated on {@link workflowFilterMatches}: a value the
 * test cannot compare fails *both* a form and its inverse, on purpose.
 *
 * **There is deliberately no free-form expression and no code.** That is the
 * whole argument for the node existing — see {@link WorkflowFilterNode}.
 */
export const WORKFLOW_FILTER_PREDICATE_KINDS = [
  /** One column against one value. See {@link WorkflowFilterComparison}. */
  'compare',
  /** One column against a list. See {@link WorkflowFilterOneOf}. */
  'oneOf',
  /** Whether a column has a value at all. See {@link WorkflowFilterPresence}. */
  'present',
  /** Every child holds. See {@link WorkflowFilterGroup}. */
  'all',
  /** At least one child holds. See {@link WorkflowFilterGroup}. */
  'any',
] as const;

export type WorkflowFilterPredicateKind = (typeof WORKFLOW_FILTER_PREDICATE_KINDS)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowFilterPredicateKind(
  value: unknown,
): value is WorkflowFilterPredicateKind {
  return WORKFLOW_FILTER_PREDICATE_KINDS.some((kind) => kind === value);
}

/**
 * {@link unreachablePredicateKind}, for the filter language, and for the
 * identical reason.
 *
 * It throws as well as failing to compile: a predicate arrives as JSON out of a
 * column, so a graph saved by a newer build and read by an older one is a thing
 * that happens, and returning a default for a shape this build has no rule for
 * would mean silently keeping — or silently dropping — every row.
 */
export function unreachableFilterPredicateKind(predicate: never, where: string): never {
  const kind = typeof predicate === 'string' ? predicate : Reflect.get(Object(predicate), 'kind');
  throw new Error(
    `${where} does not handle a filter predicate of kind ${JSON.stringify(kind)}. The predicate kinds and every decision made per kind are meant to move together.`,
  );
}

/**
 * What a {@link WorkflowFilterComparison} does with its column and its value.
 *
 * Ten, in five inverse pairs, and the pairing is the reason there is no `not`
 * kind. Each one has an obvious single-expression form in both dialects this
 * repository speaks, which is not a coincidence — it is the constraint the list
 * was chosen under, so that the day a predicate is pushed into a source query
 * the translation is a `switch` and not a design.
 *
 * The omissions, since a closed list is only defensible if they are:
 *
 * - **`between`** — `all` of a `greaterThanOrEqual` and a `lessThanOrEqual`, in
 *   one more click and with no second shape to validate, hash and translate.
 * - **`endsWith`** — asked for far less than the other two, and unlike them it
 *   has no index that could ever serve it in either dialect, so offering it in a
 *   palette would advertise something that is a full scan by construction.
 *   `contains` covers it at the same cost.
 * - **regular expressions** — the dialects disagree about the syntax, the
 *   engines disagree about the semantics, and a predicate whose meaning depends
 *   on which database answered it is a predicate that cannot be pushed down
 *   without changing what the load returns. That is the one property this list
 *   exists to hold.
 * - **case-insensitive variants** — collation is a property of the column in
 *   both dialects, so a `equalsIgnoreCase` evaluated in memory and the same
 *   predicate evaluated in a `WHERE` would legitimately disagree. Normalise in a
 *   transform, where the disagreement is visible.
 */
export const WORKFLOW_FILTER_OPERATORS = [
  'equals',
  'notEquals',
  'greaterThan',
  'lessThanOrEqual',
  'greaterThanOrEqual',
  'lessThan',
  'contains',
  'notContains',
  'startsWith',
  'notStartsWith',
] as const;

export type WorkflowFilterOperator = (typeof WORKFLOW_FILTER_OPERATORS)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowFilterOperator(value: unknown): value is WorkflowFilterOperator {
  return WORKFLOW_FILTER_OPERATORS.some((operator) => operator === value);
}

/**
 * {@link unreachableFilterPredicateKind}, one level further down.
 *
 * An operator added to the list without a rule for evaluating it, describing it
 * or hashing it is a type error naming the file — not a comparison that silently
 * answers false for every row, which is a filter that drops the whole dataset
 * and reports success.
 */
export function unreachableFilterOperator(operator: never, where: string): never {
  throw new Error(
    `${where} does not handle the filter operator ${JSON.stringify(operator)}. The operator list and every decision made per operator are meant to move together.`,
  );
}

/**
 * What a predicate may be compared against.
 *
 * Three scalars and nothing else. No `null` — {@link WorkflowFilterPresence} is
 * how absence is tested, and folding it in here would make `equals: null` and
 * `isNull` two spellings of one question with different answers under the
 * three-valued logic on {@link workflowFilterMatches}. No object and no array —
 * an array is {@link WorkflowFilterOneOf.values}, and an object compared with
 * `===` never matches anything a source produced.
 *
 * **Dates are strings.** A source hands back whatever its driver decoded, and a
 * catalog that tried to parse dates here would have to pick a format, get it
 * wrong for one dialect, and produce a comparison that silently ordered rows
 * differently from the `WHERE` this predicate is meant to become. ISO-8601
 * strings sort correctly under `<` and under every SQL collation, which is why
 * `boundStatement` already compares watermarks as text.
 */
export type WorkflowFilterValue = string | number | boolean;

/** Whether a stored value is one this language can compare against. */
export function isWorkflowFilterValue(value: unknown): value is WorkflowFilterValue {
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  // `NaN` and the infinities are refused rather than kept: every comparison
  // against `NaN` is false, so a predicate holding one is a filter that drops
  // every row while looking perfectly well configured, and `Infinity` does not
  // survive a JSON round trip at all — it comes back as `null`.
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * The column names a predicate may name.
 *
 * **The same pattern `boundStatement` requires of a watermark column**, and that
 * is the point rather than a coincidence: an identifier cannot be bound by any
 * driver, so pushing a predicate into a query means quoting the column into the
 * SQL, and a name carrying a quote, a dot or a space is refused rather than
 * escaped. Requiring it *now*, while the predicate is only ever evaluated in
 * memory, is what stops a graph being authored today that could never be pushed
 * down tomorrow.
 *
 * The cost, and it is real: a source whose column is called `Part Number` cannot
 * be filtered directly. Rename it in a transform first — which is a node that
 * already exists and whose output is a column this can name.
 */
export const WORKFLOW_FILTER_COLUMN_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/**
 * How deep `all`/`any` may nest.
 *
 * A bound rather than a trust, because a predicate arrives as JSON out of a
 * column and every function that walks one is recursive: a graph carrying a
 * thousand-deep tree would be a stack overflow inside a durable step rather than
 * a refusal naming the node. Six is past anything a person builds in a form and
 * far short of anything that costs a frame to walk.
 */
export const WORKFLOW_FILTER_MAX_DEPTH = 6;

/**
 * How many values one {@link WorkflowFilterOneOf} may list.
 *
 * Bounded because the list travels in the graph, into the graph fingerprint, and
 * eventually into an `IN (...)` — and past a few hundred entries all three of
 * those stop being reasonable and the thing being expressed is a join against
 * another dataset rather than a filter. Wire that dataset in as a second source
 * and join it in a transform, which is the node that can.
 */
export const WORKFLOW_FILTER_MAX_VALUES = 500;

/** One column against one value. The leaf almost every filter is made of. */
export interface WorkflowFilterComparison {
  kind: 'compare';
  /** A bare column name. See {@link WORKFLOW_FILTER_COLUMN_PATTERN}. */
  column: string;
  operator: WorkflowFilterOperator;
  value: WorkflowFilterValue;
}

/**
 * One column against a list of values.
 *
 * Its own kind rather than an `equals` whose value is allowed to be an array,
 * because that shape makes `value` mean two things and every reader has to test
 * which — the flat-optional-fields mistake {@link WORKFLOW_PREDICATE_KINDS}
 * argues against, one level down again. It also has no honest single spelling in
 * SQL as a comparison: `IN (…)` takes a parenthesised list and one bound
 * parameter per entry.
 */
export interface WorkflowFilterOneOf {
  kind: 'oneOf';
  column: string;
  /** `notIn` rather than a `negated` flag, so the two read alike in a palette. */
  operator: 'in' | 'notIn';
  /** At most {@link WORKFLOW_FILTER_MAX_VALUES}, and never empty. */
  values: WorkflowFilterValue[];
}

/**
 * Whether a column has a value at all.
 *
 * The one test the other two cannot express, and the reason they cannot is the
 * three-valued logic on {@link workflowFilterMatches}: every `compare` and every
 * `oneOf` is false when the column is null, *including the inverses*, exactly as
 * a `WHERE` would answer. So "the ones with no delivery date" has to be its own
 * shape or it would be unaskable.
 */
export interface WorkflowFilterPresence {
  kind: 'present';
  column: string;
  operator: 'isNull' | 'isNotNull';
}

/**
 * What `all` and `any` share, which is everything except the word.
 *
 * **An empty group is refused**, by `validateWorkflow`, by
 * {@link isWorkflowFilterPredicate} and at the HTTP boundary. It is not a
 * pedantic refusal: `all` of nothing is vacuously true, so it keeps every row
 * and the filter does nothing; `any` of nothing is vacuously false, so it drops
 * every row and the load comes out empty. Both are silent, both are reached by
 * deleting the last condition in a form, and they are opposite catastrophes.
 */
interface WorkflowFilterGroupBase {
  /** Never empty. Nested no deeper than {@link WORKFLOW_FILTER_MAX_DEPTH}. */
  children: WorkflowFilterPredicate[];
}

/**
 * Every child holds.
 *
 * Two interfaces rather than one carrying `kind: 'all' | 'any'`, which was
 * written first and does not work: TypeScript will not remove a union member
 * from the union when its discriminant is itself a union of literals and the two
 * are tested separately, so `unreachableFilterPredicateKind` at the end of every
 * `switch`-by-`if` chain stopped compiling — which is to say the exhaustiveness
 * this whole file is arranged around was silently unavailable for these two
 * kinds. Two declarations over a shared base costs one line and buys the
 * property back.
 */
export interface WorkflowFilterAll extends WorkflowFilterGroupBase {
  kind: 'all';
}

/** At least one child holds. Two declarations, for the reason on {@link WorkflowFilterAll}. */
export interface WorkflowFilterAny extends WorkflowFilterGroupBase {
  kind: 'any';
}

export type WorkflowFilterGroup = WorkflowFilterAll | WorkflowFilterAny;

/** What a filter node tests. See {@link WORKFLOW_FILTER_PREDICATE_KINDS}. */
export type WorkflowFilterPredicate =
  | WorkflowFilterComparison
  | WorkflowFilterOneOf
  | WorkflowFilterPresence
  | WorkflowFilterAll
  | WorkflowFilterAny;

/**
 * Narrow a stored filter predicate, refusing rather than repairing.
 *
 * The same contract {@link isWorkflowIfPredicate} has and for a sharper version
 * of the same reason: a gate read back without its test picks a branch nobody
 * authored, and a *filter* read back without its test decides which rows exist.
 * Repairing a broken predicate — dropping an unreadable child out of an `all`,
 * say — would silently widen or narrow what a load publishes, which is precisely
 * the failure the node is built to make visible.
 *
 * Depth is carried rather than tracked globally so that the bound is on the
 * *tree*, not on how many predicates have been checked: two sibling branches
 * five deep are fine, and one branch seven deep is not.
 */
export function isWorkflowFilterPredicate(
  value: unknown,
  depth = 0,
): value is WorkflowFilterPredicate {
  if (depth > WORKFLOW_FILTER_MAX_DEPTH) return false;
  if (typeof value !== 'object' || value === null) return false;
  const kind = Reflect.get(value, 'kind');
  if (!isWorkflowFilterPredicateKind(kind)) return false;

  if (kind === 'all' || kind === 'any') {
    const children = Reflect.get(value, 'children');
    if (!Array.isArray(children) || children.length === 0) return false;
    return children.every((child) => isWorkflowFilterPredicate(child, depth + 1));
  }

  const column = Reflect.get(value, 'column');
  if (typeof column !== 'string' || !WORKFLOW_FILTER_COLUMN_PATTERN.test(column)) return false;
  return isFilterLeaf(value, kind);
}

/**
 * The half of {@link isWorkflowFilterPredicate} that is about one condition.
 *
 * Split off because the two halves have nothing to do with each other: above is
 * a tree walk with a depth bound, and this is three shapes checked field by
 * field. Reached only with the column already accepted, which is why it does not
 * check one.
 */
function isFilterLeaf(
  value: object,
  kind: Exclude<WorkflowFilterPredicateKind, 'all' | 'any'>,
): boolean {
  const operator = Reflect.get(value, 'operator');
  if (kind === 'present') {
    return operator === 'isNull' || operator === 'isNotNull';
  }
  if (kind === 'oneOf') {
    const values = Reflect.get(value, 'values');
    if (operator !== 'in' && operator !== 'notIn') return false;
    return (
      Array.isArray(values) &&
      values.length > 0 &&
      values.length <= WORKFLOW_FILTER_MAX_VALUES &&
      values.every((entry) => isWorkflowFilterValue(entry))
    );
  }
  if (kind === 'compare') {
    return isWorkflowFilterOperator(operator) && isWorkflowFilterValue(Reflect.get(value, 'value'));
  }
  return isWorkflowFilterPredicateKindUnhandled(kind);
}

/** The narrowing counterpart of {@link unreachableFilterPredicateKind}. */
function isWorkflowFilterPredicateKindUnhandled(kind: never): false {
  void kind;
  return false;
}

/**
 * Whether one row passes a predicate.
 *
 * Pure, allocation-free on the common path, and in core rather than in the
 * runner so that the console can describe — and one day preview — exactly what
 * the load will do, from the same function that does it. It is called once per
 * row, so everything about it is arranged to be cheap: no closures built per
 * row, no array built per row, and `note` is optional so a caller that does not
 * want the diagnostics pays nothing for them.
 *
 * ## Null is unknown, and unknown does not pass
 *
 * A column that is `null`, `undefined`, or simply absent from the row fails
 * **every** `compare` and **every** `oneOf`, *including the negative forms*.
 * `status notEquals "CLOSED"` does not pass a row with no status.
 *
 * That is SQL's three-valued logic rather than JavaScript's, and it is chosen
 * deliberately over the more intuitive JS answer for one reason: this predicate
 * is meant to become a `WHERE`, and the day it does, the database will answer
 * this way. A filter that kept those rows in memory and dropped them once pushed
 * down would be a performance change that quietly altered what a type contains —
 * which is the one thing a pushdown must never be able to do. {@link
 * WorkflowFilterPresence} is how absence is tested on purpose.
 *
 * ## A value it cannot compare fails both a test and its inverse
 *
 * `qty greaterThan 10` against a `qty` holding `"n/a"` is not false because the
 * string is small; there is no ordering between a string and a number that any
 * two systems would agree on. Rather than invent one, the leaf answers false and
 * calls `note` with the column, and the runner turns those counts into a line on
 * the run: *"12,431 rows held a value in `qty` the test could not compare."*
 *
 * A row nothing can judge is therefore dropped rather than kept. That is the
 * direction with a backstop — the sink's row-count bound sees the shrink, and a
 * full sink refuses to commit nothing at all — whereas keeping unjudged rows
 * would publish them into the type with nothing anywhere to notice.
 */
export function workflowFilterMatches(
  predicate: WorkflowFilterPredicate,
  row: Record<string, unknown>,
  note?: (column: string) => void,
): boolean {
  if (predicate.kind === 'all' || predicate.kind === 'any') {
    // One loop for both, because they differ only in which answer is decisive:
    // an `all` stops at the first false and an `any` stops at the first true.
    //
    // **Short-circuiting is why `note` may under-count**, and that is the right
    // trade rather than an accident: an `any` that matched on its first child
    // never looks at the second, so a value it could not have compared there is
    // not reported. Evaluating every child to make the diagnostics complete
    // would run every comparison against every row for a count nobody acts on
    // per row — and this function is called seven million times.
    const decisive = predicate.kind === 'any';
    for (const child of predicate.children) {
      if (workflowFilterMatches(child, row, note) === decisive) return decisive;
    }
    return !decisive;
  }
  return matchFilterLeaf(predicate, row, note);
}

/** One condition against one row. Split from the recursion above, which is all it is. */
function matchFilterLeaf(
  predicate: WorkflowFilterComparison | WorkflowFilterOneOf | WorkflowFilterPresence,
  row: Record<string, unknown>,
  note: ((column: string) => void) | undefined,
): boolean {
  // `Object.hasOwn` rather than a bare index, because `row` is somebody else's
  // record and a column named `constructor` would otherwise reach up the
  // prototype chain and compare against a function.
  const held = Object.hasOwn(row, predicate.column)
    ? Reflect.get(row, predicate.column)
    : undefined;

  if (predicate.kind === 'present') {
    const missing = held === null || held === undefined;
    return predicate.operator === 'isNull' ? missing : !missing;
  }
  // Three-valued logic — see the docblock above. Not noted, because an absent
  // value is an ordinary fact about data rather than a predicate that does not
  // fit it.
  if (held === null || held === undefined) return false;
  if (predicate.kind === 'oneOf') return matchFilterList(predicate, held, note);
  if (predicate.kind === 'compare') return compareFilterValue(predicate, held, note);
  return unreachableFilterPredicateKind(predicate, 'workflowFilterMatches');
}

/** One `IN`/`NOT IN`, over a value already known to be present. */
function matchFilterList(
  predicate: WorkflowFilterOneOf,
  held: unknown,
  note: ((column: string) => void) | undefined,
): boolean {
  if (!isWorkflowFilterValue(held)) {
    note?.(predicate.column);
    return false;
  }
  const found = predicate.values.includes(held);
  return predicate.operator === 'in' ? found : !found;
}

/**
 * One leaf comparison, with the type rules written out once.
 *
 * Split from {@link workflowFilterMatches} so the recursion above stays readable
 * and so the ten operators are answered in one place that ends in
 * {@link unreachableFilterOperator}.
 */
function compareFilterValue(
  predicate: WorkflowFilterComparison,
  held: unknown,
  note: ((column: string) => void) | undefined,
): boolean {
  const operator = predicate.operator;
  const wanted = predicate.value;

  if (operator === 'equals' || operator === 'notEquals') {
    // Same type or nothing. `"5" === 5` is false in JavaScript and `'5' = 5` is
    // *true* in MySQL, so a cross-type equality is precisely a comparison whose
    // answer would change under pushdown — reported rather than picked.
    if (typeof held !== typeof wanted) {
      note?.(predicate.column);
      return false;
    }
    return operator === 'equals' ? held === wanted : held !== wanted;
  }

  if (
    operator === 'greaterThan' ||
    operator === 'greaterThanOrEqual' ||
    operator === 'lessThan' ||
    operator === 'lessThanOrEqual'
  ) {
    // Ordered types only, and both sides the same one. Booleans are excluded on
    // purpose: `true > false` is an answer JavaScript will give and no reader of
    // a filter ever meant to ask for.
    const ordered =
      (typeof held === 'number' && typeof wanted === 'number') ||
      (typeof held === 'string' && typeof wanted === 'string');
    if (!ordered) {
      note?.(predicate.column);
      return false;
    }
    return orderedHolds(operator, held, wanted);
  }

  // The four string tests. A non-string on either side is not coerced: coercing
  // would make `contains` match the digits of a number, which is a full scan
  // producing rows nobody asked for rather than a comparison.
  if (typeof held !== 'string' || typeof wanted !== 'string') {
    note?.(predicate.column);
    return false;
  }
  return textHolds(operator, held, wanted);
}

/**
 * The four string tests, over two values already known to be strings.
 *
 * Split out for the same reason {@link orderedHolds} is: the type rule and the
 * comparison are separate concerns, and keeping them in one function put a
 * chain of ten operators and three type rules into one place the linter would
 * not hold in one head — which is a fair description of how a comparison ends up
 * silently answering the wrong way.
 */
function textHolds(
  operator: 'contains' | 'notContains' | 'startsWith' | 'notStartsWith',
  held: string,
  wanted: string,
): boolean {
  if (operator === 'contains') return held.includes(wanted);
  if (operator === 'notContains') return !held.includes(wanted);
  if (operator === 'startsWith') return held.startsWith(wanted);
  if (operator === 'notStartsWith') return !held.startsWith(wanted);
  return unreachableFilterOperator(operator, 'workflowFilterMatches');
}

/**
 * The four orderings, over two values already known to be the same ordered type.
 *
 * Its own function so the type check above and the comparison here are separate
 * concerns rather than one branch doing both. Generic over the pair so that
 * `held` and `wanted` are compared as the *same* type — the signature is what
 * stops a future edit passing a string and a number to `>`, which is the exact
 * silent coercion the caller went to trouble to rule out.
 */
function orderedHolds<T extends number | string>(
  operator: 'greaterThan' | 'greaterThanOrEqual' | 'lessThan' | 'lessThanOrEqual',
  held: T,
  wanted: T,
): boolean {
  if (operator === 'greaterThan') return held > wanted;
  if (operator === 'greaterThanOrEqual') return held >= wanted;
  if (operator === 'lessThan') return held < wanted;
  return held <= wanted;
}

/**
 * Drops the rows that fail a declarative test, and reports how many.
 *
 * ## Why this is a node and not a transform that returns a subset
 *
 * A transform can already filter, so the kind has to earn itself. Three reasons,
 * in increasing order of how much they decide the shape:
 *
 * 1. **It is legible on the canvas.** "Keep the open orders" is readable from
 *    the box; the same rule inside a transform is readable only by opening the
 *    code, and only by somebody who can read the language it is written in.
 * 2. **Its effect is reportable.** A filter records rows in *and* rows out
 *    ({@link WorkflowNodeOutcome.rowsIn}), so a run panel can say what was
 *    dropped. A transform records one number, and a transform that quietly
 *    started dropping 90% of its input looks exactly like a source that got
 *    smaller. A filter whose effect is invisible is how data goes missing.
 * 3. **Only a declarative predicate can be pushed into the source.** This is the
 *    one that fixes the design. Arbitrary code cannot be translated to SQL, so a
 *    code filter is *always* the expensive path: every row is read off disk, sent
 *    over the network and turned into a JS object before anything decides it was
 *    unwanted. A closed structure of column, operator and value can become a
 *    `WHERE`, and then the rows are never read at all.
 *
 * ## Where it runs today, and where it does not yet
 *
 * **Today: in memory, one staged batch at a time, always.** The predicate is
 * shaped so it *could* be pushed into a SQL source's query, and it is not, and
 * saying so plainly is better than implying a win that has not been measured.
 * What stands in the way is not the predicate — `boundStatement` in
 * `sources.ts` already wraps an author's SQL in `SELECT * FROM (…) WHERE …`
 * with a quoted identifier and a bound parameter, which is exactly the mechanism
 * a pushdown would reuse — but the fetcher contract: `SourceFetcher` receives a
 * connector, a secret, a watermark and a mode, and knows nothing about the
 * graph, while the runner that *does* know the graph dispatches by connector
 * kind alone. Threading a graph-derived predicate through that also drags in the
 * schema-discovery path, which shares `sqlTarget`.
 *
 * There is a second reason, and it is the more interesting one: a pushed-down
 * filter **cannot honestly report rows in**. The rows it dropped were never
 * fetched, so "7,637,391 in, 96,204 out" would become "96,204 in, 96,204 out,
 * nothing dropped" — reason 2 above, deleted by reason 3. Recovering the number
 * means a second `COUNT(*)` over the unfiltered query, which is the scan the
 * pushdown existed to avoid. Whichever way that is resolved, it is a decision
 * about what a run reports and not a refactor, so it belongs in the change that
 * makes the move rather than in a field added speculatively here.
 *
 * The seam is therefore one marked place in `WorkflowRunnerService.runFilter`
 * rather than an unused translator sitting in this file waiting to rot.
 *
 * ## The trap this node had to be designed against: {@link narrows}
 *
 * Dropping a filter onto an existing `source → sink` wire replaces the published
 * snapshot of that type with a subset — and every part of the run reports
 * success, because from the run's point of view everything did succeed. See
 * {@link narrows} for how the graph is made to tell that apart from filtering to
 * derive something new, and why it cannot be told apart structurally.
 */
export interface WorkflowFilterNode extends WorkflowNodeBase {
  kind: 'filter';
  /**
   * What a row has to satisfy to pass. See
   * {@link WORKFLOW_FILTER_PREDICATE_KINDS}.
   */
  predicate: WorkflowFilterPredicate;
  /**
   * The object types whose published snapshot this filter is acknowledged to
   * narrow.
   *
   * ## The two intentions, and why the graph cannot tell them apart
   *
   * Filtering to **derive a new type** — `source → filter → sink(OpenOrders)` —
   * and filtering before **recommitting the same type** —
   * `source → filter → sink(PriBuy)`, where `PriBuy` was until this morning the
   * whole table — are *structurally identical graphs*. The only thing that
   * differs is what the type on the sink already means to everybody reading it,
   * and there is nothing in the nodes or the edges that knows that. Any rule
   * claiming to distinguish them from the shape alone would be inventing a
   * signal, and would then either refuse the safe case or wave the dangerous one
   * through.
   *
   * So the graph makes the author **name the types**, and that naming is the
   * whole mechanism: typing `OpenOrders` is a different act from typing
   * `PriBuy`, and nobody types the second one by accident. What makes it a
   * safeguard rather than a checkbox is that it is *required exactly where it
   * matters and refused everywhere else*, both checked by `validateWorkflow`:
   *
   * - It must list **every** full-mode sink this filter stands in front of *on
   *   every path* — that is, every sink whose entire snapshot would be a subset
   *   because of this node. Removing the node would make that sink unreachable;
   *   see `workflowNarrowedTypes`, which is the one implementation both the
   *   validator and the console call.
   * - It must list **nothing else**. A type named here that this filter does not
   *   in fact narrow is refused, for the reason a branch label on a plain wire
   *   is: an acknowledgement nothing reads is worse than none, because it is
   *   drawn.
   *
   * A filter on one of several paths into a sink narrows nothing — other rows
   * still reach it — and a filter in front of an incremental sink narrows
   * nothing either, because an incremental commit merges into what is already
   * there rather than replacing it. Neither has anything to declare, and neither
   * may declare it.
   *
   * The consequence is the intended one: dragging a filter onto a working
   * `source → sink` wire produces a graph that **will not save** until somebody
   * writes down the name of the type they are about to shrink. It is in the
   * graph fingerprint, so acknowledging it is a new version of the graph.
   *
   * The run-time backstop is unchanged and still the last word: the sink's
   * row-count bound (`maxShrink`) refuses a commit that loses more of the served
   * snapshot than the type allows, whatever this field says.
   */
  narrows?: string[];
}

/* --- rename -------------------------------------------------------------- */

/**
 * What happens to a column the rename does not name.
 *
 * Two words rather than a boolean, because the two are genuinely different
 * nodes and a boolean called `drop` would read as a modifier on one node. See
 * {@link WorkflowRenameNode.unnamed} for what each costs.
 */
export const WORKFLOW_RENAME_UNNAMED = [
  /** Passed through untouched. The default, and the metadata-only case. */
  'keep',
  /** Removed. The output columns are exactly the map's targets. */
  'drop',
] as const;

export type WorkflowRenameUnnamed = (typeof WORKFLOW_RENAME_UNNAMED)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowRenameUnnamed(value: unknown): value is WorkflowRenameUnnamed {
  return WORKFLOW_RENAME_UNNAMED.some((each) => each === value);
}

/**
 * The exhaustiveness guard for {@link WORKFLOW_RENAME_UNNAMED}.
 *
 * {@link unreachableNodeKind}, one level down, and for the identical reason: the
 * two words decide whether a batch is rewritten or only re-labelled, and a third
 * one added without a branch would silently pick whichever the last `if` was.
 */
export function unreachableRenameUnnamed(value: never, where: string): never {
  throw new Error(
    `${where} does not handle the rename disposition ${JSON.stringify(value)}. The list and every decision made per entry are meant to move together.`,
  );
}

/**
 * How many columns one rename may name.
 *
 * The same argument {@link WORKFLOW_FILTER_MAX_VALUES} makes: the map travels in
 * the graph and into the graph fingerprint, and past a few hundred entries the
 * thing being expressed is a schema mapping that belongs in a stored object
 * rather than in a node. It is also the bound that keeps
 * {@link isWorkflowRenameColumns} — which is run on JSON out of a column — from
 * being a place to hand a service a million-key object.
 */
export const WORKFLOW_RENAME_MAX_COLUMNS = 500;

/**
 * Renames columns, and does nothing else, ever.
 *
 * ## Why this is a node kind and not a flag, and why it stays small
 *
 * The generic {@link WorkflowTransformNode} continues to exist for everything
 * else, and **that is what lets this node stay deliberately narrow**. The usual
 * objection to a declarative shortcut is that it grows — rename, then cast, then
 * default, then trim, and then it is a small language nobody designed and
 * everybody has to learn. With a real code node sitting beside it, the answer to
 * "I need more than renaming" is always *use a transform*, and never *add a
 * field here*. That is the constraint that keeps this honest, and it is the
 * reason to refuse the next field rather than a reason to feel bad about
 * refusing it.
 *
 * ## What it buys, measured rather than asserted
 *
 * **1. It streams by construction.** A rename is per record. It cannot
 * aggregate, deduplicate, sort or look at a neighbour, so there is no batch it
 * has to hold. A transform node cannot make that promise — an author's function
 * is handed the whole batch and may legitimately reduce over it — which is why
 * `ConnectorRunnerService` has to log *"Held all N records in memory"* when a
 * transform is present. This node never contributes that line.
 *
 * **2. It needs no child process.** A transform round trip for 103,087 rows
 * costs ~338 ms, of which the author's `.map` is ~5 ms. The transport — encode,
 * write, decode, run, encode, read — is the entire bill. A rename does not need
 * transport, and the same rename in process is ~14 ms.
 *
 * **3. On staged data it is metadata-only, and exactly when.** A staged batch is
 * a shape dictionary (see `catalog.stage-encoding.ts`): `shapes` holds each
 * distinct key-set once, `shapeOf[i]` indexes it, and `values[i]` is a
 * positional array parallel to that shape. A positional array does not care what
 * the key is called, so renaming a key is a rewrite of `shapes` and nothing
 * else — tens of strings for a hundred thousand rows.
 *
 * **That last claim holds for `unnamed: 'keep'` and does not hold for
 * `unnamed: 'drop'`.** Dropping a column removes a position, so every `values`
 * row has to be rebuilt and the cost is back to O(rows). Both are worth having
 * and they are not the same operation, so the node says which one it did:
 * `renameStagePayload` reports `metadataOnly`, and the run log prints it.
 *
 * ## The config
 *
 * {@link columns} is a map of **old name → new name**, applied
 * **simultaneously** rather than in sequence. `{"a": "b", "b": "c"}` maps `a` to
 * `b` and `b` to `c`; it does not chain `a → b → c`. Sequential application
 * would make the result depend on the iteration order of a JSON object, which is
 * not a thing to build a load on.
 *
 * A `Record` rather than a list of pairs, and the reason is a refusal it buys
 * for free: a key cannot appear twice in an object, so *two renames of the same
 * source column* is unrepresentable. The mirror mistake — two renames **onto**
 * the same target — is representable and is refused by `validateWorkflow`, which
 * can see it from the config alone with nothing to run.
 *
 * The four remaining edge cases, all decided rather than discovered:
 *
 * - **A column the map does not name** — {@link unnamed} decides, and it
 *   defaults to `keep`.
 * - **A named column that is not in a given record** — nothing happens to that
 *   record. This is not an error, because a batch legitimately holds rows with
 *   different key-sets; that is the entire reason the stage encoding is a shape
 *   *dictionary* and not one column list. A source column that turns out to be
 *   in **no** row of the whole run is reported loudly in the run log, because it
 *   is almost always a typo in a header and the symptom otherwise is a column of
 *   NULLs and a green run.
 * - **A rename onto a name the record already holds** — refused, at run time,
 *   naming both columns. There are two columns and one name, and every rule for
 *   picking a winner is arbitrary. It is detected per *shape* rather than per
 *   row, so it fails on the first batch rather than at row ninety thousand.
 *   Under `unnamed: 'drop'` there is no collision to have: a column the map does
 *   not name does not exist in the output, so it cannot occupy anything.
 * - **`a → a`** — allowed. Under `keep` it is a no-op; under `drop` it is how a
 *   column is *selected*, which is a real use.
 *
 * ## What the target names have to be
 *
 * {@link WORKFLOW_FILTER_COLUMN_PATTERN}, checked at authoring time. Two
 * separate reasons, and both are about a failure that reports success:
 *
 * - `property-names.ts` refuses a *published property* whose name cannot become
 *   a column, and its docblock is the record of what happens when a name and the
 *   key in the record disagree: the load looks every field up as `row[name]`, so
 *   the column takes NULL in every row and the run is green. Thirteen types went
 *   in that way. A rename is the tool that makes the record's key match the
 *   property, so a rename that produces a name no property can carry is the
 *   trap re-armed one node upstream.
 * - The filter node's columns follow the same pattern precisely so a predicate
 *   could one day be pushed into a `WHERE`. A rename whose target cannot be
 *   named by a filter would author a graph today that could never be pushed down
 *   tomorrow.
 *
 * The *source* names are deliberately unconstrained. `Mgmt Cd`, `VEH Type Name`
 * and `Reg Number` are exactly what real drops are keyed by, and being able to
 * name them is the entire point of the node.
 */
export interface WorkflowRenameNode extends WorkflowNodeBase {
  kind: 'rename';
  /**
   * Old name → new name, applied simultaneously. Never empty; at most
   * {@link WORKFLOW_RENAME_MAX_COLUMNS} entries; every target matches
   * {@link WORKFLOW_FILTER_COLUMN_PATTERN} and no two share one.
   *
   * Empty is refused rather than treated as a no-op, for the reason an empty
   * filter group is: under `keep` it is a node that draws as configured and does
   * nothing, and under `drop` it deletes every column of every row and commits
   * the result. Two silent opposites reached by deleting the last row of a form.
   */
  columns: Record<string, string>;
  /**
   * What happens to the columns this node does not name. Absent means `keep`.
   *
   * Absent is `keep` rather than being required, because `keep` is the node this
   * one is called after: a rename that also deleted everything it did not
   * mention would be a projection wearing the word "rename", and somebody would
   * find that out by looking at a committed snapshot.
   *
   * `drop` is here because the shape it replaces is real —
   * `records.map((r) => ({ mgmtCd: r["Mgmt Cd"] }))` is a rename *and* a
   * projection, and it is what a drop of Air Force fleet data forces today. It
   * costs the metadata-only property (see the docblock above), and the run says
   * so rather than leaving the difference to be guessed at.
   */
  unnamed?: WorkflowRenameUnnamed;
}

/** {@link WorkflowRenameNode.unnamed}, resolved. One reader of the default. */
export function workflowRenameUnnamed(node: WorkflowRenameNode): WorkflowRenameUnnamed {
  return node.unnamed ?? 'keep';
}

/**
 * Every reason a rename map cannot be stored, as sentences, or empty.
 *
 * One function, called by {@link validateWorkflow}, by the HTTP boundary and by
 * the canvas, for the reason `validateWorkflow` itself is shared: a screen that
 * checked a target name against its own copy of the pattern is a screen that
 * eventually accepts something the server refuses, halfway through a save.
 *
 * All of them rather than the first, exactly as
 * {@link refuseUnpublishablePropertyNames} argues: a map of forty columns typed
 * in one sitting is usually wrong about several in the same way.
 */
export function renameColumnRefusals(columns: Record<string, string>): string[] {
  const refusals: string[] = [];
  const entries = Object.entries(columns);
  if (entries.length === 0) {
    refusals.push(
      'It renames nothing. An empty map is refused rather than stored: with unnamed columns kept it is a node that draws as configured and does nothing, and with them dropped it deletes every column of every row.',
    );
    return refusals;
  }
  if (entries.length > WORKFLOW_RENAME_MAX_COLUMNS) {
    refusals.push(
      `It names ${entries.length} columns, and at most ${WORKFLOW_RENAME_MAX_COLUMNS} may be renamed in one node. Past that the thing being expressed is a schema mapping rather than a rename.`,
    );
  }

  const targets = new Map<string, string[]>();
  for (const [from, to] of entries) {
    if (from.length === 0) {
      refusals.push('One entry renames a column with no name, so there is nothing for it to find.');
      continue;
    }
    if (typeof to !== 'string' || !WORKFLOW_FILTER_COLUMN_PATTERN.test(to)) {
      refusals.push(
        `${JSON.stringify(from)} is renamed to ${JSON.stringify(to)}, which is not a name a column can have: letters, digits and underscore, starting with a letter or an underscore. A load looks every field up as \`row[name]\`, so a column this service cannot name downstream is one that loads NULL into every row and reports success.`,
      );
      continue;
    }
    targets.set(to, [...(targets.get(to) ?? []), from]);
  }

  for (const [to, sources] of targets) {
    if (sources.length < 2) continue;
    refusals.push(
      `${sources.map((from) => JSON.stringify(from)).join(' and ')} are both renamed to ${JSON.stringify(to)}. Two columns cannot share one name, and picking a winner would be a rule about which of somebody's data survives.`,
    );
  }

  return refusals;
}

/**
 * Whether a stored rename map is one this build can run.
 *
 * Refused rather than repaired, the stance {@link isWorkflowFilterPredicate}
 * takes about a predicate and for the same reason one step further along: a
 * rename read back with one entry silently dropped is a graph that commits a
 * column of NULLs under a name nobody can now explain.
 *
 * `Object.entries` rather than a `for…in`, so an inherited key cannot enter the
 * map, and the values are checked one by one rather than trusted from the type.
 */
export function isWorkflowRenameColumns(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.every(([, to]) => typeof to === 'string')) {
    const columns: Record<string, string> = {};
    for (const [from, to] of entries) {
      if (typeof to !== 'string') return false;
      columns[from] = to;
    }
    return renameColumnRefusals(columns).length === 0;
  }
  return false;
}

/* --- aggregate ----------------------------------------------------------- */

/**
 * The aggregate functions this node computes, and the rule that closes the list.
 *
 * A closed list with an exhaustiveness guard, for the reason every other list in
 * this file is one. What is different here is that the list has a **stated
 * admission rule**, because "we will keep it narrow" is a promise nobody can
 * check and a rule is:
 *
 * > A function is in if it can be computed from a **fixed-size accumulator**,
 * > and if its answer does not depend on a decision the config would have to
 * > carry.
 *
 * The first half is the node's whole reason to exist. A hash aggregate is cheap
 * because it holds one entry per group; an accumulator whose size grows with the
 * number of *rows* in a group puts the rows back in memory and gives up the
 * property. The second half is what keeps the config from becoming a small
 * language: a function that needs an extra field to say what it means is a
 * function whose meaning was not decided.
 *
 * What the rule excludes, so the omissions are on the record rather than
 * implied:
 *
 * - **`countDistinct`** — the sharpest one. It needs a set of the distinct
 *   values *per group per column*, so its accumulator is O(distinct values) and
 *   a high-cardinality column inside a group holds the load. It is the exact
 *   thing this node was built to stop doing, wearing an aggregate's name. A
 *   sketch (HyperLogLog) is fixed-size and is a different function — an
 *   estimate — which is not something to ship under the word `distinct`.
 * - **`median`, percentiles, `stddev` of a stream** — all need the values, or a
 *   digest that is an approximation with an error bound the config would have to
 *   carry.
 * - **`first` / `last`** — fixed-size, and excluded on the other half of the
 *   rule: they mean "in input order", and this node's input order is a
 *   `SELECT` without an `ORDER BY`. An aggregate that returns a different value
 *   on a rerun is a load nobody can diff. `min`/`max` are the order-independent
 *   version and are what somebody reaching for `first` usually wants.
 * - **Conditional aggregation — `MAX(CASE WHEN … THEN … END)`** — deliberately
 *   out of scope, and it is the one omission a reader of flip's `wo` query will
 *   go looking for, because that query has a three-branch status ladder in it.
 *   Admitting it means admitting a predicate *inside* an aggregate, which is a
 *   second expression language nested in the first, evaluated per row per
 *   aggregate. That is transform territory and the generic
 *   {@link WorkflowTransformNode} still exists. What the ladder actually is, is
 *   a priority ordering over a closed set of codes, and it composes: map the
 *   code to a rank in a transform above this node, `min` the rank, map it back
 *   below. Two cheap per-record steps instead of a language.
 * - **`avg` is in**, and it is in *because* of the rule rather than despite it.
 *   It is `sum` and `count` in one accumulator, both of which are already here,
 *   and SQL has exactly one answer for it. Excluding it would have made the list
 *   an arbitrary set that happened to cover one query, which is the thing the
 *   rule is for.
 */
export const WORKFLOW_AGGREGATE_FUNCTIONS = [
  /** Rows in the group, or non-null values of a column. `COUNT(*)` / `COUNT(c)`. */
  'count',
  /** The total. See `addToSum` for the summation error and what is done about it. */
  'sum',
  /** The mean of the non-null values. `sum` and `count` in one accumulator. */
  'avg',
  /** The least value. See `compareValues` for the order, which is not MySQL's. */
  'min',
  /** The greatest value. Same comparison, same docblock. */
  'max',
  /** The values, concatenated. `GROUP_CONCAT`, with a bound that refuses. */
  'join',
] as const;

export type WorkflowAggregateFunction = (typeof WORKFLOW_AGGREGATE_FUNCTIONS)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowAggregateFunction(value: unknown): value is WorkflowAggregateFunction {
  return WORKFLOW_AGGREGATE_FUNCTIONS.some((fn) => fn === value);
}

/**
 * {@link unreachableNodeKind}, one level down, and for the identical reason.
 *
 * Every branch over {@link WorkflowAggregateFunction} ends here, so a seventh
 * function added to the list without an accumulator, a finisher, a canonical
 * form and a sentence is a type error naming the file rather than a node that
 * saves, draws and then computes nothing. It throws as well, because a function
 * name arrives as JSON out of a column and a build older than the data is a
 * thing that happens.
 */
export function unreachableAggregateFunction(fn: never, where: string): never {
  throw new Error(
    `${where} has no rule for the aggregate function ${JSON.stringify(fn)}. It was added to WORKFLOW_AGGREGATE_FUNCTIONS without teaching this code how to compute it, and guessing would commit a number nobody derived.`,
  );
}

/* --- lookup -------------------------------------------------------------- */

/**
 * What happens to a driving row whose key matches no reference row.
 *
 * Three words rather than a boolean, because the three are the three joins SQL
 * has names for and each is a different node. See
 * {@link WorkflowLookupNode.unmatched} for which one to reach for.
 */
export const WORKFLOW_LOOKUP_UNMATCHED = [
  /** The enriched columns are set to `null` on that row. A LEFT JOIN. The default. */
  'null',
  /** The row does not reach the next node at all. An INNER JOIN. */
  'drop',
  /** The node fails, naming the key. For a reference that is a prerequisite. */
  'fail',
] as const;

export type WorkflowLookupUnmatched = (typeof WORKFLOW_LOOKUP_UNMATCHED)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowLookupUnmatched(value: unknown): value is WorkflowLookupUnmatched {
  return WORKFLOW_LOOKUP_UNMATCHED.some((each) => each === value);
}

/**
 * The exhaustiveness guard for {@link WORKFLOW_LOOKUP_UNMATCHED}.
 *
 * {@link unreachableNodeKind}, one level down, and for the identical reason: the
 * three words decide whether a row keeps its data, disappears from the load, or
 * stops the run, and a fourth added without a branch would silently pick
 * whichever the last `if` was — which here means silently changing which rows
 * reach a published type.
 */
export function unreachableLookupUnmatched(value: never, where: string): never {
  throw new Error(
    `${where} does not handle the lookup disposition ${JSON.stringify(value)}. The list and every decision made per entry are meant to move together.`,
  );
}

/**
 * How many columns one node may group on.
 *
 * The same argument {@link WORKFLOW_RENAME_MAX_COLUMNS} makes, plus one specific
 * to this node: every extra group-by column can only ever *increase* the number
 * of groups, so a long list is the shape a high-cardinality grouping arrives in.
 * flip's real derivation groups on two.
 */
export const WORKFLOW_AGGREGATE_MAX_GROUP_BY = 16;

/**
 * How many aggregates one node may compute.
 *
 * flip's `wo` derivation has 49, so the bound has to be comfortably above that
 * or the node does not do the job it was written for. Past a few hundred the
 * thing being expressed is a table definition rather than a summary, and the
 * cost is real: every aggregate is an accumulator held **per group**, so this
 * number multiplies {@link WORKFLOW_AGGREGATE_MAX_GROUPS} in the heap.
 */
export const WORKFLOW_AGGREGATE_MAX_AGGREGATES = 256;

/**
 * The default ceiling on distinct groups, and the loud refusal that goes with
 * it.
 *
 * A hash aggregate is cheap **only while the groups are far fewer than the
 * rows**. Group on a near-unique column and it holds one accumulator row per
 * input row, which is the whole-batch behaviour this node replaces, arrived at
 * by a different route and with nothing on the canvas to point at. So the
 * ceiling exists, it is crossed loudly, and the message names the columns being
 * grouped on — because a bound that is merely reported is a bound that is
 * discovered by the machine running out of memory.
 *
 * A million is chosen against the measurement rather than as a round number:
 * flip's derivation holds 16,119, so the default is 62× the real case and no
 * author of a sane grouping ever meets it. What it catches is `groupBy:
 * ['combinedId']` on a 44,720-row type — a grouping that is *legal*, produces
 * one group per row, and is somebody having picked the wrong column.
 *
 * The number is a proxy and it is worth saying which part it cannot see: what a
 * group costs in bytes depends on how many aggregates the node has and how long
 * a `join` grows. The first is bounded by
 * {@link WORKFLOW_AGGREGATE_MAX_AGGREGATES}; the second has its own bound on the
 * aggregate, because it is the one accumulator whose size is not fixed by the
 * group count.
 */
export const WORKFLOW_AGGREGATE_MAX_GROUPS = 1_000_000;

/**
 * The highest ceiling an author may ask for.
 *
 * Configurable because "how many groups is too many" genuinely depends on the
 * machine and on how wide the node is, and a hard-coded limit would make the
 * node unusable for the one legitimate large grouping. Bounded because past this
 * the answer is not a bigger number — it is that the grouping belongs in the
 * source query, where the database already has spill-to-disk and this process
 * does not.
 */
export const WORKFLOW_AGGREGATE_GROUPS_CEILING = 20_000_000;

/**
 * The default bound on one joined value, in characters.
 *
 * 65,535 because that is what a MySQL `TEXT` column holds, and a value the
 * target column cannot store is the same defect one layer further down. See
 * `appendJoin` for the full argument, including the five groups per column that
 * are silently truncated in production today under a limit of 1,024.
 */
export const WORKFLOW_AGGREGATE_JOIN_MAX_LENGTH = 65_535;

/** The highest an author may raise a `join` bound to. One `MEDIUMTEXT`. */
export const WORKFLOW_AGGREGATE_JOIN_LENGTH_CEILING = 16_777_215;

/** The longest separator a `join` may use. Long enough for `" | "`, short enough not to be data. */
export const WORKFLOW_AGGREGATE_MAX_SEPARATOR = 16;

/** The separator a `join` uses when the aggregate does not name one. */
export const WORKFLOW_AGGREGATE_DEFAULT_SEPARATOR = ', ';

/**
 * One computed column: a function, what it reads, and what it is called.
 *
 * A list of these rather than a `Record<name, spec>`, which is the opposite of
 * the shape {@link WorkflowRenameNode.columns} takes, and the reason is that the
 * two nodes are keyed by different things. A rename is keyed by its **source**
 * column and a source column can only be renamed once, so an object gets that
 * refusal for free. An aggregate is keyed by its **output** name, and the same
 * source column being read by several aggregates — `min(closedDate)` and
 * `max(closedDate)` — is the normal case rather than the mistake. A list also
 * keeps the author's order, which is the order the output columns come out in.
 *
 * Two aggregates sharing one `as` is the mistake, it is representable, and
 * {@link aggregateRefusals} names both of them.
 */
export interface WorkflowAggregate {
  /**
   * The output column name. Matches {@link WORKFLOW_FILTER_COLUMN_PATTERN}.
   *
   * Constrained for the reason {@link WorkflowRenameNode.columns}' targets are,
   * and it is the same trap: `property-names.ts` refuses a published property
   * whose name cannot become a column, a load looks every field up as
   * `row[name]`, and a name this service cannot carry downstream loads NULL into
   * every row and reports success.
   */
  as: string;
  /** Which function. See {@link WORKFLOW_AGGREGATE_FUNCTIONS}. */
  fn: WorkflowAggregateFunction;
  /**
   * The column it reads. Absent is allowed **only** for `count`, where it means
   * `COUNT(*)` — how many records landed in the group.
   *
   * Also matches {@link WORKFLOW_FILTER_COLUMN_PATTERN}, and that is a rule
   * about *input* rather than output, which the rename node deliberately does
   * not have. It is here because the filter node already draws the line in the
   * same place and for the same forward-looking reason: an aggregate that reads
   * a column no `GROUP BY` could name is one that could never be pushed into the
   * query the source already runs. A source whose own headers are `Work Order
   * Id` is what the `rename` node is for, one node upstream.
   */
  column?: string;
  /**
   * `join` only. What goes between the values. Absent means
   * {@link WORKFLOW_AGGREGATE_DEFAULT_SEPARATOR}.
   */
  separator?: string;
  /**
   * `join` only. The bound, in characters, that this aggregate refuses at.
   * Absent means {@link WORKFLOW_AGGREGATE_JOIN_MAX_LENGTH}.
   */
  maxLength?: number;
}

/**
 * Groups records and computes a summary of each group. No author code.
 *
 * ## Why this is a node kind, and why it stays small
 *
 * The argument the `rename` node made, and it holds unchanged: the generic
 * {@link WorkflowTransformNode} continues to exist, and **that is what lets this
 * node stay deliberately narrow forever**. "I need more than this" is answered
 * with *use a transform*, never with *add a field here*. The refusals in this
 * docblock are the point of it, not an apology.
 *
 * What is different from `rename` is that the payoff is not speed, it is a
 * **memory bound**, and it is the difference between working and being killed.
 *
 * ## The measurement
 *
 * flip's `wo` table is a `GROUP BY` over 44,720 SUBWO rows producing 16,119
 * groups with 49 aggregates. Reproduced as a whole-batch transform — which is
 * the only way this graph can express it today — it works, and only just:
 *
 * - the child process is handed **65.51 MiB** on stdin;
 * - it answers with a single JSON line of **25.01 MiB, which is 78.2% of the
 *   hard 32 MiB output cap**, buffered by the parent as one string;
 * - and `readInputs` materialises all 44,720 records before the child starts. A
 *   standalone equivalent peaked at 237 MiB heap and 406 MiB RSS.
 *
 * **It fails at 1.28× that file** — one more summed column, or one more month of
 * work orders — and it fails by being killed at the cap rather than by
 * degrading. SUBWO is already the largest file in the drop it comes from. So the
 * commonest aggregation in the system is one column away from dying at a
 * ceiling.
 *
 * A hash aggregate consumes its input as a stream and **holds only the groups**:
 * 44,720 rows in, 16,119 accumulator rows held, one staged batch decoded at a
 * time. For most real aggregations the group count is far smaller than the row
 * count, and that gap is the entire feature.
 *
 * ## Which is why the bound is loud rather than absent
 *
 * "Holds only the groups" stops being cheap the moment the groups approach the
 * rows. So {@link maxGroups} is a ceiling that **refuses**, naming the columns
 * being grouped on. Peaking silently is the failure being fixed, and a node that
 * fixed it by peaking somewhere else would not have fixed anything.
 *
 * ## What comes out
 *
 * The group-by columns, then one column per aggregate, in the node's order —
 * **on every record, always, including where the answer is null**. That makes an
 * aggregate the only node kind whose output column set is *exact* rather than an
 * upper bound; see `producedColumns`.
 *
 * ## Every edge case, decided rather than discovered
 *
 * - **A group-by column not present in a record** — that record groups with the
 *   records whose column is null, and the output carries `null`. SQL groups all
 *   NULLs together, and the stage encoding makes absent-versus-null a difference
 *   in physical layout rather than in meaning, so splitting them would make the
 *   answer depend on which shape a row landed in.
 * - **A null group key** — a group like any other, exactly as `GROUP BY`
 *   produces.
 * - **`1` and `"1"` as group keys** — *different* groups. SQL would coerce them
 *   together; merging two things the source considered distinct on a rule nobody
 *   chose is the worse error, and within one load a column is one type. See
 *   `groupKeyOf`.
 * - **Empty input** — no groups, so no rows staged, which is what `GROUP BY`
 *   over an empty table produces. The sink already refuses to commit an empty
 *   full snapshot, so nothing new is needed and nothing is silently green.
 * - **An empty {@link groupBy}** — *refused*, and it is worth saying why rather
 *   than leaving it as a bound. With no grouping, SQL returns exactly one row
 *   whether the input had a billion rows or none, and a run that commits one row
 *   of nulls looks identical to a run that summarised everything. A grand total
 *   is genuinely wanted sometimes; the way to ask for it is a constant column
 *   from a transform, which makes the one row visible in the graph.
 * - **Two aggregates writing the same output name** — refused, naming both, from
 *   the config alone with nothing to run.
 * - **An aggregate whose `as` collides with a group-by column** — refused, same
 *   sentence, same reason: one name, two values, and every rule for picking a
 *   winner is arbitrary.
 * - **Aggregating a column that does not exist upstream** — refused at *save*
 *   wherever `workflowKnownColumns` can prove it (below a `rename` that drops
 *   what it does not name, or below a `catalog` source when the caller supplied
 *   a column lookup). Where the graph cannot prove it, the run says so out loud:
 *   a column present in **no** record of the whole run is reported, and `sum`,
 *   `min`, `max` and `join` over nothing answer `null` rather than `0` or `""`,
 *   which is visibly different from a real answer.
 * - **Mixed types in a `min`/`max`, or non-numeric text in a `sum`** — refused
 *   at run time, naming the column, the group and the values. MySQL coerces;
 *   coercing here would make the answer depend on which record arrived first and
 *   the run would still be green.
 *
 * ## Ordering, and what is actually promised
 *
 * `GROUP_CONCAT` without an `ORDER BY` is unordered, which is why a comparison
 * against flip found identical-length, different-order strings. This node joins
 * in **input order** and emits groups in **first-seen order**, both of which are
 * functions of the numbered list of staged batches it reads. So two runs over
 * the same staged input produce the same bytes. What is *not* promised is
 * stability across a source that returns its own rows in a different order — a
 * `SELECT` without an `ORDER BY` promises nothing, and this node cannot promise
 * more than it was handed.
 */
export interface WorkflowAggregateNode extends WorkflowNodeBase {
  kind: 'aggregate';
  /**
   * The columns that define a group. Never empty; at most
   * {@link WORKFLOW_AGGREGATE_MAX_GROUP_BY}; each matches
   * {@link WORKFLOW_FILTER_COLUMN_PATTERN}; no duplicates.
   *
   * These are output column names as well as input ones — the group key comes
   * out under the name it went in under — which is why they carry the target
   * name rule and not only the input one.
   */
  groupBy: string[];
  /**
   * What to compute per group. Never empty; at most
   * {@link WORKFLOW_AGGREGATE_MAX_AGGREGATES}; no two share an `as`.
   *
   * Empty is refused rather than treated as "just deduplicate", which is what it
   * would silently be: a node emitting the distinct combinations of its group-by
   * columns and dropping every other column of every row. That is a real
   * operation and a completely different one, and reaching it by deleting the
   * last row of a form is how a published type loses forty columns.
   */
  aggregates: WorkflowAggregate[];
  /**
   * The ceiling on distinct groups. Absent means
   * {@link WORKFLOW_AGGREGATE_MAX_GROUPS}; at most
   * {@link WORKFLOW_AGGREGATE_GROUPS_CEILING}.
   */
  maxGroups?: number;
}

/** {@link WorkflowAggregateNode.maxGroups}, resolved. One reader of the default. */
export function workflowAggregateMaxGroups(node: WorkflowAggregateNode): number {
  const asked = node.maxGroups;
  if (typeof asked !== 'number' || !Number.isInteger(asked) || asked < 1) {
    return WORKFLOW_AGGREGATE_MAX_GROUPS;
  }
  return Math.min(asked, WORKFLOW_AGGREGATE_GROUPS_CEILING);
}

/** {@link WorkflowAggregate.separator}, resolved. One reader of the default. */
export function workflowAggregateSeparator(aggregate: WorkflowAggregate): string {
  const asked = aggregate.separator;
  return typeof asked === 'string' ? asked : WORKFLOW_AGGREGATE_DEFAULT_SEPARATOR;
}

/** {@link WorkflowAggregate.maxLength}, resolved. One reader of the default. */
export function workflowAggregateJoinMaxLength(aggregate: WorkflowAggregate): number {
  const asked = aggregate.maxLength;
  if (typeof asked !== 'number' || !Number.isInteger(asked) || asked < 1) {
    return WORKFLOW_AGGREGATE_JOIN_MAX_LENGTH;
  }
  return Math.min(asked, WORKFLOW_AGGREGATE_JOIN_LENGTH_CEILING);
}

/** Whether this function reads a column. Only `count` may go without one. */
export function workflowAggregateNeedsColumn(fn: WorkflowAggregateFunction): boolean {
  return fn !== 'count';
}

/**
 * The columns an aggregate node **reads**: its group keys and its inputs.
 *
 * What `checkColumnsProduced` tests against what the graph can prove is there,
 * and what the run log reports as never-seen. Deduplicated and in a stable
 * order, because it goes into a sentence.
 */
export function workflowAggregateColumns(node: WorkflowAggregateNode): string[] {
  const columns = new Set<string>();
  for (const column of node.groupBy ?? []) {
    if (typeof column === 'string' && column.length > 0) columns.add(column);
  }
  for (const aggregate of node.aggregates ?? []) {
    const column = aggregate?.column;
    if (typeof column === 'string' && column.length > 0) columns.add(column);
  }
  return [...columns];
}

/**
 * The columns an aggregate node **produces**, which is all of them and nothing
 * else.
 *
 * Closed by the config, and closed *exactly* rather than as an upper bound —
 * every emitted record carries every one of these keys, whatever was upstream
 * and whatever the values turned out to be. That is a stronger claim than the
 * one `rename` introduced, and it is stronger for a structural reason: a rename
 * only produces a target where the input actually held the source column,
 * whereas an aggregate writes a group's answer whether or not anything in the
 * group had a value for it.
 *
 * The one thing it does not claim is that the values are useful. An aggregate
 * over a column that no record carried produces the column, holding `null`.
 */
export function workflowAggregateOutputColumns(node: WorkflowAggregateNode): string[] {
  const columns: string[] = [];
  for (const column of node.groupBy ?? []) {
    if (typeof column === 'string' && column.length > 0 && !columns.includes(column)) {
      columns.push(column);
    }
  }
  for (const aggregate of node.aggregates ?? []) {
    const as = aggregate?.as;
    if (typeof as === 'string' && as.length > 0 && !columns.includes(as)) columns.push(as);
  }
  return columns;
}

/**
 * Every reason an aggregate cannot be stored, as sentences, or empty.
 *
 * One function, called by {@link validateWorkflow}, by the HTTP boundary, by the
 * canvas and by the fold itself, for the reason {@link renameColumnRefusals} is
 * shared: a screen with its own copy of the identifier pattern is a screen that
 * accepts something the server refuses, halfway through a save.
 *
 * All of them rather than the first, exactly as
 * {@link refuseUnpublishablePropertyNames} argues: a node with forty aggregates
 * typed in one sitting is usually wrong about several in the same way.
 */
export function aggregateRefusals(node: {
  groupBy?: unknown;
  aggregates?: unknown;
  maxGroups?: unknown;
}): string[] {
  const groupBy = Array.isArray(node.groupBy) ? node.groupBy : [];
  const aggregates = Array.isArray(node.aggregates) ? node.aggregates : [];
  const named = new Set<string>();
  const refusals = [
    ...groupByRefusals(groupBy, named),
    ...aggregatesRefusals(aggregates, named),
    ...ceilingRefusals(node.maxGroups),
  ];
  return refusals;
}

/**
 * How many fields one lookup may bring across.
 *
 * The same argument {@link WORKFLOW_RENAME_MAX_COLUMNS} makes, plus one that is
 * specific to this node: every named field is held *per distinct key* for the
 * whole run, so this number multiplies {@link WORKFLOW_LOOKUP_MAX_REFERENCE_ROWS}
 * into the actual memory bill. Past a few dozen the thing being expressed is
 * "give me that whole table beside this one", which is a second source and a
 * union, not an enrichment.
 */
export const WORKFLOW_LOOKUP_MAX_FIELDS = 64;

/**
 * How many rows the reference side may have before the node refuses to run.
 *
 * ## Why there is a number here at all
 *
 * Because exactly one side of a join can stream, and this node holds the other
 * one. That is the whole property it exists to have (see
 * {@link WorkflowLookupNode}) and it is also the whole hazard: a graph whose
 * reference edge is accidentally wired to the 7.6-million-row side does not fail,
 * it allocates until the pod is killed — and a pod killed by the kernel produces
 * no run log, no failed node and no message, which is the silence this file is
 * arranged against.
 *
 * ## Why it is measured in rows, and why it is free
 *
 * A staged input announces its `rowCount` before a single row is read back (see
 * `WorkflowStageRef`), so the refusal happens *before* anything is held. A bound
 * in bytes would have to be discovered by holding rows until they weighed too
 * much, which is a bound that has already done the damage by the time it fires.
 *
 * Two hundred thousand, and the arithmetic rather than a round number that feels
 * safe: what is retained per key is the key string plus the values of the named
 * fields — not the reference row — so a reference of this size with a handful of
 * short fields is tens of megabytes, and one at {@link WORKFLOW_LOOKUP_MAX_FIELDS}
 * is the point where it stops being obviously fine. The real reference tables
 * this was built against are three orders of magnitude below it: a work-plan code
 * table is hundreds of rows and a unit dictionary is dozens.
 *
 * The refusal names the count, the bound and the fix, because the fix is
 * genuinely available in the graph: put a filter on the reference side, or swap
 * the two edges if the smaller side is the one being streamed.
 */
export const WORKFLOW_LOOKUP_MAX_REFERENCE_ROWS = 200_000;

/**
 * Enriches each row with fields from a reference dataset, matched by key.
 *
 * ## The property that justifies a kind rather than a transform
 *
 * **One side is held; the other streams.** The reference is read once into a map
 * keyed by its key column, and then the driving rows go past it one batch at a
 * time and never accumulate. That asymmetry is the entire content of the node,
 * and it is not something a {@link WorkflowTransformNode} can express: a
 * transform is a function over what it is given, so a join written as one has to
 * be handed *both* sides at once — which is why a transform makes
 * `ConnectorRunnerService` log *"Held all N records in memory"*, and why the
 * whole-batch version of this exact join reached 78% of a hard 32 MiB output
 * bound on 44,720 rows before it did anything interesting.
 *
 * A per-record transform ({@link CatalogTransform} in `record` mode) cannot do it
 * either, and the reason is sharper: a function over one record has nowhere to
 * put the map. It would rebuild it per record, or reach a database per record,
 * and 44,720 round trips is not a shape anybody would choose on purpose.
 *
 * ## What it stays narrow about, deliberately
 *
 * The generic transform still exists, and that is what lets this node refuse
 * every next field forever — the argument {@link WorkflowRenameNode} makes at
 * length. No join *type* beyond {@link unmatched}, no composite keys, no
 * expressions on either side, no aggregation of the matched rows. The answer to
 * "I need more than this" is always *use a transform*, and never *add a field
 * here*. Two of those refusals have a second reason on top:
 *
 * - **No composite key.** Two columns concatenated is a rule about a separator,
 *   and a separator that occurs inside a value silently merges two different
 *   keys into one. A {@link WorkflowRenameNode} cannot build one either, which is
 *   the honest statement: build the key in a transform, then join on it, and the
 *   separator is a decision somebody wrote down.
 * - **No expressions on either side.** `UPPER(key)` looks harmless and is the
 *   single most dangerous thing that could be added, because normalising a key
 *   is a rule about which of two values are "the same value" — see the note on
 *   {@link key} about what happens when only one side is normalised.
 *
 * ## Where the reference comes from: an edge, named
 *
 * The reference is **another node in this graph**, wired into this one, and
 * {@link reference} says which of the inbound edges it is. Not a connector on
 * this node, and not the first inbound edge.
 *
 * *Not a connector on this node*, because a source is already a modelled thing
 * with a kind, an optional named connection, a secret, a mode, a config, schema
 * discovery and a staging path — and putting a second, smaller copy of all that
 * inside this node would fork it. Wiring a source in instead means the reference
 * composes with everything: a `catalog` source reads the **current** snapshot of
 * a published type, resolved when the run reaches it (see `sourceKind: 'catalog'`),
 * which is the natural reference and names no physical table; a `sql` source
 * reads a code table straight out of an operational database; and a filter or a
 * rename may sit in between, which is how a reference with duplicate keys is
 * made unambiguous (see below) without this node growing a rule for it.
 *
 * *Not the first inbound edge*, and this one is the sharp decision. Edge order
 * is defined and does decide what a multi-input node receives — but for every
 * other kind, reordering two wires changes only the order rows are concatenated
 * in, which is at worst cosmetic. Here it would decide **which side is held
 * entirely in memory**, and swapping them silently turns a working graph into
 * one that either holds 44,720 rows to enrich 200, or joins the two datasets the
 * wrong way round and reports success. Reordering edges is invisible on a canvas.
 * So the node names its reference by node id, and `validateWorkflow` refuses a
 * name that is not one of its inbound edges.
 *
 * ## The counts, which are the point
 *
 * The failure this node was built against is not a crash. flip's SUBWO reader
 * builds exactly these two maps and reads them per row, and when the reference
 * table is empty it produces **unenriched rows and a green run** — 44,720 rows
 * with `planName`, `planDescription` and `unitMel` hard null, no error, no
 * warning, and a documented seeding prerequisite that nothing checks. A zero-match
 * join is indistinguishable from a working one by looking at the run.
 *
 * So the run log always carries three numbers, whatever {@link unmatched} says:
 * how many rows matched, how many had a key that matched nothing, and how many
 * had no key at all. The third is separate from the second on purpose — they
 * have different causes and different fixes, and flip's reader folds both into
 * the same NULL. A run where nothing matched gets a line of its own, the way
 * `filterLogLines` calls out a filter that kept nothing.
 *
 * ## The decisions, each made rather than discovered
 *
 * - **A key that matches nothing** — {@link unmatched}, defaulting to `null`.
 * - **Two reference rows for one key** — refused, *when they disagree*. See
 *   {@link fields}.
 * - **An enriched name the driving row already carries** — filled when it is
 *   empty, refused when it holds a value. The rule is about destroying data
 *   rather than about a name being taken, and the distinction is the whole
 *   usefulness of the node: a published type *declares* the columns it holds, so
 *   a graph reading one back to enrich it receives every one of them. The real
 *   measurement is the argument — `SubwoReplica` hands over 44,720 rows all
 *   carrying `planName`, `planDescription` and `unitMel` with `null` in them,
 *   which is exactly the three columns this node was built to fill. A target
 *   holding an actual value is two columns and one name and fails the node,
 *   naming the row, which is the sentence {@link renameColumnRefusals} says about
 *   the same problem arriving from the other direction.
 * - **A reference row with no key** — not indexed, and counted. A real work-plan
 *   table has them: flip writes `planId: row.planId ?? ""` when a load has no
 *   plan code, so the empty-string key is in the table by construction and can
 *   never be matched by anything. Refusing the whole reference over one of those
 *   would make the node unusable against the data it was built for; indexing it
 *   silently would let one keyless row become the answer for every keyless
 *   driving row.
 */
export interface WorkflowLookupNode extends WorkflowNodeBase {
  kind: 'lookup';
  /**
   * The id of the inbound node whose rows are the reference side.
   *
   * Held in memory for the whole node; everything else wired in streams past it.
   * `validateWorkflow` refuses an id that is not one of this node's inbound
   * edges, and refuses a lookup whose *only* inbound edge is this one — a lookup
   * with nothing to enrich produces nothing, and would commit an empty snapshot.
   */
  reference: string;
  /**
   * The column on the **driving** row holding the key.
   *
   * Deliberately unconstrained in spelling, the way a rename's *source* names
   * are: `Reg Number` and `Mgmt Cd` are what real drops are keyed by.
   *
   * ## How two keys are compared, stated once because it is the whole join
   *
   * A key is read off the row, and a value of `null` or `undefined` — or a
   * column that is absent from that row — means the row **has no key**. It is
   * counted separately and never matches, including against a reference row
   * that also has no key.
   *
   * Anything else is compared **as a string**, by `String(value)`, with no
   * trimming, no case folding and no other normalisation.
   *
   * The coercion is a decision and so is its limit. It is there because the two
   * sides routinely come from different engines: a work-plan code arriving as a
   * MySQL `VARCHAR` and the same code arriving as a number out of a spreadsheet
   * parser are the same key to everyone except `===`, and a join that matched
   * nothing for that reason is the exact silent-zero this node reports counts to
   * prevent. What is *not* done is normalising the shape of the value, because
   * every one of those is a rule about which of somebody's values are the same
   * value: `"21 CES"` and `"21CES"` are not the same unit unless a person says
   * so, and flip's own reader is the cautionary tale — it normalises the driving
   * unit and compares it against a reference column normalised at write time by
   * a different screen, so the two agree only for as long as nobody edits either.
   * If a key needs normalising, normalise it in a transform, on both sides,
   * where it is visible.
   */
  key: string;
  /** The column on the **reference** row holding the key. Compared as {@link key} describes. */
  referenceKey: string;
  /**
   * Reference column → the name it lands under on the driving row. Never empty;
   * at most {@link WORKFLOW_LOOKUP_MAX_FIELDS} entries; every target matches
   * {@link WORKFLOW_FILTER_COLUMN_PATTERN} and no two share one.
   *
   * A `Record` rather than a list of pairs, for the reason
   * {@link WorkflowRenameNode.columns} is one: a key cannot appear twice, so
   * bringing one reference column across twice is unrepresentable. Two brought
   * across *onto* one name is representable and refused.
   *
   * The target pattern is the identifier rule and it is here for the reason the
   * rename's targets are: a load looks every field up as `row[name]`, so a name
   * no property can carry loads NULL into every row and reports success. That is
   * the failure this node is supposed to be *fixing*, so producing it would be
   * the trap re-armed one node further along.
   *
   * ## Empty is refused rather than treated as a no-op
   *
   * A lookup that brings nothing across is a node that draws as configured,
   * costs a full pass over both sides, and changes nothing — except under `drop`,
   * where it silently becomes a semi-join that deletes every row whose key is not
   * in the reference. Two silent opposites reached by deleting the last row of a
   * form, which is exactly the argument {@link renameColumnRefusals} makes.
   *
   * ## Why the fields decide the duplicate-key rule
   *
   * Two reference rows for one key means either the join multiplies rows or
   * something picks a winner, and picking a winner is a rule about whose data
   * survives — the reasoning {@link renameColumnRefusals} already refused, for
   * two columns renamed onto one name. Multiplying rows is worse here than it
   * looks: this node's contract is that it enriches, so a sink downstream would
   * commit more rows than were read with nothing on the canvas saying why.
   *
   * So: **two reference rows for one key are refused when they disagree about
   * any named field, and collapsed when they agree.** Agreeing costs nobody
   * anything — there is no winner, the answer is the same either way — and it is
   * what a real reference table looks like when it has one row per key *and*
   * something else, which is the common case. Disagreeing fails the node, naming
   * the key, the field and both values.
   *
   * Note what makes this rule cheap and total: it is decided over the **named
   * fields only**, so two reference rows that differ in a column this node does
   * not bring across are not a conflict, because nothing about them reaches the
   * output. And it is decided while the map is built, before a single driving
   * row is read, so it fails at the start of the node rather than at row ninety
   * thousand.
   *
   * flip's own reader is the argument for refusing rather than choosing. It
   * builds the plan map with `plansMap.set(plan.planId, plan)`, which keeps the
   * **last** row; it resolves the unit dictionary with `Array.prototype.find`,
   * which keeps the **first**; neither key column has a unique constraint; and
   * the two rules live forty lines apart in one file. Nobody chose either of
   * them.
   */
  fields: Record<string, string>;
  /**
   * What happens to a driving row whose key matches nothing. Absent means `null`.
   *
   * `null` is the default because it is the only one of the three that changes
   * neither which rows exist nor whether the run finishes, so it is the one that
   * can be the answer for a graph nobody has thought about yet. It is also what
   * flip does today — and the difference this node makes is not the disposition,
   * it is that the count is reported rather than left to be discovered by
   * querying the committed snapshot.
   *
   * `drop` is an INNER JOIN and it removes rows, so it is never a default: a
   * lookup wired in front of a full-mode sink under `drop` shrinks a published
   * type, which is the accident {@link WorkflowFilterNode.narrows} exists about.
   *
   * `fail` is for a reference that is a **documented prerequisite**, which is not
   * a hypothetical: flip's docs make seeding the unit dictionary a prerequisite
   * of MEL, MVR and SUBWO, and an unseeded one yields unnormalized rows rather
   * than an error. A load that cannot be enriched is a load that should not
   * commit, and this is how somebody says so.
   */
  unmatched?: WorkflowLookupUnmatched;
}

/** {@link WorkflowLookupNode.unmatched}, resolved. One reader of the default. */
export function workflowLookupUnmatched(node: WorkflowLookupNode): WorkflowLookupUnmatched {
  return node.unmatched ?? 'null';
}

/**
 * A key, as this node compares them, or `undefined` for a row that has none.
 *
 * One function, exported, and called by the runner for both sides — because the
 * one way a join goes silently wrong is the two sides being read by two pieces
 * of code that agree today. See {@link WorkflowLookupNode.key} for what it does
 * and, more to the point, what it deliberately does not do.
 */
export function workflowLookupKey(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  // Objects and arrays are refused rather than stringified: `String({})` is
  // `"[object Object]"`, which is a key that every JSON column in a row would
  // share, so a join on a mis-chosen column would match everything to everything
  // and report a very large number of matches.
  if (typeof value === 'object') return undefined;
  const key = String(value);
  // The empty string is "no key", not a key. A reference table writes it where a
  // code was missing (flip's `planId: row.planId ?? ""`), so treating it as a
  // value would make one keyless reference row the answer for every keyless
  // driving row.
  return key.length === 0 ? undefined : key;
}

/**
 * Every reason a lookup's configuration cannot be stored, as sentences, or empty.
 *
 * One function, called by {@link validateWorkflow}, by the HTTP boundary and by
 * the canvas, for the reason {@link renameColumnRefusals} is: a screen that
 * checked a target name against its own copy of the pattern is a screen that
 * eventually accepts something the server refuses, halfway through a save.
 *
 * All of them rather than the first, for the reason `refuseUnpublishablePropertyNames`
 * gives: a form filled in one sitting is usually wrong about several things in
 * the same way.
 *
 * The *wiring* rules — that {@link WorkflowLookupNode.reference} names an inbound
 * edge, and that something other than the reference is wired in — are not here,
 * and that is not an omission. They are facts about the graph rather than about
 * the node, so they cannot be answered from the node alone; `validateWorkflow`
 * owns them and the inspector reads them from `validateWorkflow`.
 */
export function lookupConfigRefusals(node: {
  key?: unknown;
  referenceKey?: unknown;
  fields?: Record<string, string>;
}): string[] {
  const refusals: string[] = [];

  if (typeof node.key !== 'string' || node.key.length === 0) {
    refusals.push(
      'It names no key column on the rows being enriched, so there is nothing to match on.',
    );
  }
  if (typeof node.referenceKey !== 'string' || node.referenceKey.length === 0) {
    refusals.push(
      'It names no key column on the reference rows, so there is nothing to match against.',
    );
  }

  refusals.push(...lookupFieldRefusals(node.fields ?? {}));

  // Last, so a blank key has already been reported as a blank key rather than as
  // a collision with itself, and so this reads after the sentences about the map.
  if (typeof node.key === 'string' && node.key.length > 0) {
    const onto = Object.entries(node.fields ?? {})
      .filter(([, to]) => to === node.key)
      .map(([from]) => JSON.stringify(from));
    if (onto.length > 0) {
      refusals.push(
        `${onto.join(' and ')} would land as ${JSON.stringify(node.key)}, which is the column this node matches on. The key would be overwritten by the reference's copy of it on every row that matched and left alone on every row that did not, so afterwards the column would no longer say which rows were enriched.`,
      );
    }
  }

  return refusals;
}

/**
 * What the grouping half can be wrong about, and the names it accepted.
 *
 * The accepted set is threaded out rather than recomputed, because the sharpest
 * refusal in the file needs both halves: an aggregate writing into a column the
 * node also groups on is one name holding two values, and only a reader that has
 * seen the group-by list can see it.
 */
function groupByRefusals(groupBy: readonly unknown[], accepted: Set<string>): string[] {
  const refusals: string[] = [];
  if (groupBy.length === 0) {
    refusals.push(
      'It groups on nothing. With no group-by columns an aggregate returns exactly one row whether it read a billion records or none, so a run that summarised everything and a run that read an empty source commit the same thing. If a grand total is wanted, add a constant column in a transform above this node and group on it, so the one row is visible in the graph.',
    );
  }
  if (groupBy.length > WORKFLOW_AGGREGATE_MAX_GROUP_BY) {
    refusals.push(
      `It groups on ${groupBy.length} columns, and at most ${WORKFLOW_AGGREGATE_MAX_GROUP_BY} may be named. Every extra column can only increase the number of groups, and a long list is the shape a grouping that holds the whole load arrives in.`,
    );
  }
  for (const column of groupBy) {
    if (typeof column !== 'string' || !WORKFLOW_FILTER_COLUMN_PATTERN.test(column)) {
      refusals.push(
        `It groups on ${JSON.stringify(column)}, which is not a name a column can have: letters, digits and underscore, starting with a letter or an underscore. A group key comes out under the name it went in under, so a name this service cannot carry downstream is one that loads NULL into every row and reports success. A source whose own headers are spelled like ${JSON.stringify('Work Order Id')} is what a rename node above this one is for.`,
      );
      continue;
    }
    if (accepted.has(column)) {
      refusals.push(
        `It groups on ${JSON.stringify(column)} twice. The second one changes no group and produces no second column, so it is either a typo or a column somebody meant to name instead.`,
      );
      continue;
    }
    accepted.add(column);
  }
  return refusals;
}

/** What the computing half can be wrong about, given the group keys already accepted. */
function aggregatesRefusals(
  aggregates: readonly unknown[],
  groupedOn: ReadonlySet<string>,
): string[] {
  const refusals: string[] = [];
  if (aggregates.length === 0) {
    refusals.push(
      'It computes nothing. An aggregate with no functions is a node that emits the distinct combinations of its group-by columns and drops every other column of every row — which is a real operation and a completely different one. Reaching it by deleting the last row of a form is how a published type loses forty columns.',
    );
  }
  if (aggregates.length > WORKFLOW_AGGREGATE_MAX_AGGREGATES) {
    refusals.push(
      `It computes ${aggregates.length} aggregates, and at most ${WORKFLOW_AGGREGATE_MAX_AGGREGATES} may be named in one node. Every one of them is an accumulator held per group, so this number multiplies the group ceiling in memory.`,
    );
  }

  const names = new Map<string, number>();
  for (const entry of aggregates) {
    if (typeof entry !== 'object' || entry === null) {
      refusals.push(
        `One aggregate is ${JSON.stringify(entry)} rather than a function, a column and a name.`,
      );
      continue;
    }
    refusals.push(...oneAggregateRefusals(entry, groupedOn, names));
  }

  for (const [as, count] of names) {
    if (count < 2) continue;
    refusals.push(
      `${count} aggregates are written out as ${JSON.stringify(as)}. Two columns cannot share one name, and picking a winner would be a rule about which of somebody's numbers survives.`,
    );
  }
  return refusals;
}

/** One entry of the list: its name, its function, its column, and its two optional fields. */
function oneAggregateRefusals(
  entry: object,
  groupedOn: ReadonlySet<string>,
  names: Map<string, number>,
): string[] {
  const refusals: string[] = [];
  const as = Reflect.get(entry, 'as');
  const fn = Reflect.get(entry, 'fn');
  const column = Reflect.get(entry, 'column');
  const label = typeof as === 'string' && as.length > 0 ? JSON.stringify(as) : 'One aggregate';

  if (typeof as !== 'string' || !WORKFLOW_FILTER_COLUMN_PATTERN.test(as)) {
    refusals.push(
      `${label} is written out as ${JSON.stringify(as)}, which is not a name a column can have: letters, digits and underscore, starting with a letter or an underscore. A load looks every field up as \`row[name]\`, so a column this service cannot name downstream is one that loads NULL into every row and reports success.`,
    );
  } else {
    names.set(as, (names.get(as) ?? 0) + 1);
    if (groupedOn.has(as)) {
      refusals.push(
        `${label} writes into a column this node also groups on. One name cannot hold both the group key and a summary of the group, and picking a winner would be a rule about which of somebody's data survives.`,
      );
    }
  }

  if (!isWorkflowAggregateFunction(fn)) {
    refusals.push(
      `${label} uses the function ${JSON.stringify(fn)}, which this service cannot compute. The functions are ${WORKFLOW_AGGREGATE_FUNCTIONS.join(', ')}; anything else is a transform.`,
    );
    return refusals;
  }

  if (workflowAggregateNeedsColumn(fn)) {
    if (typeof column !== 'string' || !WORKFLOW_FILTER_COLUMN_PATTERN.test(column)) {
      refusals.push(
        `${label} reads ${JSON.stringify(column)} with ${fn}, and that is not a column name: letters, digits and underscore, starting with a letter or an underscore. Only \`count\` may go without a column, where it means how many records landed in the group.`,
      );
    }
  } else if (column !== undefined && !WORKFLOW_FILTER_COLUMN_PATTERN.test(String(column))) {
    refusals.push(
      `${label} counts ${JSON.stringify(column)}, and that is not a column name. Leave the column out to count the records in the group, or name one to count its non-null values.`,
    );
  }

  refusals.push(...joinFieldRefusals(entry, fn, label));
  return refusals;
}

/**
 * The half of {@link lookupConfigRefusals} that a field map answers on its own.
 *
 * Split out because {@link isWorkflowLookupFields} is handed a map and nothing
 * else, and calling the whole function with invented key columns would either
 * report two refusals about keys it was not asked about, or — with plausible
 * stand-ins — report a collision between a real target and a made-up key. A
 * guard that fires on the value it was given plus two values it made up is a
 * guard that rejects a graph for a reason that is not in the graph.
 */
function lookupFieldRefusals(fields: Record<string, string>): string[] {
  const refusals: string[] = [];
  const entries = Object.entries(fields);
  if (entries.length === 0) {
    refusals.push(
      'It brings no fields across. An empty list is refused rather than stored: it is a node that draws as configured, costs a pass over both sides and changes nothing — and with unmatched rows dropped it silently becomes a filter that deletes every row whose key is not in the reference.',
    );
  }
  if (entries.length > WORKFLOW_LOOKUP_MAX_FIELDS) {
    refusals.push(
      `It brings ${entries.length} fields across, and at most ${WORKFLOW_LOOKUP_MAX_FIELDS} may come from one lookup. Every one of them is held per distinct key for the whole run, and past this the thing being expressed is a second dataset beside this one rather than an enrichment.`,
    );
  }

  const targets = new Map<string, string[]>();
  for (const [from, to] of entries) {
    if (from.length === 0) {
      refusals.push(
        'One field names no column on the reference rows, so there is nothing for it to bring across.',
      );
      continue;
    }
    if (typeof to !== 'string' || !WORKFLOW_FILTER_COLUMN_PATTERN.test(to)) {
      refusals.push(
        `${JSON.stringify(from)} would land as ${JSON.stringify(to)}, which is not a name a column can have: letters, digits and underscore, starting with a letter or an underscore. A load looks every field up as \`row[name]\`, so a column this service cannot name downstream is one that loads NULL into every row and reports success — which is the failure this node exists to end, not to relocate.`,
      );
      continue;
    }
    targets.set(to, [...(targets.get(to) ?? []), from]);
  }

  for (const [to, sources] of targets) {
    if (sources.length < 2) continue;
    refusals.push(
      `${sources.map((from) => JSON.stringify(from)).join(' and ')} would both land as ${JSON.stringify(to)}. Two columns cannot share one name, and picking a winner would be a rule about which of somebody's data survives.`,
    );
  }

  return refusals;
}

/**
 * The two fields only `join` reads.
 *
 * Refused on any other function rather than ignored, which is the rule the whole
 * config follows: a field that only some functions read is a field somebody sets
 * on the wrong one and never finds out.
 */
function joinFieldRefusals(entry: object, fn: WorkflowAggregateFunction, label: string): string[] {
  const refusals: string[] = [];
  const separator = Reflect.get(entry, 'separator');
  if (separator !== undefined) {
    if (fn !== 'join') {
      refusals.push(
        `${label} carries a separator and computes ${fn}, which has nothing to separate. A field that only some functions read is a field somebody will set on the wrong one and never find out.`,
      );
    } else if (
      typeof separator !== 'string' ||
      separator.length > WORKFLOW_AGGREGATE_MAX_SEPARATOR
    ) {
      refusals.push(
        `${label} joins with ${JSON.stringify(separator)}, and a separator has to be text of at most ${WORKFLOW_AGGREGATE_MAX_SEPARATOR} characters. Past that it is data rather than punctuation, and it is data repeated once per record.`,
      );
    }
  }

  const maxLength = Reflect.get(entry, 'maxLength');
  if (maxLength === undefined) return refusals;
  if (fn !== 'join') {
    refusals.push(
      `${label} carries a maximum length and computes ${fn}, which produces no text to bound.`,
    );
    return refusals;
  }
  if (
    typeof maxLength !== 'number' ||
    !Number.isInteger(maxLength) ||
    maxLength < 1 ||
    maxLength > WORKFLOW_AGGREGATE_JOIN_LENGTH_CEILING
  ) {
    refusals.push(
      `${label} bounds its joined value at ${JSON.stringify(maxLength)}, and the bound has to be a whole number of characters between 1 and ${WORKFLOW_AGGREGATE_JOIN_LENGTH_CEILING}. Past that the value cannot be stored in the column it is going into, which is the same failure one layer further down.`,
    );
  }
  return refusals;
}

/** The group ceiling, when the node set one. See {@link WORKFLOW_AGGREGATE_MAX_GROUPS}. */
function ceilingRefusals(maxGroups: unknown): string[] {
  if (maxGroups === undefined) return [];
  if (
    typeof maxGroups === 'number' &&
    Number.isInteger(maxGroups) &&
    maxGroups >= 1 &&
    maxGroups <= WORKFLOW_AGGREGATE_GROUPS_CEILING
  ) {
    return [];
  }
  return [
    `It caps itself at ${JSON.stringify(maxGroups)} groups, and the cap has to be a whole number between 1 and ${WORKFLOW_AGGREGATE_GROUPS_CEILING}. Past that the answer is not a bigger number — it is that the grouping belongs in the source query, where the database has spill-to-disk and this process does not.`,
  ];
}

/**
 * Whether a stored aggregate list is one this build can run.
 *
 * Refused rather than repaired, the stance {@link isWorkflowRenameColumns} takes
 * and for the same reason one step further along: an aggregate list read back
 * with one entry silently dropped is a graph that commits a column of nulls
 * under a name somebody put in an object type on purpose.
 */
export function isWorkflowAggregates(value: unknown): value is WorkflowAggregate[] {
  if (!Array.isArray(value)) return false;
  return aggregateRefusals({ groupBy: ['x'], aggregates: value }).length === 0;
}

/**
 * Whether a stored field map is one this build can run.
 *
 * Refused rather than repaired, the stance {@link isWorkflowRenameColumns} takes
 * and for the same reason: a map read back with one entry silently dropped is a
 * graph that commits a column of NULLs under a name nobody can now explain.
 *
 * `Object.entries` rather than a `for…in`, so an inherited key cannot enter the
 * map. The key columns are not checked here because they are not this value;
 * {@link lookupConfigRefusals} is what sees the whole node.
 */
export function isWorkflowLookupFields(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  const fields: Record<string, string> = {};
  for (const [from, to] of entries) {
    if (typeof to !== 'string') return false;
    fields[from] = to;
  }
  // Only the field-shaped refusals can be answered from this value alone. See
  // {@link lookupFieldRefusals} for why the whole function is not called here.
  return lookupFieldRefusals(fields).length === 0;
}

/**
 * A discriminated union, so narrowing a node is `node.kind === "sink"` and
 * never a type assertion. This is why the kind list is not simply a string on
 * one node shape with every field optional: that shape lets a source node carry
 * a `transformId` and nothing catches it.
 */
export type WorkflowNode =
  | WorkflowSourceNode
  | WorkflowTransformNode
  | WorkflowSinkNode
  | WorkflowCallNode
  | WorkflowIfNode
  | WorkflowFilterNode
  | WorkflowRenameNode
  | WorkflowAggregateNode
  | WorkflowLookupNode;

/* --- reusable nodes ------------------------------------------------------ */

/**
 * The node kinds that can be saved once and used in several graphs.
 *
 * Source and sink, and the reason is that those two are the only kinds whose
 * *composition* is worth a name. A connection is already a shared object, and it
 * answers "which database" — but nobody reaches for "the warehouse" when they
 * draw a graph, they reach for "the nightly MVR pull from the warehouse", which
 * is the connection **plus** the query, plus whether it reads everything or only
 * what changed, plus what the thing is called. That composition had nowhere to
 * live, so it was retyped per graph and the fourteenth copy was the one with the
 * typo in the `WHERE` clause.
 *
 * A transform is deliberately **not** here, and that is not an omission: a
 * transform is already a stored object referenced by id
 * ({@link WorkflowTransformNode.transformId}), so a reusable transform node
 * would be a second way to say the same thing. What it was missing is a version
 * pin, which is {@link WorkflowTransformNode.transformVersion}, not this.
 *
 * `call`, `if` and `filter` are not here either, and the record below is where
 * each of them says so — see {@link NODE_KIND_IS_REUSABLE}.
 */
export const REUSABLE_NODE_KINDS = ['source', 'sink'] as const;

export type ReusableNodeKind = (typeof REUSABLE_NODE_KINDS)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isReusableNodeKind(value: unknown): value is ReusableNodeKind {
  return REUSABLE_NODE_KINDS.some((kind) => kind === value);
}

/**
 * Whether each node kind may be saved as a reusable node.
 *
 * A record over every kind rather than a shorter list of the two that can,
 * because this codebase keeps being bitten by hand-maintained lists going quiet
 * — most recently the add-node row that shipped the `filter` node with no way to
 * create it. A kind added to {@link WORKFLOW_NODE_KINDS} without an entry here
 * is a type error in this file naming the decision it has not made.
 *
 * The second `satisfies` is the other half of the same guard, in the other
 * direction: anything named in {@link REUSABLE_NODE_KINDS} has to be `true`
 * here, so the list and this table cannot come apart. Adding `'filter'` to that
 * list without a `ReusableFilterBody` therefore fails to compile twice — once
 * here, and once at every narrowing over {@link ReusableNodeBody}.
 *
 * Why each `false`:
 *
 * - `transform` — already a reference to a stored object. See
 *   {@link REUSABLE_NODE_KINDS}.
 * - `call` — already a reference to somebody else's registered workflow, pinned
 *   by name and version. There is nothing left to name.
 * - `if` and `filter` — a predicate is *about* the rows in front of it. A gate
 *   saved under a name and dropped into another graph tests a column that graph
 *   may not have, and a filter is worse: {@link WorkflowFilterNode.narrows} is
 *   an acknowledgement about *this* graph's sinks, so a shared one would carry
 *   somebody else's acknowledgement into a graph they never saw.
 * - `rename` — the same argument as `if` and `filter`, and the sharpest version
 *   of it: a rename map names the source's own spelling of its columns, so it is
 *   *about* one drop of one file. `Mgmt Cd → mgmtCd` saved under a name and
 *   dropped into a graph reading a different system renames nothing at all, and
 *   the symptom is a column of NULLs rather than a failure.
 * - `aggregate` — the same again, and it fails in both directions at once. Its
 *   group-by columns and its inputs name one type's columns, so a shared one
 *   groups a graph it was not written for on a column that is not there — which
 *   collapses every record into one null-keyed group rather than erroring. And
 *   its *output* column set is the thing downstream nodes are validated against,
 *   so a shared node editable from elsewhere would silently change what another
 *   graph's sink is allowed to write.
 * - `lookup` — that argument, and one that is not an argument at all but an
 *   impossibility: {@link WorkflowLookupNode.reference} is **a node id in this
 *   graph**. A shared body carrying one would name a node the adopting graph has
 *   never had, and it is not a cosmetic field — it is the one that decides which
 *   side of the join is held in memory.
 */
export const NODE_KIND_IS_REUSABLE = {
  source: true,
  transform: false,
  sink: true,
  call: false,
  if: false,
  filter: false,
  rename: false,
  aggregate: false,
  lookup: false,
} as const satisfies Record<WorkflowNodeKind, boolean> & Record<ReusableNodeKind, true>;

/** Whether this kind can be saved as a reusable node. Reads {@link NODE_KIND_IS_REUSABLE}. */
export function nodeKindIsReusable(kind: WorkflowNodeKind): boolean {
  return NODE_KIND_IS_REUSABLE[kind];
}

/**
 * What a node carries when it is an instance of a reusable one.
 *
 * ## By reference, and that is the whole feature
 *
 * The cheap version of "save this node" copies its fields into the next graph
 * and forgets where they came from. It is cheaper in every way except the one
 * that was asked for: "quantos workflows tão usando quais nós" is unanswerable
 * about a copy, because after the copy there is nothing left that says the two
 * nodes are the same node. So the id stays on the node, `GET
 * reusable-nodes/:id/workflows` counts by it, and the count is exact rather than
 * a guess at which configurations look alike.
 *
 * ## The fields stay on the node as well, and are not the authority
 *
 * A source node that names a reusable node still carries its own `sourceKind`,
 * `config` and the rest. That is a **cache**, not a copy — the identical
 * arrangement `toGraph` already documents for a source that names a connector:
 * the fields are kept so that `validateWorkflow` stays pure and the canvas can
 * draw the node without a round trip, and execution re-reads the stored object,
 * so an edit takes effect on the next run.
 *
 * ## Which is exactly why {@link version} exists
 *
 * "An edit takes effect on the next run" is the useful behaviour and the
 * dangerous one, and which of the two it is depends on whether the person
 * editing knows who else is downstream. So the reference states its position:
 *
 * - **absent** — follows the latest. What a connector reference has always
 *   meant, and the right default for "the warehouse pull" that four graphs
 *   share and all four want fixed at once.
 * - **present** — pinned. The reusable node may move on and this graph does not,
 *   until somebody edits *this* graph, which is a new version of it with a diff
 *   to read.
 *
 * Both are in the graph fingerprint, so changing position is an edit; neither is
 * silent, which was the whole complaint. This is the same rule
 * {@link WorkflowTransformNode.transformVersion} states for transforms, and it
 * is stated twice on purpose rather than shared: they are two different stored
 * objects and a reader arriving at either should not have to find the other.
 */
export interface ReusableNodeRef {
  /**
   * The reusable node this is an instance of, or absent for a node configured
   * in place. Both remain first-class, indefinitely: a one-off source is not a
   * failure to reuse something.
   */
  useId?: string;
  /** The pinned version of that reusable node. Absent follows the latest. */
  useVersion?: number;
}

/**
 * The part of a source node that is worth saving under a name.
 *
 * Everything a source needs to read, and nothing that belongs to the graph it
 * sits in. Absent here, on purpose: `id`, which has to be unique within one
 * graph and is also a durable step name, and `position`, which is where somebody
 * dragged the box on one canvas.
 *
 * `name` is absent too, and that is the less obvious one. A reusable node has a
 * name — it is how "flip db sink" is a thing anybody can ask for — but it lives
 * on {@link CatalogReusableNode} rather than in the body, because a graph is
 * allowed to call its instance something else. Folding the name in would rename
 * every node in every graph the moment somebody tidied up the library's naming,
 * and a node's name is documented as cosmetic precisely so that it is nobody
 * else's business.
 */
export interface ReusableSourceBody {
  kind: 'source';
  sourceKind: ConnectorKind;
  connectionId?: string;
  config: Record<string, unknown>;
  secretEnvVar?: string;
  mode?: 'full' | 'incremental';
}

/**
 * The part of a sink node that is worth saving under a name.
 *
 * `targetType` is in here, so "the Mvr full reload" is a thing that can be named
 * — and it is also the field {@link applyReusableNode} refuses to move under a
 * graph that already committed to a different one. Both are true at once and
 * they are not in tension: a graph adopting this body *takes* the type at the
 * moment it is saved, and is grant-checked for it then. What may not happen is
 * the type changing afterwards, under a graph whose author is not looking, into
 * one they were never granted.
 */
export interface ReusableSinkBody {
  kind: 'sink';
  targetType: string;
  mode?: 'full' | 'incremental';
}

export type ReusableNodeBody = ReusableSourceBody | ReusableSinkBody;

/**
 * {@link unreachableNodeKind}, for reusable bodies, and for the identical
 * reason: every branch over {@link ReusableNodeBody} ends here, so a body added
 * to the union without a rule for folding it onto a node is a type error naming
 * the file rather than a graph that saves and then runs a node nobody
 * configured. It throws as well, because these arrive as JSON out of a column.
 */
export function unreachableReusableNodeKind(body: never, where: string): never {
  const kind = typeof body === 'string' ? body : Reflect.get(Object(body), 'kind');
  throw new Error(
    `${where} does not handle a reusable node body of kind ${JSON.stringify(kind)}. The reusable kinds and every decision made per kind are meant to move together.`,
  );
}

/**
 * A node body saved once, under a name, and used from several graphs.
 *
 * Versioned exactly as a {@link CatalogTransform} is, and archived in the same
 * `catalog_revision` table under its own subject — one table, one retention
 * rule, which is the argument `RevisionRow` already makes for holding transforms
 * and saved queries together. That is what makes
 * {@link ReusableNodeRef.version} resolvable rather than merely a number: a
 * graph pinned to v2 can still be handed v2's body after v3 exists.
 *
 * There is no library screen and there is deliberately not going to be one. A
 * reusable node is offered where a node is added and its usage count is shown on
 * the node itself, because the number changes a decision exactly at the moment
 * somebody is about to change something four other graphs depend on — which is
 * not a moment they spend on a listing page.
 */
export interface CatalogReusableNode {
  id: string;
  /**
   * What people ask for it by — "flip db sink". Unique across reusable nodes,
   * enforced in the store, because two of them called the same thing is a
   * picker that cannot be used.
   */
  name: string;
  description?: string;
  /** Which node kind this stands for. Redundant with `body.kind` and indexed. */
  kind: ReusableNodeKind;
  body: ReusableNodeBody;
  /**
   * Counts saves that changed the **body**, exactly as a transform's counts
   * saves that changed the code: renaming a reusable node is not a new version
   * of it, and inflating the number would make a pin to it meaningless.
   */
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * How many graphs use a reusable node, and which.
 *
 * Shaped after `GET connections/:id/workflows`, which answers the same question
 * for a connection, because an operator asking either is about to do the same
 * thing: change something and want to know who is downstream. A count on its own
 * would be a number to be alarmed by; the list is what makes it actionable.
 */
export interface CatalogReusableNodeUse {
  workflowId: string;
  workflowName: string;
  status: WorkflowStatus;
  /** The node within that graph, and the position its reference states. */
  nodeId: string;
  nodeName: string;
  /** The pinned version, or absent for a reference that follows the latest. */
  pinnedVersion?: number;
}

/**
 * Fold a reusable body onto the node that references it.
 *
 * The one implementation, called by the store when a graph is saved and by the
 * runner when one is executed, so the node a canvas draws and the node that runs
 * cannot describe different reads. Pure, and it takes the body rather than
 * fetching one, for the reason `validateWorkflow` is pure: this file is imported
 * by the browser entry point.
 *
 * ## What it refuses
 *
 * A sink body whose `targetType` differs from the one already on the node. That
 * is not a tidiness check — it is the same shape as `WorkflowRunSteps.checkCall`
 * and it is load-bearing for the same reason. A graph's sinks are checked
 * against the author's write grants (`assertMayWriteTypes`) using the type on
 * the node, at save time. If a reusable body could repoint that afterwards, then
 * editing a shared sink would write into a type that nobody with access to this
 * graph was ever granted — and it would do it on a schedule, with the graph's
 * own diff showing nothing. So the disagreement fails, naming both types, and
 * the repair is that the referencing graph is re-saved and re-checked.
 *
 * A mismatched *kind* is refused for the plainer reason that there is nothing
 * sensible to do with it: a sink body on a source node is a reference somebody
 * repointed at the wrong object, and folding half of it in would produce a node
 * that is neither.
 */
export function applyReusableNode(node: WorkflowNode, body: ReusableNodeBody): WorkflowNode {
  if (body.kind === 'source') {
    if (node.kind !== 'source') {
      throw new Error(reusableKindMismatch(node, body.kind));
    }
    return {
      ...node,
      sourceKind: body.sourceKind,
      connectionId: body.connectionId,
      config: body.config,
      secretEnvVar: body.secretEnvVar,
      mode: body.mode,
    };
  }
  if (body.kind === 'sink') {
    if (node.kind !== 'sink') {
      throw new Error(reusableKindMismatch(node, body.kind));
    }
    if (node.targetType.length > 0 && node.targetType !== body.targetType) {
      throw new Error(
        `Sink "${node.name}" (${node.id}) commits ${node.targetType}, and the reusable node it uses now commits ${body.targetType}. A graph is checked against the types its sinks write at the moment it is saved, so a shared sink is not allowed to repoint one afterwards — that would write into a type nobody here was granted. Re-save this graph to adopt ${body.targetType}, which checks the grants again, or pin this node to the version that still commits ${node.targetType}.`,
      );
    }
    return { ...node, targetType: body.targetType, mode: body.mode };
  }
  return unreachableReusableNodeKind(body, 'applyReusableNode');
}

function reusableKindMismatch(node: WorkflowNode, bodyKind: ReusableNodeKind): string {
  return `Node "${node.name}" (${node.id}) is a ${node.kind} node and the reusable node it names is a ${bodyKind}. A reference that changed kind under a graph would leave a node that is neither, so this is refused rather than half-applied.`;
}

/** Whether a stored value is a reusable body this build can execute. */
export function isReusableNodeBody(value: unknown): value is ReusableNodeBody {
  if (typeof value !== 'object' || value === null) return false;
  const kind = Reflect.get(value, 'kind');
  if (kind === 'source') {
    const config = Reflect.get(value, 'config');
    return (
      isConnectorKind(Reflect.get(value, 'sourceKind')) &&
      typeof config === 'object' &&
      config !== null &&
      !Array.isArray(config)
    );
  }
  if (kind === 'sink') {
    const targetType = Reflect.get(value, 'targetType');
    return typeof targetType === 'string' && targetType.length > 0;
  }
  // Refused rather than defaulted, exactly as `isWorkflowNode` refuses a kind it
  // does not know: a body read back as something this build has no rule for
  // would be folded onto a node as nothing at all, and the node would then run
  // whatever was cached on it while claiming to be an instance of the library's.
  return false;
}

/**
 * The body a node is currently carrying, ready to be saved under a name.
 *
 * The other direction of {@link applyReusableNode}, and the reason
 * save-as-reusable cannot silently deep-copy: this is what gets stored, the node
 * keeps a `useId` pointing at it, and nothing anywhere duplicates a graph.
 *
 * Answers `undefined` for a kind that cannot be reusable rather than throwing,
 * because the caller is a route answering a person who pressed a button on a
 * node — {@link nodeKindIsReusable} is what a screen asks before offering it,
 * and the route repeats the question rather than trusting the screen asked.
 */
export function reusableNodeBodyOf(node: WorkflowNode): ReusableNodeBody | undefined {
  if (node.kind === 'source') {
    return {
      kind: 'source',
      sourceKind: node.sourceKind,
      connectionId: node.connectionId,
      config: node.config,
      secretEnvVar: node.secretEnvVar,
      mode: node.mode,
    };
  }
  if (node.kind === 'sink') {
    return { kind: 'sink', targetType: node.targetType, mode: node.mode };
  }
  return undefined;
}

/**
 * What a node's version discipline is, as a sentence a screen can render.
 *
 * Here rather than in the console for the reason `describeDurability`'s siblings
 * are: a screen that worked out its own wording would eventually describe
 * "follows the latest" as though it were a pin, which is the misunderstanding
 * this whole field exists to remove. One sentence, one place, and the console
 * renders it.
 */
export interface VersionPinCopy {
  pinned: boolean;
  label: string;
  detail: string;
}

export function describeVersionPin(version: number | undefined, subject: string): VersionPinCopy {
  if (version === undefined) {
    return {
      pinned: false,
      label: 'follows the latest',
      detail: `This node runs whatever ${subject} says today. An edit to it reaches this graph on the next run, with no new version of this graph and nothing in its diff — which is what you want when the point is that everybody moves together, and is worth pinning against when it is not.`,
    };
  }
  return {
    pinned: true,
    label: `pinned to v${version}`,
    detail: `This node runs v${version} of ${subject} and stays there while it is edited elsewhere. Moving to a newer version is an edit to this graph, so it has a diff and a version of its own. A pin to a version that has been superseded more than ${CATALOG_REVISION_LIMIT} times can no longer be produced, and the run fails saying so rather than quietly using the latest.`,
  };
}

/**
 * The same question about a whole graph: does it follow its latest save, or does
 * it run a version somebody chose?
 *
 * Shares {@link VersionPinCopy} and its two labels with
 * {@link describeVersionPin} deliberately. A console that said "pinned to v6"
 * about a transform node and invented different words for a graph would be two
 * vocabularies for one idea, and the reader would have to work out whether they
 * meant the same thing — which is the confusion the whole notion of a pin exists
 * to remove.
 *
 * The *detail* differs, and only where the facts do. Two of them:
 *
 * - A node's pin can outlive the revision it names, because `catalog_revision`
 *   is capped. A graph's cannot: releases are never evicted, precisely because
 *   the one a live pointer names is the graph production is running. So this
 *   copy makes no eviction caveat, and must not acquire one.
 * - Following the latest is *cheap* for a node — everybody moves together, which
 *   is often the point. For a graph it means editing is deploying, which is the
 *   hazard this field was added to remove. So the unpinned sentence here is a
 *   warning where the node's is a trade-off.
 */
export function describeLiveVersion(workflow: CatalogWorkflow): VersionPinCopy {
  if (workflow.liveVersion === undefined) {
    return {
      pinned: false,
      label: 'follows the latest',
      detail: `This graph runs whatever its latest save holds, currently v${workflow.version}. Editing it is therefore the same act as deploying it: the next scheduled window runs what was last saved, with nobody having decided that it should. Releasing a version and setting it live is what separates the two.`,
    };
  }
  return {
    pinned: true,
    label: `running v${workflow.liveVersion}`,
    detail:
      workflow.liveVersion === workflow.version
        ? `This graph runs the released v${workflow.liveVersion}, which is also its latest save. Editing it from here changes nothing about what runs until a new version is released and set live.`
        : `This graph runs the released v${workflow.liveVersion} while its latest save is v${workflow.version}. The edits since then are stored and are not running; setting a newer release live is what deploys them, and setting an older one live is a rollback.`,
  };
}

/**
 * Which side of an {@link WorkflowIfNode} a wire leaves by.
 *
 * **Two closed values rather than free-form labels**, which was the other design
 * and is worse in the one way that matters here: an unlabelled branch is a
 * branch that never runs, and a *misspelled* branch is one too. With a free
 * string, `thn` is a subtree that silently never executes and a graph that
 * validates perfectly; with these, it is refused at the boundary and is a type
 * error in the console. The failure a branch introduces is "nothing loaded and
 * nothing complained", so the vocabulary is the place to make it impossible.
 *
 * An N-way `switch` node was considered and is deliberately not this: it would
 * have to carry its own case list plus a default, the cases would have to be
 * validated against the labels, and an unmatched value would need a rule. That
 * is a different node, and it can be added later without changing this one —
 * because a boolean question is what a predicate answers, and an `if` is exactly
 * the shape of a boolean question.
 */
export const WORKFLOW_BRANCH_LABELS = ['then', 'else'] as const;

export type WorkflowBranchLabel = (typeof WORKFLOW_BRANCH_LABELS)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowBranchLabel(value: unknown): value is WorkflowBranchLabel {
  return WORKFLOW_BRANCH_LABELS.some((label) => label === value);
}

/**
 * One wire.
 *
 * No id of its own: duplicate edges are refused, so `from` and `to` together
 * already identify a wire, and an id would be a second identity that a canvas
 * could let drift from the pair that actually matters.
 *
 * **Order is meaningful.** A node with several inbound edges receives its
 * inputs in the order those edges appear in {@link CatalogWorkflow.edges}, and
 * that order is what the transform sees. It is preserved rather than sorted, and
 * it is part of the graph fingerprint: swapping two inputs to a join changes
 * what the load produces, so it is a new version of the graph.
 */
export interface WorkflowEdge {
  from: string;
  to: string;
  /**
   * Which branch of an {@link WorkflowIfNode} this wire leaves by.
   *
   * **Optional, and absent on every edge that existed before branches did.** An
   * edge with no label is a plain wire that always carries rows when its source
   * ran — which is what every stored edge is, so nothing about an existing graph
   * changes, including its fingerprint. The label is *required* on an edge
   * leaving an `if` and *refused* on any other, both by `validateWorkflow`: a
   * label on a wire nothing branches at would look like a decision and be
   * ignored, and an unlabelled wire out of an `if` has no branch to belong to.
   *
   * Several wires may share a label. An `if` whose `then` side fans out to two
   * nodes is ordinary fan-out that happens to be conditional; what is refused is
   * two wires between the *same pair*, which was already refused as a duplicate.
   */
  branch?: WorkflowBranchLabel;
}

/** Just the executable part of a workflow, for validating a canvas draft. */
export interface WorkflowGraph {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

/**
 * An authored graph of steps ending in one commit.
 *
 * Versioned the way {@link CatalogTransform} is, and for the same question: a
 * load that produced surprising numbers is investigated afterwards, and "what
 * ran" is the first thing asked. For a single-transform connector that means
 * the code; for a workflow it means the code *and* the wiring, so both the
 * graph version and the per-node transform versions are recorded on the run.
 *
 * **Only the latest shape is kept, and unlike a transform it is not
 * revisioned.** That asymmetry is a decision rather than an oversight, and this
 * is where somebody looking for the missing feature will look, so it is argued
 * here.
 *
 * A transform's code and a saved query's SQL are text a person typed, and
 * {@link CatalogRevision} archives text: two bodies, a line differ, done. A
 * graph is a structure. Its "body" would be JSON nobody wrote, and a text diff
 * over it is dominated by key order and canvas positions — it would report a
 * dragged box as a change to what the load does, which is the opposite of what
 * {@link workflowGraphHash} is careful to exclude. Diffing graphs is a graph
 * problem and deserves a screen that draws one, not a line differ pointed at
 * serialised nodes.
 *
 * The decisive reason is the counter. {@link version} is bumped on **draft**
 * edits deliberately — see the note on it — so that a run's `workflowVersion`
 * can never mean two different graphs. Archiving one body per version would
 * therefore store every autosave of a canvas somebody is still dragging boxes
 * around on, and under the per-subject cap that {@link CATALOG_REVISION_LIMIT}
 * imposes, that noise would evict the versions that actually ran. A counter
 * designed to be cheap to inflate and an archive designed to be bounded do not
 * compose; making them compose means keying the archive on behaviour rather than
 * on saves, which is what `graphHash` already is, and that is a different
 * feature from this one.
 *
 * So the limitation stays, stated plainly: an edited graph cannot be
 * reconstructed from an old run, only identified as different. A diff screen
 * answers for the code and the SQL and not for the wiring.
 */
/**
 * Whether this graph is still being drawn, or is something somebody declared
 * finished.
 *
 * The distinction exists because validation used to be the gate on *saving*, and
 * that made an unfinished graph unstorable: `saveWorkflow` refused anything
 * `validateWorkflow` had an issue with, so a canvas with one node on it could
 * not be written down at all and closing the tab lost it. Worse, it made the
 * canvas lie about ordinary work — clicking "+ Sink" produces a node that is
 * unreachable from any source and names no type, both true and both useless one
 * second after the click, because a just-added node is unwired by construction.
 *
 * So the gate moved rather than loosened. Validation is now the gate on
 * publishing, and the same `validateWorkflow` still decides — a draft is not a
 * graph that skipped the rules, it is a graph nobody has claimed is finished
 * yet. Everything that consumes a workflow asks for `ready`: a connector may
 * only point at one, and a promotion may only carry one. What crosses an
 * environment should be something a person declared done.
 */
export const WORKFLOW_STATUSES = [
  /**
   * Being drawn. Saves without validating, and cannot run, be scheduled, or be
   * promoted. An incomplete node here is the normal state rather than an alarm.
   */
  'draft',
  /**
   * Declared finished, and validated at the moment it was declared. This is the
   * only status a connector may point at and the only one a promotion carries.
   */
  'ready',
] as const;

export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

/** Same reason as {@link isConnectorKind}: one list, no second copy to drift. */
export function isWorkflowStatus(value: unknown): value is WorkflowStatus {
  return WORKFLOW_STATUSES.some((status) => status === value);
}

export interface CatalogWorkflow {
  id: string;
  name: string;
  description?: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  /** See {@link WORKFLOW_STATUSES}. A graph is `draft` until somebody publishes it. */
  status: WorkflowStatus;
  /**
   * Bumped whenever the graph's behaviour changes. Never on a rename or a move.
   *
   * Bumped on a **draft** edit too, which looks like exactly the inflation this
   * rule exists to prevent and is not. The counter's job is to make
   * {@link ConnectorRun.workflowVersion} answer "which shape ran": freezing it
   * while a graph is drafted would let a run recorded at v4 and a later run also
   * at v4 mean two different graphs, which is the one thing that field must
   * never do. Drafting therefore inflates a number nobody reads — cheap — rather
   * than making a number somebody does read ambiguous.
   */
  version: number;
  /** Fingerprint of the graph at this version. See {@link workflowGraphHash}. */
  graphHash: string;
  /**
   * Which released version a run of this graph gets when nobody names one.
   *
   * **Absent means follow the latest**, which is what every graph in every
   * deployment does today and what every existing graph keeps doing until
   * somebody points this at something. Absence is a real answer rather than a
   * state waiting to be filled in — the same stance {@link WorkflowCallNode}
   * takes from the other side, where a call that named no version would run
   * whichever one is registered when the load happens.
   *
   * Present, it names a {@link CatalogWorkflowRelease} — and from that moment
   * **editing this graph stops being deploying it**. A save bumps
   * {@link version} as it always did; the next scheduled window still runs the
   * released version this names, because a cron tick that executed whatever the
   * canvas happened to hold is a deploy nobody performed. Moving it is
   * {@link CatalogWorkflowReleaseStore.setLiveWorkflowVersion}, which is a
   * deliberate act by a named principal, and moving it *backwards* is the whole
   * of rollback.
   *
   * ## Why this is a column here and not a row in an environments table
   *
   * Because the row is already per-environment. Environments in this catalog are
   * physically isolated — one database each, see `catalog.environment.ts` — so
   * this `catalog_workflow` row exists once per environment already, and a
   * second dimension keyed on the environment id would be a table whose every
   * query filtered on a constant. The environment is the connection, and it has
   * been since environments were added.
   *
   * That is also why the field is not called `productionVersion`. "Production"
   * in this catalog is the *name of an environment* — see `CatalogEnvironment`
   * in `catalog.environment.ts` — so a column called that, on a row which
   * already lives inside exactly one environment, would read as naming a
   * different one.
   *
   * ## Why it does not cross a promotion
   *
   * `planPromotion` is explicit that version numbers do not cross: a version
   * counts edits made in the environment it lives in, so dev's v7 and
   * production's v7 are unrelated numbers. A pointer *to* a version inherits
   * that argument whole — carrying this field would point the target's live
   * pointer at whatever its own seventh edit happened to be. So
   * `PromotableWorkflow` does not carry it, and a promoted graph arrives
   * following the latest, exactly as a newly created one does.
   */
  liveVersion?: number;
  /**
   * The type the sink writes.
   *
   * Derived from the sink node and stored beside it anyway, which is normally a
   * smell. It is safe here precisely because validation guarantees exactly one
   * sink, so the two cannot disagree, and it buys the two things a JSON column
   * cannot: "which workflows write this type" as a query, and a cheap check when
   * a connector claims to write something else.
   */
  targetType: string;
  /**
   * Cron-ish, interpreted by whatever schedules it. Empty means manual only.
   *
   * **Authored here, on the graph, and nowhere else.** It used to live on the
   * connector, which was defensible while a connector was a thing somebody
   * created and is not now that one is minted: a schedule is a statement about
   * a pipeline, and the pipeline is the graph. The connector keeps a copy for
   * evidence — see {@link CatalogConnector.schedule} — and `ConnectorScheduler`
   * reads this field rather than that one, so there is one authority.
   *
   * Only a `ready` graph is scheduled. A draft carrying a cron is a load nobody
   * declared finished, and the scheduler says so out loud rather than skipping
   * it quietly; that silence is the exact shape of the incident this field's
   * predecessor caused.
   */
  schedule?: string;
  /**
   * Whether this graph runs at all.
   *
   * Both halves of the old `isScheduled` test now live on the workflow, because
   * splitting them across two rows is what made "my connector is enabled but
   * nothing runs" a question with two places to look. Defaults true: a graph
   * somebody went to the trouble of publishing is one they meant to run.
   */
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * How a workflow run is executed here.
 *
 * `CATALOG_DURABLE` is `own`, `attach` or `off`, so a deployment may genuinely
 * have no engine, and the model must not pretend otherwise. A workflow that
 * appeared checkpointed and was not would be the same silent no-op this codebase
 * already had to remove once, when connectors carried a `schedule` field that
 * nothing read for months.
 */
export const WORKFLOW_EXECUTION_MODES = [
  /**
   * Each node is a durable step. A ten-node graph that fails at node seven
   * resumes at node seven, because the six before it have checkpoints.
   */
  'durable',
  /**
   * The whole graph runs inside one call. It still runs, and it still commits
   * atomically at the sink — but a failure at node seven re-runs node one.
   */
  'inline',
] as const;

export type WorkflowExecutionMode = (typeof WORKFLOW_EXECUTION_MODES)[number];

export function isWorkflowExecutionMode(value: unknown): value is WorkflowExecutionMode {
  return WORKFLOW_EXECUTION_MODES.some((mode) => mode === value);
}

/**
 * What this deployment can actually do with a workflow, in words a UI can print.
 *
 * Reported by the host rather than stored on the workflow, because it is a
 * property of the pods that are running, not of the graph: the same workflow is
 * checkpointed on a worker with `CATALOG_DURABLE=own` and not on an API pod with
 * it off. A console that says "resumes where it failed" on a deployment that
 * cannot is worse than one that says nothing.
 */
export interface CatalogWorkflowCapabilities {
  mode: WorkflowExecutionMode;
  /** Why. Something like `CATALOG_DURABLE=off on this pod, so runs restart.` */
  detail: string;
}

/**
 * A handle to rows a node produced. **This is the only thing that crosses a
 * step boundary.**
 *
 * Not a style preference — a measurement. `durable_step_checkpoints` persists
 * each step's input and output as JSON, so a node contract that passed rows
 * would write the entire intermediate dataset into the durable store once per
 * node, ten times over for a ten-node graph, and a replay would then read it all
 * back. The existing connector step already gets this right by returning
 * `{ runId, fetched, written }` — counters, not data — and this keeps that
 * property while adding chaining.
 *
 * Every field here is O(1) in the size of the dataset. There is deliberately no
 * column list, no sample and no schema: all three grow with the data or with the
 * source's shape, and all three are recoverable by reading the stage itself.
 *
 * The rows live in the stage store ({@link CatalogStageStore}), addressed by
 * `(runId, nodeId, batch)` — the same `(snapshot, batch)` addressing the
 * warehouse already uses, and idempotent for the same reason: a retried step
 * re-sends its batches and each one replaces itself rather than appending a
 * second copy.
 */
export interface WorkflowStageRef {
  runId: string;
  nodeId: string;
  /** Batches written, numbered 1..`batches`. Zero means the node produced nothing. */
  batches: number;
  rowCount: number;
}

/** What a node step receives. Ids and handles; never rows. */
export interface WorkflowNodeStepInput {
  workflowId: string;
  workflowVersion: number;
  /** The connector run this belongs to, which is also the snapshot id. */
  runId: string;
  nodeId: string;
  principalId: string;
  /**
   * The stages this node reads, in the order its inbound edges appear in the
   * graph. Empty for a source node, which reads from a system instead.
   */
  inputs: WorkflowStageRef[];
  /**
   * The operator's reason for expecting this load to lose rows. Read only by
   * the sink, and absent on every scheduled run by construction.
   *
   * On the step input rather than fetched at the sink because a durable step
   * has to be a pure function of what was checkpointed — see the note where
   * this is passed in `CatalogWorkflowRunWorkflow`.
   */
  expectShrink?: string;
}

/** What a node step returns. Also ids and counters. */
export interface WorkflowNodeStepOutput {
  nodeId: string;
  /**
   * Where this node put its rows, for its successors to read. Absent on a sink,
   * which commits instead of staging.
   */
  output?: WorkflowStageRef;
  /** A sink's commit: the snapshot that became live, and its total row count. */
  committed?: { snapshotId: string; rowCount: number };
  /** Which transform version ran, for a transform node. */
  transformVersion?: number;
  /**
   * Which branch an `if` node took, for an `if` node.
   *
   * **On the step's output, which is the whole mechanism.** A step's output is
   * what the durable engine checkpoints and hands back on replay without running
   * the step again, so putting the evaluated branch here means the decision is
   * made exactly once, in the run's own history, and every later turn reads the
   * recorded one. A body that asked the predicate itself would be re-evaluating
   * a pod-local fact on a pod that may not be the same one.
   */
  branch?: WorkflowBranchLabel;
  rows: number;
  /**
   * What a {@link WorkflowFilterNode} was handed, against `rows` above, which is
   * what it passed on. See {@link WorkflowNodeOutcome.rowsIn}: it travels on the
   * step's output so that a replayed node reports the same drop the first
   * attempt did, rather than reporting nothing because it was not re-run.
   */
  rowsIn?: number;
  elapsedMs: number;
  /**
   * The one thing here that is not a counter, and the one exception worth
   * making: logs are what an operator reads when a node misbehaves, and a
   * checkpoint that dropped them would send them back to re-running the load to
   * find out what it said. Bounded on both axes — a caller must cap the count
   * and the line length before returning, the way the connector runner already
   * caps at fifty lines.
   */
  logs: string[];
}

/**
 * The number in {@link WorkflowCallEnvelope.contract}.
 *
 * A version on the *shape the catalog sends*, separate from the version of the
 * workflow being called, because the two change for different reasons and a
 * callee written against one has to be able to say which. A callee that reads
 * this and does not recognise it should refuse rather than guess — a failed
 * child is a failed node with a name attached, and a guess is a load nobody can
 * account for.
 */
export const WORKFLOW_CALL_CONTRACT = 1;

/**
 * What a {@link WorkflowCallNode} hands its child.
 *
 * One documented shape, and the whole of what the catalog promises a callee.
 * Everything the catalog knows sits under `catalog`, and everything the author
 * typed sits under `input`, so a parameter called `runId` cannot ever shadow
 * the run id — which is the kind of collision that only shows up in production
 * on somebody else's graph.
 *
 * Handles, never rows: `inputs` names the stages this node's inbound edges
 * produced, in edge order, and the rows themselves stay in the stage store
 * addressed by `(runId, nodeId, batch)` — one row per batch, keyed
 * `runId#nodeId#batch`. A callee in another SDK reads them from there. Passing
 * the rows would write the whole intermediate dataset into
 * `durable_step_checkpoints` as the child's input, once per call and again on
 * every replay, which is the measurement {@link WorkflowStageRef} exists for.
 */
export interface WorkflowCallEnvelope {
  catalog: {
    /** {@link WORKFLOW_CALL_CONTRACT} at the time the call was made. */
    contract: number;
    /** The catalog run, which is also the snapshot id and the stage key. */
    runId: string;
    /** The calling node. Also the id any rows for the graph must be staged under. */
    nodeId: string;
    workflowId: string;
    /** The **graph's** version, not the callee's. See {@link WorkflowCallNode.callVersion}. */
    workflowVersion: number;
    principalId: string;
    /** The stages this node reads, in inbound-edge order. Empty for a call with no input. */
    inputs: WorkflowStageRef[];
  };
  /** {@link WorkflowCallNode.config}, verbatim. Opaque to the catalog. */
  input: Record<string, unknown>;
}

/** What a called workflow may say it staged. Both counts, or neither. */
export interface WorkflowCallOutput {
  /** Batches written under `(runId, nodeId, 1..batches)`. */
  batches: number;
  rowCount: number;
}

/**
 * Read a child's return value as staged rows — or as nothing, or refuse it.
 *
 * Three answers rather than two, because a call has two legitimate purposes and
 * they must not be confused with a bug:
 *
 * - `undefined` — the child returned nothing this graph can read rows from. A
 *   perfectly ordinary outcome for a workflow called for its effect, and the
 *   node reports zero rows, out loud, in its logs. It is not silently treated
 *   as success-with-data: a full sink that then receives nothing refuses to
 *   commit an empty snapshot, which is the loud end of this path.
 * - a {@link WorkflowCallOutput} — the child staged rows for this node.
 * - a **throw** — the child answered with `batches`/`rowCount` that are not
 *   usable counts. Half a contract is a bug in the callee, and reading it as
 *   "no rows" would turn that bug into a load that quietly came out short.
 *
 * The catalog cannot check any of this before the graph runs; there is no
 * schema for a workflow's output anywhere in the durable contract, and no way
 * to reach one if there were. So the check is here, at the one moment the
 * answer exists, and it names what it saw.
 *
 * ## Not called at all for a plain call, which is a decision and not an omission
 *
 * A plain call is handed no run id and no node id, so its callee could not have
 * staged anything under `(runId, nodeId, batch)` even if it wanted to. Running
 * this over its answer would be worse than pointless in both directions: a
 * callee that happens to return `{batches, rowCount}` meaning something else
 * entirely would have this graph go and read a stage that does not exist, and a
 * callee returning one of the two would fail the node over a key it was never
 * told about. So the plain path reports zero rows unconditionally and reads
 * nothing — see `WorkflowRunnerService.callOutput`, which is where that is
 * enforced rather than merely intended.
 */
export function readWorkflowCallOutput(value: unknown): WorkflowCallOutput | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const batches = Reflect.get(value, 'batches');
  const rowCount = Reflect.get(value, 'rowCount');
  if (batches === undefined && rowCount === undefined) return undefined;
  if (!isCount(batches) || !isCount(rowCount)) {
    throw new Error(
      `It answered with batches=${describeCount(batches)} and rowCount=${describeCount(
        rowCount,
      )}. A workflow that stages rows for a call node returns both as whole numbers of at least zero; returning one of them, or a value that is not a count, would leave this node to guess how much of the stage to read.`,
    );
  }
  return { batches, rowCount };
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function describeCount(value: unknown): string {
  return value === undefined ? 'nothing' : JSON.stringify(value);
}

/**
 * One workflow a call node could name.
 *
 * ## What this used to say, and what changed
 *
 * This shape was declared with nothing producing it, because a picker needs a
 * list and no list existed. The durable engine could answer
 * `workflowBody(name, version)` for the process asking and nothing more, and a
 * missing body is ambiguous by construction: it equally means "not registered",
 * "registered through `registerRemote` against another SDK", or "a group
 * resolved by convention against a live worker". A list inferred from that
 * would have omitted precisely the cross-SDK workflows this node exists to
 * call, and would have omitted them silently.
 *
 * `@dudousxd/nestjs-durable-core` **0.65.0** closed that with
 * `WorkflowEngine.announcedWorkflows()`: live workers publish what they can
 * execute on the worker-descriptor keyspace, and every pod folds the same
 * published statements, so the answer no longer depends on which replica
 * served the request. That is what fills this shape now — see
 * `WorkflowLauncher.callableWorkflows` in `@dudousxd/nestjs-catalog-pipeline`
 * for the adapter, and keep three properties of the aggregate in mind, because
 * every field below exists to carry one of them:
 *
 * - **It is what is runnable, not what is known about.** The announcer is
 *   always the process that CONSUMES the queue, so a `registerRemote` entry is
 *   never announced by the engine that declared it. An operator running bodies
 *   inline with no queue announces nothing at all — its workflows are real and
 *   startable, and simply not in this list.
 * - **It is a snapshot.** An announcement lives on a descriptor key with the
 *   worker-heartbeat TTL, so a worker that dies takes its entries with it
 *   within about one beat. Nothing built on this should be cached past that,
 *   and nothing should present it as authoritative-forever.
 * - **Disagreements are kept, not merged.** Two live workers may claim the same
 *   `name@version` from different groups. The aggregate refuses to pick a
 *   winner, and so does this shape: see {@link disagreements}.
 *
 * One entry per **version**, never per name — a picker that listed names and
 * resolved the version for you would undo the pin the call node exists for.
 */
export interface CallableWorkflowRef {
  name: string;
  /**
   * How strong the fleet's claim about this entry is, mirroring durable core's
   * `AnnouncementEvidence` rather than re-deriving it.
   *
   * - `'declared'` — a live worker published a descriptor naming this workflow,
   *   so everything populated here was stated by that worker.
   * - `'observed'` — nobody described it. What exists is a live routing token of
   *   this name, which is exactly the condition convention routing uses, so the
   *   name IS reachable — and nothing else is known: no version, no origin, no
   *   runtime, and no assurance the token serves a workflow rather than a step
   *   handler of the same name. A live queue, not a promise.
   *
   * Carried because the two tiers answer a question a picker cannot otherwise
   * put: **will a pin on this name mean anything?** An `'observed'` entry never
   * declares a version, so a version typed against it is compared, at run time,
   * against the engine's routing default — the run comes back tagged
   * `version:undeclared` and `checkCall` reports the pin as unverified rather
   * than kept. Absent when the deployment answering predates the distinction.
   */
  evidence?: 'declared' | 'observed';
  /**
   * The version to pin, and **absent is a real answer**.
   *
   * A worker that has not been upgraded announces a bare name with no version
   * and no group — or announces nothing at all and is here on its heartbeat
   * alone ({@link evidence} `'observed'`). Silence is not a claim, so no version
   * is invented for it from another announcer's — and an entry without one
   * cannot satisfy the pin, which is why {@link callableWorkflowBlock} refuses
   * it rather than letting a picker offer a name that would run whatever is
   * newest on the day it runs.
   */
  version?: string;
  /** What it does, if the deployment publishes one. Shown beside the name. */
  description?: string;
  /**
   * The worker group its turns are dispatched to, when the live announcers
   * agree on exactly one. The signal that says "this one's body is not in this
   * process" — a Python workflow, or a separate TS worker — which is precisely
   * what a caller cannot otherwise tell from a missing body.
   *
   * Absent means either nobody stated one or the announcers disagree, and those
   * two are not the same: the second puts a `group` entry in
   * {@link disagreements} and the first does not.
   */
  group?: string;
  /**
   * How many live workers announce it. `1` is a single point of failure, and it
   * is never `0` — an entry exists only because somebody announced it.
   */
  workers?: number;
  /**
   * The axes the live announcers do not agree on, empty or absent when they
   * speak with one voice. Carried rather than resolved: the registry refuses to
   * guess and so does everything downstream of it.
   */
  disagreements?: CallableWorkflowDisagreement[];
}

/**
 * One axis on which the live announcers of a workflow differ.
 *
 * Mirrors the durable engine's own `Disagreement` rather than re-deriving it,
 * and `values` holds every distinct **declared** value: an announcer that stated
 * nothing on the axis contributes nothing, because silence is not a claim.
 */
export interface CallableWorkflowDisagreement {
  axis: 'group' | 'origin' | 'requires' | 'onError';
  values: string[];
}

/**
 * Why an announced entry must not be committed onto a call node, or `undefined`
 * when it can be.
 *
 * Pure and exported from the browser entry point as well as this one, for the
 * reason {@link validateWorkflow} is: the canvas that greys the option out and
 * anything server-side that reasons about the same list must apply *the same*
 * rule. A picker with its own copy of it is a picker that eventually offers
 * something the rest of the system considers unusable.
 *
 * Two refusals, and they are refusals rather than warnings because in both cases
 * committing the entry would write a node whose meaning nobody can state:
 *
 * - `no-version` — nothing live states a version for this name, either because an
 *   un-upgraded worker announced a bare name or because nobody described it at
 *   all and it is here on its heartbeat ({@link CallableWorkflowRef.evidence}
 *   `'observed'`). The call node's whole point is the pin; a node holding a name
 *   and no version follows whatever gets deployed next, which is the failure the
 *   version field exists to prevent. The name is still perfectly typeable by hand
 *   *with* a version the author knows — and the message says what that costs,
 *   because a version typed against a callee that declares none is compared at run
 *   time against the engine's routing default and comes back reported as
 *   unverified, not as kept. That is the one thing an author choosing a pin from
 *   this list could not otherwise find out until a load ran.
 * - `ambiguous-group` — two live workers claim this exact `name@version` from
 *   different groups. Two groups means two queues, and nothing here can know
 *   which one a run would land on, so the two bodies may not even be the same
 *   code. Picking one on the author's behalf would be acting on a claim nobody
 *   made.
 *
 * A disagreement on `origin` or `requires` is deliberately **not** a refusal. It
 * is worth showing — two packages declaring one name is a mess somebody should
 * clean up — but it does not change which queue the run goes to, and refusing on
 * it would block a pin that is otherwise exactly determined.
 */
export interface CallableWorkflowBlock {
  code: 'no-version' | 'ambiguous-group';
  /** A full sentence, addressed to whoever is looking at the picker. */
  message: string;
}

export function callableWorkflowBlock(ref: CallableWorkflowRef): CallableWorkflowBlock | undefined {
  const version = typeof ref.version === 'string' ? ref.version.trim() : '';
  if (version.length === 0) {
    // The two tiers differ in what they can even be asked, so they get their own
    // sentence rather than one that fits neither: an `'observed'` entry has no
    // descriptor at all behind it, and calling that "not upgraded to publish its
    // registrations in full" would overstate what was seen.
    const seen =
      ref.evidence === 'observed'
        ? `Nothing describes "${ref.name}" — it is here because a live queue of that name exists, which is what an engine routes a call on and all it knows. No version, no origin and no runtime were stated, and not even that the queue serves a workflow rather than a step handler of the same name.`
        : `A live worker announces "${ref.name}" without saying which version it runs, which is what a worker announces before it has been upgraded to publish its registrations in full.`;
    return {
      code: 'no-version',
      message: `${seen} A name with no version cannot be pinned, so this cannot be chosen — type the name and the version you mean. Be aware of what that pin is worth: with nothing declaring a version, a run of it carries the engine's routing default and the load reports the pin as unverified rather than kept, until the worker serving it publishes one.`,
    };
  }
  const groups = ref.disagreements?.find((entry) => entry.axis === 'group')?.values ?? [];
  if (groups.length > 1) {
    return {
      code: 'ambiguous-group',
      message: `Live workers announce ${ref.name}@${version} from ${groups.length} different groups (${groups.join(', ')}), so nothing can say which queue a run would be dispatched to — or whether the two are even the same code. This cannot be chosen until the deployment stops claiming it twice.`,
    };
  }
  return undefined;
}

/** Every way a graph can be refused. Exported so a canvas can key off the code. */
export const WORKFLOW_ISSUE_CODES = [
  'empty',
  'invalid-node-id',
  'duplicate-node-id',
  'edge-endpoint-missing',
  'self-edge',
  'duplicate-edge',
  'cycle',
  'no-source',
  'source-has-input',
  'no-sink',
  'duplicate-sink-type',
  'sink-has-output',
  'unreachable',
  'dead-end',
  'transform-not-named',
  /**
   * A `catalog` source that does not say which object type it reads.
   *
   * The sibling of `transform-not-named`, and it earns a code of its own for the
   * reason that one has one: the field is the *whole* of what the node does, and
   * a node missing it fails inside a durable step halfway through a load rather
   * than on the canvas. Refused rather than defaulted — there is no sensible
   * type to guess, and guessing would read somebody else's data.
   */
  'source-type-not-named',
  /**
   * A `catalog` source whose named snapshot is not a name — a relative
   * reference, or something that could match several loads.
   *
   * Its own code rather than part of `source-type-not-named`, because the node
   * is not missing anything: it names a type and it names a snapshot, and the
   * snapshot is the wrong *kind* of thing. See {@link catalogSnapshotRefusal}
   * for both mistakes and why one graph must not be able to make either.
   */
  'source-snapshot-not-an-id',
  'call-not-named',
  /**
   * A plain call wired into something. See {@link WORKFLOW_CALL_MODES}: a plain
   * call is told no run id and no node id, so it has nowhere to stage rows and
   * always passes on none — and every node that can sit downstream of a call
   * consumes rows and nothing else.
   */
  'call-plain-has-output',
  'if-not-named',
  'if-threshold-invalid',
  'if-needs-one-input',
  'branch-not-labelled',
  'branch-on-plain-edge',
  'filter-predicate-invalid',
  'filter-narrows-unacknowledged',
  'filter-narrows-nothing',
  /**
   * A rename whose map cannot be stored: empty, too big, or naming a target that
   * is not a column name or that two source columns share. Every one of those is
   * detectable from the node alone, which is the point of the node — see
   * {@link renameColumnRefusals} for the sentences.
   */
  'rename-invalid',
  /**
   * An aggregate this service will not store: grouping on nothing or on a name
   * a column cannot have, computing nothing, two aggregates sharing an output
   * name, a function this build cannot compute, a separator on something that
   * does not join.
   *
   * Every one of those is decidable from the node alone, and every one of them
   * is silent if it is let through — the two worst being an empty `groupBy`,
   * which commits exactly one row whether the source held everything or nothing,
   * and an empty `aggregates`, which drops every column the node does not group
   * on. See {@link aggregateRefusals} for the sentences.
   */
  'aggregate-invalid',
  /**
   * A lookup whose configuration cannot be stored: no key on one side or the
   * other, no fields, too many, or a target that is not a column name, that two
   * reference columns share, or that would overwrite the key. All from the node
   * alone — see {@link lookupConfigRefusals} for the sentences.
   */
  'lookup-invalid',
  /**
   * A lookup whose `reference` does not name one of its inbound edges.
   *
   * A code of its own rather than part of `lookup-invalid`, because it is a fact
   * about the *graph* and points at two boxes: this node and, when it exists, the
   * node it wrongly names. It is also the one lookup mistake that produces a
   * green run — with no reference rows to hold, every row comes out enriched with
   * nulls and the load commits.
   */
  'lookup-reference-not-wired',
  /**
   * A lookup with nothing wired in but its reference. The reference is held as a
   * map and never passed on, so the node produces no rows and a full-mode sink
   * below it commits an empty snapshot over what is published.
   */
  'lookup-nothing-to-enrich',
  /**
   * A node naming a column that nothing upstream can produce.
   *
   * The one thing a declarative rename buys the *validator*, and it is the whole
   * reason the node is data rather than code. A rename with
   * `unnamed: 'drop'` has an output column set that is known exactly from its
   * config — its targets, and nothing else, whatever it was handed. So a filter
   * or a second rename downstream of one, naming a column outside that set, is
   * provably wrong at the moment the graph is saved instead of at the moment the
   * load comes out empty.
   *
   * Reported only where the set is *closed*. See {@link workflowKnownColumns}
   * for exactly how far that reaches and for what it deliberately does not
   * claim.
   */
  'column-not-produced',
  /**
   * A version pin that is not a version — `0`, `2.5`, `"3"`, `-1`.
   *
   * One code for both pins, because they are one mistake: a threshold that
   * cannot name a version can only ever fail to resolve, and it fails inside a
   * durable step halfway through a load rather than on the canvas. The same
   * argument `if-threshold-invalid` makes one field along.
   */
  'version-pin-invalid',
] as const;

export type WorkflowIssueCode = (typeof WORKFLOW_ISSUE_CODES)[number];

export interface WorkflowValidationIssue {
  code: WorkflowIssueCode;
  /**
   * The nodes this is about. Always populated except for the whole-graph
   * issues, because "this workflow is invalid" is not something anyone can act
   * on — the message has to name the box to go and look at.
   */
  nodeIds: string[];
  /** Already a full sentence, addressed to whoever drew the graph. */
  message: string;
}

/**
 * Everything that makes a graph unrunnable, in one pure function.
 *
 * Pure and dependency-free on purpose, and exported from the browser entry point
 * as well as the server one, so the canvas and the store run *the same*
 * validator. A canvas that validates against its own copy of these rules and a
 * server that validates against another is a canvas that eventually lies —
 * either by refusing something the server would accept, or, far worse, by
 * accepting something the server then rejects at run time, halfway through a
 * load. The server still calls this itself: shared code is not the same as
 * trusted input, and the store must refuse a graph that arrived by curl.
 *
 * Structural problems are reported alone. Reachability computed over edges that
 * point at nodes which do not exist produces a second page of consequences, and
 * burying the one real problem under them is how a validation message stops
 * being read.
 *
 * `knowledge` is optional and adds only refusals that could not otherwise be
 * made: with it, a filter or a rename below a `catalog` source can be told it
 * names a column the published type does not have. Omitting it is a supported
 * call and the answer is a subset, never a different one — see
 * {@link WorkflowColumnKnowledge}. The pure, dependency-free promise this
 * function opens with is unchanged: the lookup is the caller's, and this reaches
 * nothing.
 */
export function validateWorkflow(
  graph: WorkflowGraph,
  knowledge?: WorkflowColumnKnowledge,
): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const nodes = graph.nodes ?? [];
  const edges = graph.edges ?? [];

  if (nodes.length === 0) {
    return [
      {
        code: 'empty',
        nodeIds: [],
        message:
          'This workflow has no nodes. Running it would commit an empty snapshot over whatever is live, so it is refused rather than saved as something that looks runnable.',
      },
    ];
  }

  const byId = collectNodesById(nodes, issues);
  checkEdges(edges, byId, issues);

  // Reachability and cycles are only meaningful once the graph is structurally
  // sound. See the note on this function.
  if (issues.length > 0) return issues;

  const { outgoing, incoming } = buildAdjacency(nodes, edges);
  const originators = nodes.filter(originatesRows);
  // Deliberately a *different* set from `originators` — see `runsWithoutInput`.
  const roots = nodes.filter(runsWithoutInput);
  const sinks = nodes.filter((node): node is WorkflowSinkNode => node.kind === 'sink');

  checkNodeWiring(nodes, incoming, outgoing, issues);
  // After `checkEdges` has returned, so every id named by an edge is a node that
  // exists and this cannot report a reference whose real problem is a wire
  // pointing at something deleted.
  checkLookupWiring(nodes, incoming, byId, issues);
  checkEndpoints(originators, sinks, issues);
  checkBranches(edges, byId, issues);
  checkPlainCallOutputs(nodes, outgoing, byId, issues);
  // `roots` rather than `originators`, because this walks the graph forwards to
  // find which sinks a filter can narrow and a plain call is a perfectly
  // ordinary ancestor of nothing at all — it just never contributes rows.
  checkFilterNarrowing({ nodes, edges }, roots, outgoing, issues);

  const looped = findCycle(nodes, incoming, outgoing);
  if (looped) {
    issues.push({
      code: 'cycle',
      nodeIds: looped,
      message: `These nodes form a cycle: ${looped.join(' → ')}. A graph that loops has no order to run in and no point at which the load is finished, so it is refused rather than run until something times out.`,
    });
    // Reachability over a cyclic graph reports nodes as unreachable that are
    // only unreachable *because* of the cycle, which points at the wrong boxes.
    return issues;
  }

  checkReachability(nodes, roots, sinks, incoming, outgoing, issues);
  // After the cycle check has returned, so the walk it does cannot meet a loop
  // on a graph this function has already accepted as acyclic.
  checkColumnsProduced({ nodes, edges }, issues, knowledge);

  return issues;
}

/**
 * A plain call may not feed anything, and this is where that is refused.
 *
 * ## The rule, stated once
 *
 * **A call node in `plain` mode must have no outbound edge.** Not "must not feed
 * a sink", not "must not be the only thing feeding a sink" — no outbound edge at
 * all, and the reason it collapses that far is that there is no weaker version
 * of it that means anything. Every node kind that can sit downstream of a call —
 * transform, if, filter, sink — consumes rows and *only* rows. There is no
 * ordering-only wire in this model. So "a plain call with downstream nodes
 * expecting rows" and "a plain call with an outbound edge" are the same set.
 *
 * ## How it lands against the rest of the validator
 *
 * Three rules had to move for this one to be statable, and each moved in a way
 * that is narrower than it looks:
 *
 * - **`no-source`.** A plain call is no longer something that "reads": see
 *   {@link originatesRows}. Without that, a graph of `plain call → sink` would
 *   have passed the check that a graph has something producing rows, and then
 *   committed an empty snapshot over whatever was live. It is refused here
 *   first, and would be refused by `no-source` even if this check were deleted.
 * - **`dead-end` — every path reaches the sink.** A plain call reaches no sink
 *   by construction, so it is exempt, and the exemption is exactly one node
 *   wide: nothing can be *behind* a plain call, because a plain call has no
 *   outbound edge, so no other node's route to the sink can run through one.
 *   The message `dead-end` carries is "it would be computed and thrown away",
 *   and that is precisely what a plain call is not — its effect is the point,
 *   and it has already happened by the time the sink commits.
 * - **the one-sink rule.** Untouched. A graph still needs a sink and still needs
 *   something that originates rows, and a plain call is now neither, so plain
 *   calls cannot be a graph on their own — the rows come from a source or from
 *   an envelope call, exactly as before.
 *
 * What a legal plain call looks like, then: `source → sink` with `source →
 * plainCall` beside it — the effect runs after the source and the load commits
 * the source's rows — or a plain call with nothing wired to it at all, which
 * runs at some point in the topological order and is reported like any other
 * node. Wiring a source into a plain call that is the source's *only* outbound
 * edge is still refused, by `dead-end`, pointed at the source: those rows really
 * would be fetched and dropped.
 */
function checkPlainCallOutputs(
  nodes: readonly WorkflowNode[],
  outgoing: ReadonlyMap<string, string[]>,
  byId: ReadonlyMap<string, WorkflowNode>,
  issues: WorkflowValidationIssue[],
): void {
  for (const node of nodes) {
    if (node.kind !== 'call' || workflowCallMode(node) !== 'plain') continue;
    const fed = outgoing.get(node.id) ?? [];
    if (fed.length === 0) continue;
    issues.push({
      code: 'call-plain-has-output',
      nodeIds: [node.id, ...fed],
      message: `Call node "${node.name}" (${node.id}) is a plain call and is wired into ${listNodes(
        fed,
        byId,
      )}, which cannot work. A plain call sends this node's parameters to ${
        node.callName || 'the workflow it calls'
      } verbatim and nothing else — no run id and no node id — so the workflow it calls is told no key to write rows under and this node always passes on zero. Everything downstream would run on an empty input and the load would commit an empty snapshot without anything failing. Unwire it: a plain call is run for its effect, and something else in this graph produces what gets committed. If the workflow you are calling is meant to produce rows for this graph, it needs the envelope instead, which is what tells it where to put them.`,
    });
  }
}

/** `"a" (n1) and "b" (n2)`, for a message that has to name several boxes. */
function listNodes(ids: readonly string[], byId: ReadonlyMap<string, WorkflowNode>): string {
  return ids
    .map((id) => {
      const node = byId.get(id);
      return node ? `"${node.name}" (${id})` : `"${id}"`;
    })
    .join(' and ');
}

/**
 * Whether a node can produce rows without anything wired into it.
 *
 * A source obviously can. An **envelope call** node can too, and this is the one
 * rule the `call` kind changes rather than extends: the workflow it hands off to
 * may itself read from a system, so a graph of `call → sink` is a real pipeline
 * and refusing it for having "no source" would be false. What is not weakened is
 * that a graph still needs *something* that originates rows and *something*
 * that commits them — a graph of transforms alone is still refused.
 *
 * A **plain** call is not one of them, and that is the load-bearing half of this
 * function now. A plain call is told no run id and no node id, so it has no key
 * to stage rows under and cannot produce any — see {@link WORKFLOW_CALL_MODES}.
 * Counting it here would let `plain call → sink` past `no-source` and commit an
 * empty snapshot over whatever was live, which is the exact silence this file is
 * arranged against.
 *
 * ## This used to be the reachability root set as well, and no longer is
 *
 * It said so, and the reason it gave was that it made the root set conservative.
 * The plain mode splits the two questions, because the answers genuinely differ:
 * a plain call **runs** with nothing wired into it (so it is a root, and calling
 * it unreachable would be false — it would run) and **produces nothing** (so it
 * is not something that reads). One function answering both would have to be
 * wrong about one of them. See {@link runsWithoutInput} for the other half.
 */
function originatesRows(node: WorkflowNode): boolean {
  if (node.kind === 'source') return true;
  return node.kind === 'call' && workflowCallMode(node) === 'envelope';
}

/**
 * Whether a node runs whether or not anything is wired into it.
 *
 * The root set for reachability, which used to be {@link originatesRows} and is
 * now its own question — see the note there. Every call node is one of these,
 * both modes: a call with no inbound edge sits at in-degree zero in the
 * topological order and is dispatched like anything else, so reporting it as
 * "not reachable from any source, so it would never run" would be a message that
 * is simply untrue.
 *
 * Every call node rather than only the unwired ones, for the reason the old
 * function gave: it keeps a mid-graph call node from making everything
 * downstream of it look unreachable when its own upstream is fine.
 */
function runsWithoutInput(node: WorkflowNode): boolean {
  return node.kind === 'source' || node.kind === 'call';
}

/** Whether this node is a call that can never hand rows back to the graph. */
function isPlainCall(node: WorkflowNode): boolean {
  return node.kind === 'call' && workflowCallMode(node) === 'plain';
}

/**
 * Index the nodes by id, reporting the ids that cannot be used as one.
 *
 * A node with an unusable id is still indexed, deliberately. Leaving it out
 * would make every edge touching it report a *missing node* as well, which
 * sends the reader looking for a node they can see on the canvas. One problem,
 * one message.
 */
function collectNodesById(
  nodes: readonly WorkflowNode[],
  issues: WorkflowValidationIssue[],
): Map<string, WorkflowNode> {
  const byId = new Map<string, WorkflowNode>();

  for (const node of nodes) {
    if (!WORKFLOW_NODE_ID_PATTERN.test(node.id)) {
      issues.push({
        code: 'invalid-node-id',
        nodeIds: [node.id],
        message: `Node id "${node.id}" is not usable. Ids may be 1-64 characters of letters, digits, underscore or hyphen: the id becomes a durable step name and part of the key its staged rows are stored under, and neither can carry arbitrary text safely.`,
      });
    }
    if (byId.has(node.id)) {
      issues.push({
        code: 'duplicate-node-id',
        nodeIds: [node.id],
        message: `Two nodes share the id "${node.id}". Edges name nodes by id, so a duplicate makes every wire touching it ambiguous.`,
      });
      continue;
    }
    byId.set(node.id, node);
  }

  return byId;
}

/** Wires that name a node which is not there, loop back on themselves, or repeat. */
function checkEdges(
  edges: readonly WorkflowEdge[],
  byId: ReadonlyMap<string, WorkflowNode>,
  issues: WorkflowValidationIssue[],
): void {
  const seenEdges = new Set<string>();

  for (const edge of edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) {
      const missing = byId.has(edge.from) ? edge.to : edge.from;
      issues.push({
        code: 'edge-endpoint-missing',
        nodeIds: [edge.from, edge.to],
        message: `The edge "${edge.from}" → "${edge.to}" names node "${missing}", which is not in this workflow. It was most likely deleted while the wire stayed behind.`,
      });
      continue;
    }
    if (edge.from === edge.to) {
      issues.push({
        code: 'self-edge',
        nodeIds: [edge.from],
        message: `Node "${edge.from}" is wired to itself, which has no order to run in.`,
      });
      continue;
    }
    const key = `${edge.from}\0${edge.to}`;
    if (seenEdges.has(key)) {
      issues.push({
        code: 'duplicate-edge',
        nodeIds: [edge.from, edge.to],
        message: `Node "${edge.from}" is wired into "${edge.to}" twice, so "${edge.to}" would receive the same rows twice and silently double its input.`,
      });
      continue;
    }
    seenEdges.add(key);
  }
}

/** Both directions of the edge list, with an entry for every node. */
function buildAdjacency(
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
): { outgoing: Map<string, string[]>; incoming: Map<string, string[]> } {
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();

  for (const node of nodes) {
    outgoing.set(node.id, []);
    incoming.set(node.id, []);
  }
  for (const edge of edges) {
    outgoing.get(edge.from)?.push(edge.to);
    incoming.get(edge.to)?.push(edge.from);
  }

  return { outgoing, incoming };
}

/** What each kind of node may and may not have wired to it. */
function checkNodeWiring(
  nodes: readonly WorkflowNode[],
  incoming: ReadonlyMap<string, string[]>,
  outgoing: ReadonlyMap<string, string[]>,
  issues: WorkflowValidationIssue[],
): void {
  for (const node of nodes) {
    if (node.kind === 'source' && (incoming.get(node.id)?.length ?? 0) > 0) {
      issues.push({
        code: 'source-has-input',
        nodeIds: [node.id],
        message: `Source "${node.name}" (${node.id}) has an inbound edge. A source reads from a system, not from another node; wire that node into a transform instead.`,
      });
    }
    if (node.kind === 'sink' && (outgoing.get(node.id)?.length ?? 0) > 0) {
      issues.push({
        code: 'sink-has-output',
        nodeIds: [node.id],
        message: `Sink "${node.name}" (${node.id}) has an outbound edge. The sink commits the snapshot, so nothing can run after it.`,
      });
    }
    // Exactly one, not "at least one". A gate hands its successors the ref of
    // the stage it was given rather than staging a copy — see `WorkflowIfNode`
    // — and one output ref cannot name two inputs, so a second inbound edge
    // would be silently dropped. Zero is caught by `unreachable` instead, which
    // points at the same fix with the better message.
    if (node.kind === 'if' && (incoming.get(node.id)?.length ?? 0) > 1) {
      issues.push({
        code: 'if-needs-one-input',
        nodeIds: [node.id],
        message: `If "${node.name}" (${node.id}) has ${incoming.get(node.id)?.length} inbound edges, and it can only carry one through. An if node is a gate: it passes the rows it is given straight down whichever branch it takes, so it has one output to hand on and cannot merge. Wire those inputs into a transform and gate the transform instead.`,
      });
    }
    const unconfigured = nodeIsUnconfigured(node);
    if (unconfigured) issues.push(unconfigured);
    checkVersionPins(node, issues);
  }
}

/**
 * Every version pin on this node names a version that could exist.
 *
 * Both pins in one place, because they are one rule and splitting it is how one
 * of the two ends up accepting `0`. Checked here rather than only at the HTTP
 * boundary because `validateWorkflow` is what the canvas runs, so this is the
 * difference between a refusal on the screen where the number was typed and a
 * 400 after pressing Save.
 *
 * A pin has to be a whole number of at least one, matching what a version
 * actually is: {@link CatalogTransform.version} and
 * {@link CatalogReusableNode.version} both start at 1 and count up in ones.
 * `"3"` — which is what an unparsed form field sends — is refused rather than
 * coerced, for the reason `if-threshold-invalid` refuses it: a pin that no
 * stored version can equal resolves to nothing, and it does so inside a durable
 * step in the middle of a load.
 *
 * A `useVersion` with no `useId` is caught here too, as an invalid pin rather
 * than as its own code: it pins a reference that does not exist, so the number
 * can never be looked up.
 */
function checkVersionPins(node: WorkflowNode, issues: WorkflowValidationIssue[]): void {
  if (node.kind === 'transform') {
    const invalid = badPin(node.transformVersion);
    if (invalid) {
      issues.push({
        code: 'version-pin-invalid',
        nodeIds: [node.id],
        message: `Transform node "${node.name}" (${node.id}) is pinned to version ${invalid} of its code, and a version is a whole number of at least 1. Leave it unset for the node to follow the latest.`,
      });
    }
    return;
  }
  if (!nodeKindIsReusable(node.kind)) return;
  // Narrowed off the union rather than read off `node` with a property check,
  // so a kind that becomes reusable without gaining the fields is a type error
  // here and not a check that silently passes.
  if (node.kind !== 'source' && node.kind !== 'sink') return;
  const invalid = badPin(node.useVersion);
  if (invalid) {
    issues.push({
      code: 'version-pin-invalid',
      nodeIds: [node.id],
      message: `Node "${node.name}" (${node.id}) is pinned to version ${invalid} of the reusable node it uses, and a version is a whole number of at least 1. Leave it unset for the node to follow the latest.`,
    });
    return;
  }
  if (node.useVersion !== undefined && node.useId === undefined) {
    issues.push({
      code: 'version-pin-invalid',
      nodeIds: [node.id],
      message: `Node "${node.name}" (${node.id}) is pinned to version ${node.useVersion} but names no reusable node, so there is nothing for that version to be a version of.`,
    });
  }
}

/** The offending value, rendered, or `undefined` when the pin is fine or absent. */
function badPin(version: number | undefined): string | undefined {
  if (version === undefined) return undefined;
  if (typeof version === 'number' && Number.isInteger(version) && version >= 1) return undefined;
  return JSON.stringify(version);
}

/**
 * Every wire out of an `if` names a branch, and no other wire does.
 *
 * Both halves, because the two failures are opposite and both are silent. An
 * unlabelled wire out of an `if` belongs to no branch, so nothing would ever
 * take it and the subtree behind it would be skipped on every run of every
 * deployment — a graph that draws correctly and quietly does half its work. A
 * label on a wire whose source does not branch is the reverse: a decision
 * somebody wrote down that nothing reads, which is worse than no decision
 * because the canvas draws it.
 *
 * Run after the structural checks, so `byId` has every endpoint and this cannot
 * report a wire whose real problem is that it points at a node that was deleted.
 */
function checkBranches(
  edges: readonly WorkflowEdge[],
  byId: ReadonlyMap<string, WorkflowNode>,
  issues: WorkflowValidationIssue[],
): void {
  for (const edge of edges) {
    const from = byId.get(edge.from);
    if (!from) continue;
    if (from.kind === 'if' && edge.branch === undefined) {
      issues.push({
        code: 'branch-not-labelled',
        nodeIds: [edge.from, edge.to],
        message: `The wire from "${from.name}" (${from.id}) to "${byId.get(edge.to)?.name ?? edge.to}" does not say which branch it is on. Every wire out of an if node belongs to "then" or to "else", because that is what decides whether it runs — an unlabelled one would never be taken, and everything only it feeds would be skipped on every run with nothing to say why.`,
      });
      continue;
    }
    if (from.kind !== 'if' && edge.branch !== undefined) {
      issues.push({
        code: 'branch-on-plain-edge',
        nodeIds: [edge.from, edge.to],
        message: `The wire from "${from.name}" (${from.id}) is labelled "${edge.branch}", but "${from.name}" is a ${from.kind} node and does not branch. A label nothing decides on is a decision that is drawn and never read; remove it, or put an if node where the choice is meant to be made.`,
      });
    }
  }
}

/**
 * A node that names none of the thing it exists to run.
 *
 * The kinds that point at something outside themselves — a transform at stored
 * code, a call at a registered workflow, a `catalog` source at an object type —
 * and they are reported the same way because they are the same mistake: a box on
 * the canvas with nothing behind it, which looks finished and fails at run time.
 */
function nodeIsUnconfigured(node: WorkflowNode): WorkflowValidationIssue | undefined {
  if (node.kind === 'transform' && node.transformId.length === 0) {
    return {
      code: 'transform-not-named',
      nodeIds: [node.id],
      message: `Transform node "${node.name}" (${node.id}) names no transform, so there is no code for it to run.`,
    };
  }
  if (node.kind === 'source') return sourceIsUnconfigured(node);
  if (node.kind === 'call') return callIsUnnamed(node);
  if (node.kind === 'if') return ifIsUnconfigured(node);
  if (node.kind === 'filter') return filterIsUnconfigured(node);
  if (node.kind === 'rename') return renameIsUnconfigured(node);
  if (node.kind === 'aggregate') return aggregateIsUnconfigured(node);
  if (node.kind === 'lookup') return lookupIsUnconfigured(node);
  return undefined;
}

/**
 * A source whose own config cannot be run, which is only ever a `catalog` one.
 *
 * Every other kind's address is allowed to arrive from a named connection, so a
 * blank field on the node is not evidence of anything — a `sql` source with no
 * url is the normal shape of one reading through a connection. A `catalog`
 * source has no connection to borrow from, so both of its fields are decidable
 * from the node alone.
 *
 * Its own function beside the ones every other configured kind has, rather than
 * inline in the dispatcher, for the reason `canonicalSource` is one: a
 * dispatcher that carries one case inline is where the next case gets written
 * inline too.
 */
function sourceIsUnconfigured(node: WorkflowSourceNode): WorkflowValidationIssue | undefined {
  if (node.sourceKind !== 'catalog') return undefined;

  if (workflowSourceObjectType(node) === undefined) {
    return {
      code: 'source-type-not-named',
      nodeIds: [node.id],
      message: `Source "${node.name}" (${node.id}) reads from the catalog but does not say which object type, so there is nothing for it to read. Name the type on the node; there is no default, because a default would read somebody else's data.`,
    };
  }

  // A named snapshot, when there is one. Refused here rather than only at the
  // moment of the read for the reason the type name is: a source that cannot
  // resolve what it names fails inside a durable step halfway through a load,
  // and the graph it fails on is one somebody was allowed to save.
  const snapshot = workflowSourceSnapshot(node);
  const refusal = snapshot === undefined ? undefined : catalogSnapshotRefusal(snapshot);
  if (refusal !== undefined) {
    return {
      code: 'source-snapshot-not-an-id',
      nodeIds: [node.id],
      message: `Source "${node.name}" (${node.id}) cannot read the snapshot it names. ${refusal}`,
    };
  }

  return undefined;
}

/**
 * An aggregate this service will not store.
 *
 * The refusals come from {@link aggregateRefusals} rather than being restated
 * here, so the canvas, the HTTP boundary, the validator and the fold itself say
 * the same sentence about the same node. Every one of them is a *silent* failure
 * if it were let through, and the two most dangerous point in opposite
 * directions: no group-by columns commits exactly one row whatever the source
 * held, and no aggregates commits the distinct group keys with every other
 * column of every row gone.
 */
function aggregateIsUnconfigured(node: WorkflowAggregateNode): WorkflowValidationIssue | undefined {
  const refusals = aggregateRefusals(node);
  if (refusals.length === 0) return undefined;
  return {
    code: 'aggregate-invalid',
    nodeIds: [node.id],
    message: `Aggregate "${node.name}" (${node.id}) cannot be stored as it is. ${refusals.join(' ')}`,
  };
}

/**
 * A lookup whose configuration this service will not store.
 *
 * The refusals come from {@link lookupConfigRefusals} rather than being restated
 * here, so the canvas, the HTTP boundary and this validator say the same sentence
 * about the same node. Every one of them is a *silent* failure if let through: no
 * key column is a join that matches nothing, no fields is a node that either does
 * nothing or quietly becomes a filter, and a target this service cannot name
 * downstream loads NULL into every row and reports success.
 *
 * The wiring rules are next door in {@link checkLookupWiring}, because they are
 * facts about the graph rather than about the node — and because a lookup with
 * the reference edge missing has to point at *two* boxes, which is a thing an
 * `unconfigured` issue about one node cannot do.
 */
function lookupIsUnconfigured(node: WorkflowLookupNode): WorkflowValidationIssue | undefined {
  const refusals = lookupConfigRefusals(node);
  if (refusals.length === 0) return undefined;
  return {
    code: 'lookup-invalid',
    nodeIds: [node.id],
    message: `Lookup "${node.name}" (${node.id}) cannot be stored as it is. ${refusals.join(' ')}`,
  };
}

/**
 * A lookup's two edges: the reference it holds, and something to enrich.
 *
 * ## Why this is refused here rather than discovered at run time
 *
 * Both failures produce a run that finishes. A lookup whose `reference` names a
 * node that is not wired into it has no reference rows at all, so under the
 * default disposition every row is enriched with nulls and the load commits —
 * which is the exact defect this node was built to end, arrived at through the
 * wiring instead of through the data. A lookup with *only* the reference wired in
 * has nothing to enrich, so it produces zero rows and a full-mode sink below it
 * commits an empty snapshot over whatever was live.
 *
 * Named by id rather than taken from edge order, and {@link WorkflowLookupNode}
 * argues why at length: edge order decides which side is held in memory, and
 * reordering two wires is invisible on a canvas.
 */
function checkLookupWiring(
  nodes: readonly WorkflowNode[],
  incoming: ReadonlyMap<string, string[]>,
  byId: ReadonlyMap<string, WorkflowNode>,
  issues: WorkflowValidationIssue[],
): void {
  for (const node of nodes) {
    if (node.kind !== 'lookup') continue;
    const feeds = incoming.get(node.id) ?? [];
    const named = typeof node.reference === 'string' ? node.reference : '';
    if (named.length === 0 || !feeds.includes(named)) {
      issues.push(lookupReferenceNotWired(node, named, feeds, byId));
      continue;
    }
    if (feeds.length < 2) {
      issues.push({
        code: 'lookup-nothing-to-enrich',
        nodeIds: [node.id, named],
        message: `Lookup "${node.name}" (${node.id}) has only its reference wired into it. The reference is held as a map and is not passed on, so this node would produce no rows at all and a full-mode sink below it would commit an empty snapshot over whatever is published. Wire in the rows you want enriched as well.`,
      });
    }
  }
}

/**
 * The sentence for a reference that is not one of this node's inbound edges.
 *
 * Its own function because it has three cases to name — a reference that is
 * blank, one that names a node in the graph, and one that names nothing at all —
 * and each has to say something different for the message to be worth reading.
 * The last two are genuinely different mistakes: the first is a wire that was
 * never drawn, the second is an id that was typed or that survived a node being
 * deleted.
 */
function lookupReferenceNotWired(
  node: WorkflowLookupNode,
  named: string,
  feeds: readonly string[],
  byId: ReadonlyMap<string, WorkflowNode>,
): WorkflowValidationIssue {
  const known = byId.get(named);
  const names =
    named.length === 0 ? 'no node at all' : known ? `"${known.name}" (${named})` : `"${named}"`;
  const wired =
    feeds.length === 0
      ? 'Nothing is wired into it.'
      : `What is wired into it is ${listNodes(feeds, byId)}.`;
  return {
    code: 'lookup-reference-not-wired',
    nodeIds: known ? [node.id, named] : [node.id],
    message: `Lookup "${node.name}" (${node.id}) takes its reference rows from ${names}, which is not wired into it. ${wired} A lookup holds one of its inputs in memory as a map and streams the rest past it, so it has to be told which one — and with no reference rows to hold, every row would come out enriched with nulls and the load would commit.`,
  };
}

/**
 * A rename whose map this service will not store.
 *
 * The refusals come from {@link renameColumnRefusals} rather than being restated
 * here, so the canvas, the HTTP boundary and this validator say the same
 * sentence about the same map. Every one of them is a *silent* failure if it
 * were let through: an empty map is a node that does nothing or a node that
 * deletes every column, a target that is not a column name loads NULL into every
 * row and reports success, and two columns renamed onto one name means one of
 * them is gone and nothing says which.
 */
function renameIsUnconfigured(node: WorkflowRenameNode): WorkflowValidationIssue | undefined {
  const refusals = renameColumnRefusals(node.columns ?? {});
  if (refusals.length === 0) return undefined;
  return {
    code: 'rename-invalid',
    nodeIds: [node.id],
    message: `Rename "${node.name}" (${node.id}) cannot be stored as it is. ${refusals.join(' ')}`,
  };
}

/**
 * A filter whose test cannot decide anything.
 *
 * The whole predicate, checked by the same guard that reads one back out of a
 * database, rather than a field-by-field re-implementation here. That is not
 * only tidiness: the failures it catches are all *silent* ones and they point in
 * opposite directions — an empty `all` keeps every row so the filter does
 * nothing, an empty `any` drops every row so the load comes out empty, and a
 * predicate whose operator this build does not recognise would do neither
 * because {@link workflowFilterMatches} throws inside a step. A canvas has to
 * say so before any of that.
 */
function filterIsUnconfigured(node: WorkflowFilterNode): WorkflowValidationIssue | undefined {
  if (isWorkflowFilterPredicate(node.predicate)) return undefined;
  return {
    code: 'filter-predicate-invalid',
    nodeIds: [node.id],
    message: `Filter "${node.name}" (${node.id}) has no test this service can run. A filter tests bare column names (letters, digits and underscore, starting with a letter or underscore) against plain values, combined with "all" and "any"; a group has to have at least one condition in it, a list at least one value and no more than ${WORKFLOW_FILTER_MAX_VALUES}, and the whole tree may nest ${WORKFLOW_FILTER_MAX_DEPTH} deep. An empty "all" keeps every row and an empty "any" drops every row, which is why neither is stored.`,
  };
}

/**
 * That every filter names the published types it narrows, and names no others.
 *
 * See {@link WorkflowFilterNode.narrows} for the argument. This is the rule
 * that turns dragging a filter onto a working `source → sink` wire into a graph
 * that refuses to save until somebody writes down the name of the type they are
 * about to shrink.
 *
 * Run after the structural checks and after the cycle check would have returned,
 * so the reachability walks below are over a graph that has both ends and no
 * loop.
 */
function checkFilterNarrowing(
  graph: WorkflowGraph,
  originators: readonly WorkflowNode[],
  outgoing: ReadonlyMap<string, string[]>,
  issues: WorkflowValidationIssue[],
): void {
  const rootIds = originators.map((one) => one.id);
  for (const node of graph.nodes) {
    if (node.kind !== 'filter') continue;
    const required = workflowNarrowedTypes(graph, node.id, {
      originators: rootIds,
      outgoing,
    }).sort();
    const declared = [...new Set(node.narrows ?? [])].sort();

    const missing = required.filter((type) => !declared.includes(type));
    if (missing.length > 0) issues.push(filterNarrowsUnacknowledged(node, missing));

    const spurious = declared.filter((type) => !required.includes(type));
    if (spurious.length > 0) issues.push(filterNarrowsNothing(node, spurious));
  }
}

/** The refusal that stops a filter quietly shrinking a type somebody else reads. */
function filterNarrowsUnacknowledged(
  node: WorkflowFilterNode,
  missing: readonly string[],
): WorkflowValidationIssue {
  const one = missing.length === 1;
  return {
    code: 'filter-narrows-unacknowledged',
    nodeIds: [node.id],
    message: `Filter "${node.name}" (${node.id}) is the only thing feeding the sink that commits ${listTypes(missing)}, and that sink replaces the whole snapshot. So whatever this filter drops disappears from ${one ? 'that type' : 'those types'} the moment this graph runs — and the run reports success, because from its point of view nothing went wrong. If that is what you mean, acknowledge it on the node by naming ${one ? 'the type' : 'the types'}. If you meant to build something new out of a subset, point the sink at a different object type; if you meant to add rows rather than replace them, set the sink to incremental.`,
  };
}

/** The opposite refusal: an acknowledgement the graph no longer backs up. */
function filterNarrowsNothing(
  node: WorkflowFilterNode,
  spurious: readonly string[],
): WorkflowValidationIssue {
  const one = spurious.length === 1;
  return {
    code: 'filter-narrows-nothing',
    nodeIds: [node.id],
    message: `Filter "${node.name}" (${node.id}) says it narrows ${listTypes(spurious)}, and it does not: nothing it drops is missing from ${one ? 'that snapshot' : 'those snapshots'}, either because rows also reach the sink by another path or because the sink merges rather than replaces. An acknowledgement that nothing reads is worse than none, because the canvas draws it and the next reader believes it.`,
  };
}

/** `"A"`, `"A" and "B"`, `"A", "B" and "C"` — for a message, not for a machine. */
function listTypes(types: readonly string[]): string {
  const quoted = types.map((type) => `"${type}"`);
  if (quoted.length <= 1) return quoted.join('');
  return `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
}

/**
 * The object types whose whole published snapshot a node stands in front of.
 *
 * A sink is in this list when it commits in `full` mode — replacing what is
 * served rather than merging into it — **and** removing the named node would
 * make it unreachable from everything that originates rows. That second half is
 * the load-bearing one: a filter on one of two paths into a sink narrows
 * nothing, because the other path still delivers, and a rule that ignored it
 * would demand an acknowledgement for a graph where nothing is lost.
 *
 * Removal-reachability rather than a dominator algorithm, deliberately. The
 * graphs here are a screenful of boxes, this runs once per filter node, and the
 * cheaper version would be a second, subtler implementation of "does this node
 * decide whether that one runs" living next to `checkReachability` — which is
 * exactly the kind of duplication that eventually disagrees with the walk the
 * rest of this file does.
 *
 * Exported because the console needs the same answer to offer the right
 * acknowledgements, and a canvas that computed its own would offer a set the
 * server then refuses.
 *
 * `precomputed` exists only so the validator, which has already built the
 * adjacency it needs, does not build it twice per filter node. Callers outside
 * this file pass a graph and nothing else.
 */
export function workflowNarrowedTypes(
  graph: WorkflowGraph,
  nodeId: string,
  precomputed?: { originators: string[]; outgoing: ReadonlyMap<string, string[]> },
): string[] {
  const nodes = graph.nodes ?? [];
  const outgoing = precomputed?.outgoing ?? buildAdjacency(nodes, graph.edges ?? []).outgoing;
  const originators =
    precomputed?.originators ?? nodes.filter((node) => originatesRows(node)).map((node) => node.id);

  // Everything still reachable once this node is taken out. A source that *is*
  // the node cannot originate anything, which falls out of the filter below
  // rather than needing its own case.
  const roots = originators.filter((id) => id !== nodeId);
  const reachableWithout = walk(roots, stripNode(outgoing, nodeId));

  const types: string[] = [];
  for (const node of nodes) {
    if (!narrowedByRemoval(node, reachableWithout)) continue;
    const type = node.targetType.trim();
    if (type.length > 0 && !types.includes(type)) types.push(type);
  }
  return types;
}

/**
 * Whether this node is a full-mode sink that the removed node was the only way
 * to reach.
 *
 * A sink with no explicit mode is a **full** sink — the same default `runSink`
 * applies, read the same way here, because a graph that validated under one
 * meaning of the absent field and ran under the other is precisely the failure
 * this whole check exists to prevent.
 */
function narrowedByRemoval(
  node: WorkflowNode,
  reachableWithout: ReadonlySet<string>,
): node is WorkflowSinkNode {
  if (node.kind !== 'sink') return false;
  if ((node.mode ?? 'full') === 'incremental') return false;
  return !reachableWithout.has(node.id);
}

/** The same adjacency with one node's outgoing edges cut, leaving the original alone. */
function stripNode(outgoing: ReadonlyMap<string, string[]>, nodeId: string): Map<string, string[]> {
  const without = new Map<string, string[]>();
  for (const [from, targets] of outgoing) {
    if (from === nodeId) continue;
    without.set(
      from,
      targets.filter((to) => to !== nodeId),
    );
  }
  return without;
}

/**
 * A gate whose test cannot decide anything.
 *
 * The third of the same mistake {@link nodeIsUnconfigured} describes, once per
 * predicate kind, because "unconfigured" means something different for each and
 * a single check would have to pick one. Both refusals exist for one reason: a
 * gate that cannot really choose still picks a branch, and whichever it picks is
 * a decision the graph appears to make and nobody authored — with half the
 * pipeline silently not running as the only symptom.
 */
function ifIsUnconfigured(node: WorkflowIfNode): WorkflowValidationIssue | undefined {
  const predicate = node.predicate;
  if (predicate.kind === 'env') {
    if (predicate.envVar.trim().length > 0) return undefined;
    return {
      code: 'if-not-named',
      nodeIds: [node.id],
      message: `If "${node.name}" (${node.id}) names no environment variable, so there is nothing for it to decide on. It reads the *name* of a variable on the machine that runs the load — that is how a graph tells a deployment with a ClickHouse apart from one without.`,
    };
  }
  if (predicate.kind === 'rowCount') {
    // At least one, so both answers are reachable. A threshold of zero is
    // satisfied by every run including an empty one, so the `else` subtree would
    // never execute on any deployment — the silent half-graph, arrived at by
    // typing a number rather than by mislabelling a wire.
    if (Number.isInteger(predicate.atLeast) && predicate.atLeast >= 1) return undefined;
    return {
      code: 'if-threshold-invalid',
      nodeIds: [node.id],
      message: `If "${node.name}" (${node.id}) branches on a row count of ${JSON.stringify(predicate.atLeast)}, and a threshold has to be a whole number of at least 1. "At least 1" is the "did anything arrive at all" test; 0 would be satisfied by every run, so the else branch — and everything only it feeds — would never run on any deployment.`,
    };
  }
  return unreachablePredicateKind(predicate, 'validateWorkflow');
}

/**
 * A call that names half of what it needs, or nothing at all.
 *
 * Both halves, checked separately, because the version is the one people leave
 * blank: a call that named only a workflow would run whichever version happens
 * to be registered on the day the load runs, which is the single thing this
 * node is built not to do.
 */
function callIsUnnamed(node: WorkflowCallNode): WorkflowValidationIssue | undefined {
  if (node.callName.length > 0 && node.callVersion.length > 0) return undefined;
  return {
    code: 'call-not-named',
    nodeIds: [node.id],
    message: `Call node "${node.name}" (${node.id}) does not name ${
      node.callName.length === 0 ? 'a workflow to call' : 'a version of the workflow it calls'
    }. A call pins a name and a version together — without the version it would run whichever one is registered when the load happens, and somebody else's deploy would change what this graph does.`,
  };
}

/**
 * That the graph has both ends, and that no two sinks claim the same type.
 *
 * Several sinks are allowed, and the reason is the point of having a graph at
 * all: one expensive read feeding several outputs. Forbidding it would mean
 * pulling the same ten million rows twice to derive two types from them.
 *
 * What is refused is two sinks writing the *same* type. Each sink commits its
 * own type independently — there is no distributed transaction here and the
 * model does not pretend otherwise — but two snapshots of one type in one run
 * leaves nothing to say which of them the readers should get.
 */
function checkEndpoints(
  originators: readonly WorkflowNode[],
  sinks: readonly WorkflowSinkNode[],
  issues: WorkflowValidationIssue[],
): void {
  if (originators.length === 0) {
    issues.push({
      code: 'no-source',
      nodeIds: [],
      message:
        'This workflow has nothing that reads: no source node, and no call node handing off to a workflow that reads. Nothing would ever be fetched and the sink would commit an empty snapshot.',
    });
  }

  if (sinks.length === 0) {
    issues.push({
      code: 'no-sink',
      nodeIds: [],
      message:
        'This workflow has no sink node. A workflow ends at a sink, because the sink is what writes and commits — without one the graph computes rows and throws them away.',
    });
  }

  const byTargetType = new Map<string, WorkflowSinkNode[]>();
  for (const sink of sinks) {
    const sharing = byTargetType.get(sink.targetType) ?? [];
    sharing.push(sink);
    byTargetType.set(sink.targetType, sharing);
  }
  for (const [targetType, sharing] of byTargetType) {
    if (sharing.length < 2) continue;
    issues.push({
      code: 'duplicate-sink-type',
      nodeIds: sharing.map((sink) => sink.id),
      message: `${sharing
        .map((sink) => `"${sink.name}" (${sink.id})`)
        .join(
          ' and ',
        )} both commit ${targetType}. Two snapshots of one type in a single run leaves nothing to say which one readers should get — wire these branches into one sink, or send them to different types.`,
    });
  }
}

/**
 * The nodes actually on a cycle, or nothing if the graph is acyclic.
 *
 * Kahn's algorithm: whatever is left with a non-zero in-degree after the queue
 * drains is on one.
 */
function findCycle(
  nodes: readonly WorkflowNode[],
  incoming: ReadonlyMap<string, string[]>,
  outgoing: ReadonlyMap<string, string[]>,
): string[] | undefined {
  const indegree = new Map<string, number>();
  for (const node of nodes) {
    indegree.set(node.id, incoming.get(node.id)?.length ?? 0);
  }
  const queue = nodes.filter((node) => indegree.get(node.id) === 0).map((n) => n.id);
  const ordered: string[] = [];

  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) break;
    ordered.push(id);
    for (const next of outgoing.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  if (ordered.length === nodes.length) return undefined;

  const leftover = new Set(
    nodes.filter((node) => !ordered.includes(node.id)).map((node) => node.id),
  );
  return [...peelTails(leftover, outgoing)];
}

/**
 * Strip the nodes that are merely stuck behind a loop, leaving the loop itself.
 *
 * What Kahn's algorithm leaves behind is the cycle *plus* everything downstream
 * of it, because those never had their in-degree resolved either. Naming all of
 * it would point at nodes that are perfectly well wired and merely waiting on
 * the loop, and a message that names the wrong node is worse than a vague one.
 * Removing nodes with no outgoing edge *inside the set*, repeatedly, strips
 * exactly those tails: a node on the cycle always has one.
 *
 * Mutates and returns the set it was given, which is a local built for this.
 */
function peelTails(leftover: Set<string>, outgoing: ReadonlyMap<string, string[]>): Set<string> {
  for (let peeled = true; peeled; ) {
    peeled = false;
    for (const id of leftover) {
      const continues = (outgoing.get(id) ?? []).some((next) => leftover.has(next));
      if (continues) continue;
      leftover.delete(id);
      peeled = true;
    }
  }
  return leftover;
}

/**
 * Nodes that nothing reading reaches, and nodes that reach no sink.
 *
 * `roots` is {@link runsWithoutInput} and not {@link originatesRows}: this asks
 * what would *run*, and a plain call runs whether anything feeds it or not.
 */
function checkReachability(
  nodes: readonly WorkflowNode[],
  roots: readonly WorkflowNode[],
  sinks: readonly WorkflowSinkNode[],
  incoming: Map<string, string[]>,
  outgoing: Map<string, string[]>,
  issues: WorkflowValidationIssue[],
): void {
  const reachableFromSources = walk(
    roots.map((node) => node.id),
    outgoing,
  );
  const reachesASink = walk(
    sinks.map((sink) => sink.id),
    incoming,
  );

  for (const node of nodes) {
    if (roots.length > 0 && !reachableFromSources.has(node.id)) {
      issues.push({
        code: 'unreachable',
        nodeIds: [node.id],
        message: `Node "${node.name}" (${node.id}) is not reachable from any source, so it would never run. Wire a source into it or delete it — a node on the canvas that silently does nothing is the thing this check exists to prevent.`,
      });
      continue;
    }
    // The one exemption the plain mode buys, and it is exactly one node wide.
    // A plain call reaches no sink by construction — `call-plain-has-output`
    // refuses it an outbound edge — so `dead-end` would fire on every one of
    // them, with a message ("it would be computed and thrown away") that is
    // false about it: the effect it was run for has happened. Nothing can hide
    // behind this, because nothing can be downstream of a plain call, so no
    // other node's route to the sink can run through one.
    if (isPlainCall(node)) continue;
    if (sinks.length > 0 && !reachesASink.has(node.id)) {
      issues.push({
        code: 'dead-end',
        nodeIds: [node.id],
        message: `Node "${node.name}" (${node.id}) leads nowhere: nothing it produces reaches the sink, so it would be computed and thrown away. Every path has to end at the sink.`,
      });
    }
  }
}

/** Breadth-first reachability over one adjacency map. */
function walk(roots: string[], adjacency: Map<string, string[]>): Set<string> {
  const seen = new Set<string>(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) break;
    for (const next of adjacency.get(id) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/**
 * The order the nodes run in, and the inputs each one gets.
 *
 * Here rather than in the runner because the wiring rules — a node runs after
 * everything wired into it, and receives its inputs in edge order — are the same
 * rules {@link validateWorkflow} enforces, and two implementations of one rule
 * is how a graph that validated comes out executing differently.
 *
 * Throws on an invalid graph rather than returning a best effort. A partial
 * order over a broken graph is a load that half-happens, which is harder to
 * recover from than one that never started.
 */
export function workflowRunOrder(graph: WorkflowGraph): WorkflowRunOrderEntry[] {
  const issues = validateWorkflow(graph);
  if (issues.length > 0) {
    throw new Error(
      `Refusing to order an invalid workflow: ${issues.map((issue) => issue.message).join(' ')}`,
    );
  }

  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const labels = branchLabels(graph.edges);
  // The same adjacency the validator walks, from the same builder. Two copies of
  // "what is wired into what" is exactly how a graph that validated comes out
  // executing differently, which is the thing this function's contract rules out.
  const { outgoing, incoming } = buildAdjacency(graph.nodes, graph.edges);
  const indegree = new Map(
    graph.nodes.map((node) => [node.id, incoming.get(node.id)?.length ?? 0]),
  );

  const ready = graph.nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id);
  const order: WorkflowRunOrderEntry[] = [];
  while (ready.length > 0) {
    const id = ready.shift();
    if (id === undefined) break;
    const node = byId.get(id);
    if (!node) continue;
    // Edge order, not node order: this is the array a merge reads its inputs
    // from, and it is part of the fingerprint precisely because it is visible in
    // the output. `buildAdjacency` fills `incoming` by walking the edges in
    // order, so that is what this already is.
    const inputs = [...(incoming.get(id) ?? [])];
    order.push({ node, inputs, inputBranches: labelsInto(id, inputs, labels) });
    for (const next of outgoing.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }
  return order;
}

/** One position in the order: which node, what feeds it, and on which branches. */
export interface WorkflowRunOrderEntry {
  node: WorkflowNode;
  /** Upstream node ids, in inbound-edge order. */
  inputs: string[];
  /**
   * The branch label of each inbound edge that has one, keyed by the upstream
   * node id.
   *
   * A record rather than an array positionally aligned with {@link inputs},
   * which was the obvious shape and is unsafe for one specific reason: this
   * travels through a durable checkpoint as JSON, and `JSON.stringify` turns an
   * `undefined` hole in an array into `null`. A plain wire would come back from
   * a replay as `null` rather than absent, `null !== 'then'` would be false, and
   * the node would be treated as dead — the graph would silently stop running
   * half of itself on resumed runs only. A key that is simply not there
   * round-trips exactly. The key is unique because duplicate edges are refused.
   */
  inputBranches: Record<string, WorkflowBranchLabel>;
}

/** Every labelled wire, keyed by the pair it joins. */
function branchLabels(edges: readonly WorkflowEdge[]): Map<string, WorkflowBranchLabel> {
  const labels = new Map<string, WorkflowBranchLabel>();
  for (const edge of edges) {
    if (edge.branch === undefined) continue;
    labels.set(`${edge.from}\0${edge.to}`, edge.branch);
  }
  return labels;
}

/** The labels on the wires into one node, with the unlabelled ones left out. */
function labelsInto(
  to: string,
  inputs: readonly string[],
  labels: ReadonlyMap<string, WorkflowBranchLabel>,
): Record<string, WorkflowBranchLabel> {
  const into: Record<string, WorkflowBranchLabel> = {};
  for (const from of inputs) {
    const label = labels.get(`${from}\0${to}`);
    if (label !== undefined) into[from] = label;
  }
  return into;
}

/**
 * Whether a node runs, given what the nodes before it did.
 *
 * ## The rule
 *
 * A node runs when **at least one wire into it is live**, where a wire is live
 * if its source ran and — when the wire carries a branch label — the source is
 * an `if` that took that branch. A node with no inbound wires always runs, which
 * is every source and every originating call.
 *
 * ## Why the obvious rule is wrong
 *
 * The naive version is "mark everything downstream of the untaken edge as
 * skipped", and it is wrong on the shape branches are most often drawn in:
 *
 * ```
 *      ┌ then → A ┐
 * if ──┤          ├→ C → sink
 *      └ else → B ┘
 * ```
 *
 * `C` is downstream of `B`. Take the `then` branch and the naive rule walks from
 * the untaken `else` edge, reaches `B`, reaches `C`, and skips it — so the sink
 * never runs and the load silently commits nothing, on a graph whose whole
 * purpose was that both branches converge. Reachability from the **taken** edges
 * gets it right: `C` is reached through `A`, so it runs, and `B` — reached only
 * through the untaken edge — does not. `C` then sees an empty stage ref for `B`,
 * which is exactly what `stageRefsFor` already does for an upstream that
 * produced nothing, so the positions a merge reads stay aligned with the wires
 * that were drawn.
 *
 * It is evaluated incrementally rather than as a graph walk because the answers
 * arrive as the run goes: `workflowRunOrder` is topological, so by the time a
 * node is reached every node feeding it has an outcome. That also means this
 * reads **only** what was recorded — no predicate is re-evaluated here, which is
 * the property the whole branch feature rests on.
 */
export function workflowNodeRuns(
  entry: {
    inputs: readonly string[];
    inputBranches?: Readonly<Record<string, WorkflowBranchLabel>>;
  },
  outcomes: Readonly<Record<string, WorkflowNodeOutcome>>,
): boolean {
  if (entry.inputs.length === 0) return true;
  return entry.inputs.some((from) => {
    const upstream = outcomes[from];
    // Anything other than a clean success means this wire carried nothing: a
    // skipped upstream is not on a live path, and a failed one aborts the run
    // before this is ever asked.
    if (upstream?.status !== 'succeeded') return false;
    const label = entry.inputBranches?.[from];
    // A plain wire. Live because its source ran, which is what every graph
    // drawn before branches existed relies on.
    if (label === undefined) return true;
    return upstream.branch === label;
  });
}

/**
 * A stable fingerprint of what a graph *does*.
 *
 * Behaviour only: node ids, kinds, the configuration each kind executes on, and
 * the edges in their order. Names and canvas positions are excluded, so moving a
 * box or fixing a typo in a label does not bump the version — the same rule
 * `saveTransform` already applies when it bumps only on a code change, and for
 * the same reason. A version number inflated by cosmetic edits is useless for
 * the one question it exists to answer.
 *
 * Nodes are sorted by id because their array order changes nothing; edges are
 * deliberately *not* sorted, because their order decides what a node with
 * several inputs receives.
 *
 * FNV-1a rather than a hash from `node:crypto`: this file is imported by the
 * browser entry point, and it is change detection rather than a security
 * primitive — nobody is defending against a chosen-collision attack on their own
 * canvas. Two passes with different offsets are concatenated, which is enough
 * spread that an accidental collision between two graphs of one workflow is not
 * a thing to plan for.
 */
export function workflowGraphHash(graph: WorkflowGraph): string {
  const nodes = [...graph.nodes]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((node) => canonicalNode(node));
  // The branch is appended only when there is one, so every edge drawn before
  // branches existed hashes to exactly the string it always did. Adding a graph
  // to this file must not renumber the versions of graphs that did not change.
  const edges = graph.edges.map((edge) =>
    edge.branch === undefined
      ? `${edge.from}>${edge.to}`
      : `${edge.from}>${edge.to}:${edge.branch}`,
  );
  const canonical = JSON.stringify({ nodes, edges });
  return `${fnv1a(canonical, 0x811c9dc5)}${fnv1a(canonical, 0x01000193)}`;
}

/** The parts of a node that change what a run produces. */
function canonicalNode(node: WorkflowNode): string {
  if (node.kind === 'source') return canonicalSource(node);
  if (node.kind === 'transform') {
    // The transform's *version as stored* is deliberately not in here, and that
    // has not changed: editing a transform is recorded as a new transform
    // version, and folding it in would bump every graph that references it,
    // which would claim the wiring changed when it did not.
    //
    // What IS in here is the *pin* — which is the opposite choice for the
    // opposite reason, and the same one `call` makes one branch down. Moving a
    // node from v3 to v5, or off a pin onto the latest, changes what the load
    // runs as surely as rewiring it does, and is a decision somebody made in
    // this graph. Appended rather than always present, so an unpinned node —
    // which is every transform node in every deployment today — hashes to
    // exactly the string it always did.
    return node.transformVersion === undefined
      ? JSON.stringify([node.id, node.kind, node.transformId])
      : JSON.stringify([node.id, node.kind, node.transformId, node.transformVersion]);
  }
  if (node.kind === 'call') {
    // The called version IS in here, and that is the opposite choice from a
    // transform above — for the reason the two differ. A transform's version is
    // this catalog's own record of an edit somebody made here; a call's version
    // is a different piece of code entirely. Repointing a node from `foo@1` to
    // `foo@2` changes what the load does as surely as rewiring it does, so it
    // is a new version of the graph and the run that used the old one stays
    // identifiable.
    return JSON.stringify([
      node.id,
      node.kind,
      node.callName,
      node.callVersion,
      sortedEntries(node.config),
      // Appended only for the non-default mode, exactly as `edge.branch` above
      // is appended only when there is a label. Every call node in every
      // deployment today is an envelope call — whether it says so or says
      // nothing — so every one of them hashes to the string it always did and
      // no stored graph is renumbered by picking up this release. See
      // `canonicalCallMode` for why the two spellings must fold together.
      ...canonicalCallMode(workflowCallMode(node)),
    ]);
  }
  if (node.kind === 'if') {
    return JSON.stringify([node.id, node.kind, ...canonicalPredicate(node.predicate)]);
  }
  if (node.kind === 'filter') {
    // `narrows` is in here as well as the predicate, and that is a decision
    // rather than completeness. It changes nothing about what the node computes
    // — but it is the acknowledgement that a published type is about to become a
    // subset, and a run that happened before anybody acknowledged that must stay
    // distinguishable from one that happened after. Sorted, so ticking the same
    // two boxes in the other order is not an edit.
    return JSON.stringify([
      node.id,
      node.kind,
      canonicalFilterPredicate(node.predicate),
      [...(node.narrows ?? [])].sort(),
    ]);
  }
  if (node.kind === 'rename') return canonicalRename(node);
  if (node.kind === 'aggregate') return canonicalAggregate(node);
  if (node.kind === 'lookup') return canonicalLookup(node);
  if (node.kind === 'sink') {
    return JSON.stringify([
      node.id,
      node.kind,
      node.targetType,
      node.mode ?? 'full',
      ...canonicalReuse(node),
    ]);
  }
  return unreachableNodeKind(node, 'workflowGraphHash');
}

/**
 * A source, canonicalised.
 *
 * Its own function, beside the ones every other configured kind already has, for
 * the reason `toTransformNode` is one package over: `canonicalNode` is a
 * dispatcher, and a dispatcher that also carries the longest of its cases inline
 * is where the next case gets written inline too. Nothing about what is hashed
 * changed with the move — this is the string it always produced.
 */
function canonicalSource(node: WorkflowSourceNode): string {
  return JSON.stringify([
    node.id,
    node.kind,
    node.sourceKind,
    node.connectionId ?? '',
    node.secretEnvVar ?? '',
    node.mode ?? 'full',
    // Sorted keys, so a canvas that rewrites the object in a different order
    // does not look like an edit.
    //
    // This is also where `objectSnapshot` enters the fingerprint, and it needs
    // no line of its own to do it: a config key that is absent contributes
    // nothing, so every source drawn before a snapshot could be named hashes to
    // exactly the string it always did, and a node repointed from the current
    // load to a named one is a new version of the graph — which it is, as surely
    // as repointing a SQL source at another query. The rule the rest of this
    // file applies by appending optional components only when set, this case
    // gets for free. What it does NOT get for free is the empty string: a form
    // that stored `objectSnapshot: ""` for a blank field would renumber every
    // graph it touched while meaning "the current one", which is why
    // `sourceConfigFrom` in the react package omits the key instead.
    sortedEntries(node.config),
    // Appended only when there is a reference, exactly as `edge.branch` above
    // is appended only when there is a label, and for the same reason: adding
    // reusable nodes to this file must not renumber the version of a single
    // graph that did not change. Every source drawn before they existed
    // hashes to the string it always did.
    ...canonicalReuse(node),
  ]);
}

/**
 * A rename, canonicalised.
 *
 * Sorted by source column, so a canvas that rewrites the object in a different
 * order is not an edit — the rule `sortedEntries` applies to a source's config,
 * and it is safe here for a reason specific to this node: the map is applied
 * *simultaneously*, so its order changes nothing about the result.
 *
 * `unnamed` is appended only when it is `drop`, exactly as `edge.branch` is
 * appended only when there is a label. Every rename that keeps its unnamed
 * columns — whether it says so or says nothing — hashes to one string, so
 * normalising the field on a canvas cannot renumber a graph. It is in there at
 * all because it decides which columns reach the sink.
 */
function canonicalRename(node: WorkflowRenameNode): string {
  return JSON.stringify([
    node.id,
    node.kind,
    sortedEntries(node.columns),
    ...(workflowRenameUnnamed(node) === 'drop' ? ['drop'] : []),
  ]);
}

/**
 * An aggregate, canonicalised.
 *
 * **`groupBy` is sorted and the aggregates are sorted by output name**, because
 * neither order changes what the node computes: a set of group-by columns
 * defines the same groups whatever order they are listed in, and two aggregates
 * are independent of each other. Order *is* what the output columns come out in,
 * and a record's key order is not something anything downstream reads — the sink
 * looks every property up by name. So reordering rows in the inspector is not an
 * edit and does not bump a version.
 *
 * Each aggregate's optional fields are appended **only when set**, exactly as
 * `edge.branch` and a rename's `unnamed` are, so the default has one spelling.
 * The point of that rule is the same one every time: adding a node kind to this
 * file must not renumber a graph that did not change. Here it holds for a
 * stronger reason as well — no stored graph contains an aggregate node at all,
 * because this release is the first one in which such a node can be saved, so
 * every existing graph's canonical string is byte-identical to what it was.
 */
function canonicalAggregate(node: WorkflowAggregateNode): string {
  const groupBy = [...(node.groupBy ?? [])].sort();
  const aggregates = [...(node.aggregates ?? [])]
    .sort((left, right) => (left.as < right.as ? -1 : left.as > right.as ? 1 : 0))
    .map((each) => [
      each.as,
      each.fn,
      each.column ?? '',
      ...(each.separator === undefined ? [] : [each.separator]),
      ...(each.maxLength === undefined ? [] : [each.maxLength]),
    ]);
  return JSON.stringify([
    node.id,
    node.kind,
    groupBy,
    aggregates,
    // In the fingerprint because it decides whether a run finishes or refuses,
    // which is a difference between two runs of "the same" graph worth being
    // able to point at. Appended only when set, so the default has one spelling.
    ...(node.maxGroups === undefined ? [] : [node.maxGroups]),
  ]);
}

/**
 * A lookup, canonicalised.
 *
 * `reference` is in here and it is the field somebody would be tempted to leave
 * out, because it names a node rather than describing an operation. It has to be
 * in: repointing the reference edge at a different node is a change to what the
 * load produces on every row, and it is one of the few edits that leaves the
 * canvas looking identical.
 *
 * The fields are sorted by reference column, safe for the reason a rename's map
 * is: the whole map is applied to one row at once, so its order changes nothing
 * about the result and a canvas rewriting the object in another order is not an
 * edit.
 *
 * `unmatched` is appended only when it is not the default, exactly as
 * `edge.branch` is appended only when there is a label. That rule buys nothing
 * today — no stored graph has a lookup in it, since the kind is new — and it is
 * followed anyway, because the version *after* this one is where a default gets
 * normalised onto the node by some canvas and renumbers every graph that has one.
 */
function canonicalLookup(node: WorkflowLookupNode): string {
  const unmatched = workflowLookupUnmatched(node);
  return JSON.stringify([
    node.id,
    node.kind,
    node.reference,
    node.key,
    node.referenceKey,
    sortedEntries(node.fields),
    ...(unmatched === 'null' ? [] : [unmatched]),
  ]);
}

/**
 * The reusable reference, as zero, one or two trailing hash components.
 *
 * Zero when there is no reference, which is what makes this additive: every
 * graph stored before reusable nodes existed produces the same canonical string
 * it always did, so no version is renumbered by a deployment picking up this
 * release. One when the reference follows the latest. Two when it is pinned.
 *
 * "Follows the latest" and "pinned to v1" hash differently, and they must:
 * moving a node off a pin is a real change to what it will run next month, and a
 * fingerprint that could not see it would let somebody unpin a shared sink with
 * no version bump and no diff — which is precisely the silence this feature was
 * built to end.
 */
/**
 * The call mode, as zero or one trailing hash component.
 *
 * Zero for `envelope`, and that is the opposite choice from {@link
 * canonicalReuse} beside it — for the opposite reason. There, absent and present
 * mean genuinely different things ("follow the latest" against "pinned to v1"),
 * so they must hash differently. Here absent and `'envelope'` are one behaviour
 * spelled two ways: a node that says `callMode: 'envelope'` puts precisely the
 * same bytes on the wire as a node that says nothing. A fingerprint that told
 * them apart would report an edit when a canvas normalised the field, which is
 * the cosmetic version bump {@link workflowGraphHash} exists to not do.
 *
 * `plain` earns its component, because it changes what the child receives.
 */
function canonicalCallMode(mode: WorkflowCallMode): unknown[] {
  if (mode === 'envelope') return [];
  if (mode === 'plain') return ['plain'];
  return unreachableCallMode(mode, 'workflowGraphHash');
}

function canonicalReuse(node: ReusableNodeRef): unknown[] {
  if (node.useId === undefined) return [];
  return node.useVersion === undefined ? [node.useId] : [node.useId, node.useVersion];
}

/**
 * The parts of a predicate that decide which branch runs.
 *
 * The kind leads, so the two tests can never canonicalise to the same string —
 * a gate switched from "is CLICKHOUSE_URL set" to "did 1 row arrive" is a
 * different pipeline on every deployment, and a hash that missed it would leave
 * two runs claiming the same graph version while having taken different halves
 * of it.
 */
function canonicalPredicate(predicate: WorkflowIfPredicate): unknown[] {
  if (predicate.kind === 'env') {
    // Both halves, because both decide which branch runs. `equals` being absent
    // is a *different* test from `equals` being the empty string — "set to
    // anything" against "set to nothing" — so the two must not fold together.
    return [predicate.kind, predicate.envVar, predicate.equals ?? null];
  }
  if (predicate.kind === 'rowCount') {
    return [predicate.kind, predicate.atLeast];
  }
  return unreachablePredicateKind(predicate, 'workflowGraphHash');
}

/**
 * The parts of a filter predicate that decide which rows survive.
 *
 * Which is all of them, so this is a faithful canonicalisation rather than a
 * selection — every field of every kind changes what a load publishes. What it
 * adds over `JSON.stringify` of the predicate is order-independence where order
 * is meaningless and order-*dependence* where it is not: the children of an
 * `all` are sorted, because `A and B` and `B and A` are the same filter and a
 * canvas that rewrites the array must not look like an edit; the `values` of a
 * `oneOf` are sorted for the same reason. The kind and the operator lead, so no
 * two shapes can canonicalise to the same string.
 *
 * `values` is deliberately *not* deduplicated. A duplicate changes nothing about
 * the result, but removing one here would make the hash disagree with what is
 * stored, and the fingerprint is meant to answer "is this the same graph" rather
 * than "is this an equivalent graph".
 */
function canonicalFilterPredicate(predicate: WorkflowFilterPredicate): string {
  if (predicate.kind === 'all' || predicate.kind === 'any') {
    return JSON.stringify([
      predicate.kind,
      predicate.children.map((child) => canonicalFilterPredicate(child)).sort(),
    ]);
  }
  if (predicate.kind === 'oneOf') {
    return JSON.stringify([
      predicate.kind,
      predicate.column,
      predicate.operator,
      [...predicate.values].map((value) => JSON.stringify(value)).sort(),
    ]);
  }
  if (predicate.kind === 'present') {
    return JSON.stringify([predicate.kind, predicate.column, predicate.operator]);
  }
  if (predicate.kind === 'compare') {
    return JSON.stringify([predicate.kind, predicate.column, predicate.operator, predicate.value]);
  }
  return unreachableFilterPredicateKind(predicate, 'workflowGraphHash');
}

/* --- what the graph knows about columns ---------------------------------- */

/**
 * Every column a filter predicate names, once each, in the order they appear.
 *
 * Its own function rather than a walk inlined into the validator, because two
 * things want it — the refusal below and anything on a screen that wants to say
 * which columns a node depends on — and a second copy of a tree walk is a second
 * copy that forgets the `oneOf` branch.
 */
export function workflowFilterColumns(predicate: WorkflowFilterPredicate): string[] {
  const found: string[] = [];
  const visit = (each: WorkflowFilterPredicate): void => {
    if (each.kind === 'all' || each.kind === 'any') {
      for (const child of each.children) visit(child);
      return;
    }
    if (!found.includes(each.column)) found.push(each.column);
  };
  visit(predicate);
  return found;
}

/**
 * The columns that can reach this node, when the graph knows — and `undefined`
 * when it does not.
 *
 * ## What this is for
 *
 * It is the one thing a declarative rename buys that a transform cannot, and it
 * is worth being precise about how far it reaches rather than overselling it.
 *
 * With a JS transform, the catalog cannot know what columns come out — the
 * answer is inside a function body — which is why the property-name rule in
 * `property-names.ts` fires at publish time and why a mismatch between a
 * property and a record key is discovered as a column of NULLs. A rename is
 * **data**, so for one arrangement the answer is exact:
 *
 * > A rename with `unnamed: 'drop'` produces its targets and **nothing else**,
 * > whatever it was handed.
 *
 * That set is *closed* — an upper bound that holds regardless of what is
 * upstream — and it survives every node that does not touch columns. So a filter
 * or a second rename downstream of one can be told, at authoring time, that it
 * names a column which cannot be there.
 *
 * ## What it deliberately does not claim
 *
 * - **It is an upper bound, not the output.** A target only appears in a row
 *   whose input actually held the source column. So a column *inside* the set
 *   may still be absent, and nothing here says otherwise.
 * - **A `keep` rename tells you nothing on its own.** Its output is its input
 *   with some keys re-labelled, and its input is unknown unless something
 *   upstream closed it. So `undefined` propagates, and that is the honest
 *   answer rather than an empty set.
 * - **A transform and a call are always unknown.** A transform is a function
 *   body; a call is a workflow this graph does not own.
 * - **A source is unknown, with one exception, and the exception needs a
 *   lookup.** Every kind that reaches an outside system has a shape discovered
 *   against that system rather than declared in the graph. A `catalog` source
 *   is the one kind whose shape is *already published*: it names an object
 *   type, and the type's properties are exactly the keys its records carry —
 *   see `fetchCatalog`, which asks the store for those properties by name.
 *
 *   But the properties are not in the graph either. The graph holds a type
 *   **name**; the columns live in the catalog's registry, which this function is
 *   pure and dependency-free in order not to reach. So the answer is a lookup
 *   the caller supplies — {@link WorkflowColumnKnowledge} — and with no lookup
 *   the answer stays `undefined`. That is the honest shape of the claim: a
 *   caller that can see the catalog gets column checking through a source, which
 *   nothing else in this file can offer, and a caller that cannot see it is told
 *   nothing rather than told an empty set.
 * - **It says nothing about a sink's declared properties.** That is the check
 *   worth wanting — "this sink writes a property no upstream node produces" —
 *   and it is *not* available here: a {@link WorkflowSinkNode} carries a
 *   `targetType` and nothing else, so the property list would have to be
 *   threaded into a validator that is pure and dependency-free on purpose. What
 *   is built instead is the run log, which prints the columns a rename produced.
 *
 * Cycles answer `undefined` rather than looping. `validateWorkflow` refuses a
 * cyclic graph before it gets here, but the canvas calls this while a graph is
 * being drawn and is entitled to a wrong-but-terminating answer.
 */
export function workflowKnownColumns(
  graph: WorkflowGraph,
  nodeId: string,
  knowledge?: WorkflowColumnKnowledge,
  onlyFrom?: WorkflowInputFilter,
): ReadonlySet<string> | undefined {
  const nodes = graph.nodes ?? [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const { incoming } = buildAdjacency(nodes, graph.edges ?? []);
  const answered = new Map<string, ReadonlySet<string> | undefined>();
  const open = new Set<string>();

  const outOf = (id: string): ReadonlySet<string> | undefined => {
    if (answered.has(id)) return answered.get(id);
    // A loop. Answered as unknown and remembered, so the walk terminates and so
    // that a second question about the same node does not re-enter it.
    if (open.has(id)) return undefined;
    const node = byId.get(id);
    if (!node) return undefined;
    open.add(id);
    const produced = producedColumns(node, (only) => intoNode(id, only), knowledge);
    open.delete(id);
    // Memoised without the filter, and safe because the filter is only ever
    // applied at the node being *asked about*: `outOf` answers what a node
    // passes on, which does not depend on who is asking.
    answered.set(id, produced);
    return produced;
  };

  const intoNode = (id: string, only?: WorkflowInputFilter): ReadonlySet<string> | undefined => {
    const feeds = (incoming.get(id) ?? []).filter((from) => only?.(from) ?? true);
    if (feeds.length === 0) return undefined;
    const union = new Set<string>();
    for (const from of feeds) {
      const upstream = outOf(from);
      // One unknown input makes the whole position unknown: the rows arrive
      // concatenated, so a column any one of them carries is a column this node
      // can see.
      if (upstream === undefined) return undefined;
      for (const column of upstream) union.add(column);
    }
    return union;
  };

  return intoNode(nodeId, onlyFrom);
}

/**
 * Which of a node's inbound edges a question is about.
 *
 * One node kind needs this and it is {@link WorkflowLookupNode}, which is the
 * only one whose inputs are not interchangeable: the reference side is held as a
 * map and its columns do **not** flow on, so the union of everything wired in is
 * the wrong answer to "what does this node pass down". Without the distinction
 * the walk would report the reference's columns as available downstream, and a
 * filter naming one of them would be accepted by the validator and then match no
 * row at run time — the precise silent failure `checkColumnsProduced` exists to
 * catch, produced by the check itself.
 *
 * Optional everywhere it appears, and omitting it means every inbound edge —
 * which is what every other kind wants and what every existing caller gets.
 */
export type WorkflowInputFilter = (fromNodeId: string) => boolean;

/**
 * The two column sets a lookup sees, told apart.
 *
 * Exported because three callers need the same split and each one getting it
 * right separately is how they come to disagree: the validator refuses a key
 * column that is not on the driving side, the walk answers what the node passes
 * on, and the inspector says both out loud on the screen where the columns are
 * typed.
 *
 * Either side answers `undefined` for the ordinary reason — see
 * {@link workflowKnownColumns} — and `undefined` must not be read as empty.
 */
export function workflowLookupColumns(
  graph: WorkflowGraph,
  node: WorkflowLookupNode,
  knowledge?: WorkflowColumnKnowledge,
): { driving: ReadonlySet<string> | undefined; reference: ReadonlySet<string> | undefined } {
  const named = typeof node.reference === 'string' ? node.reference : '';
  return {
    driving: workflowKnownColumns(graph, node.id, knowledge, (from) => from !== named),
    reference:
      named.length === 0
        ? undefined
        : workflowKnownColumns(graph, node.id, knowledge, (from) => from === named),
  };
}

/**
 * What a caller can tell the column walk that the graph does not hold.
 *
 * One lookup, because there is one thing: the properties of a published object
 * type, which is what a `catalog` source's records are keyed by. Optional in
 * every signature that takes it and `undefined` is a supported answer with its
 * own meaning — "this console cannot see a type by that name" is not "that type
 * has no columns", and an empty set would be read as the second.
 *
 * A lookup rather than a map, so a caller that already holds the types answers
 * from what it holds, and one that would have to fetch them can decline by not
 * passing this at all.
 */
export interface WorkflowColumnKnowledge {
  /** The property names of a published type, or nothing if it cannot be seen. */
  columnsOfType(typeName: string): Iterable<string> | undefined;
}

/**
 * What one node passes on, given what reaches it.
 *
 * The upstream set is a thunk rather than a value because the one case that
 * makes this function worth having does not need it: a rename that drops its
 * unnamed columns answers from its own config, so the walk stops there rather
 * than climbing to a source it would learn nothing from.
 *
 * Ends in {@link unreachableNodeKind}, so a node kind added without an answer
 * here is a compile error rather than a silent `undefined` — which would be the
 * *safe* wrong answer and would therefore never be noticed.
 */
function producedColumns(
  node: WorkflowNode,
  upstream: (only?: WorkflowInputFilter) => ReadonlySet<string> | undefined,
  knowledge: WorkflowColumnKnowledge | undefined,
): ReadonlySet<string> | undefined {
  if (node.kind === 'lookup') return lookupProducedColumns(node, upstream);
  if (node.kind === 'rename') return renameProducedColumns(node, upstream);
  // The one kind whose output set is *exact* rather than an upper bound, and it
  // is exact without looking upstream at all: an aggregate emits its group-by
  // columns and its named aggregates on every record it produces, whatever it
  // was handed and whatever the values turned out to be. See
  // {@link workflowAggregateOutputColumns} for the one thing it does not claim.
  if (node.kind === 'aggregate') return new Set(workflowAggregateOutputColumns(node));
  // Neither of these touches a column: a filter decides which *rows* survive and
  // an `if` decides which *nodes* run. Both hand on exactly the shape they were
  // given, which is what makes a closed set survive one.
  if (node.kind === 'filter' || node.kind === 'if') return upstream();
  // A source is the one kind whose answer depends on which *source* kind it is.
  if (node.kind === 'source') return sourceProducedColumns(node, knowledge);
  // A transform's shape is inside a function body, a call's belongs to a workflow
  // this graph does not own, and nothing reads a sink's output. See
  // {@link workflowKnownColumns}.
  if (node.kind === 'transform' || node.kind === 'call' || node.kind === 'sink') {
    return undefined;
  }
  return unreachableNodeKind(node, 'workflowKnownColumns');
}

/**
 * What a rename passes on, given what reaches it.
 *
 * The one that makes the upstream argument a thunk: a rename that drops its
 * unnamed columns answers from its own config, so the walk stops here rather
 * than climbing to a source it would learn nothing from.
 */
function renameProducedColumns(
  node: WorkflowRenameNode,
  upstream: (only?: WorkflowInputFilter) => ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
  if (workflowRenameUnnamed(node) === 'drop') return new Set(Object.values(node.columns ?? {}));
  const known = upstream();
  if (known === undefined) return undefined;
  const renamed = new Set<string>();
  for (const column of known) renamed.add(node.columns?.[column] ?? column);
  return renamed;
}

/**
 * What a lookup passes on, which is not what it was given.
 *
 * The reference side is asked *not* to contribute, and that is the whole reason
 * {@link producedColumns} hands its caller a filter. Its rows are held as a map
 * and never passed on, so a column that only exists over there is not a column
 * anything below this node can see — and a set that claimed otherwise would make
 * the validator accept a filter that matches no row, which is the precise failure
 * `checkColumnsProduced` exists to catch.
 *
 * Exact rather than an upper bound, and that is the payoff of the config being
 * data: what leaves a lookup is what arrived plus the names it was told to add,
 * and nothing else can appear. Under `unmatched: 'null'` and `'fail'` every row
 * carries every target; under `'drop'` the rows that would not have are gone, so
 * it holds there too.
 */
function lookupProducedColumns(
  node: WorkflowLookupNode,
  upstream: (only?: WorkflowInputFilter) => ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
  const named = typeof node.reference === 'string' ? node.reference : '';
  const driving = upstream((from) => from !== named);
  if (driving === undefined) return undefined;
  const enriched = new Set(driving);
  for (const to of Object.values(node.fields ?? {})) enriched.add(to);
  return enriched;
}

/**
 * What a source produces, per source kind.
 *
 * Exhaustive over {@link CONNECTOR_KINDS} rather than one blanket `undefined`
 * for the whole node kind, and that is the point of the function existing: the
 * blanket answer was correct for five kinds and became wrong for the sixth
 * without anything failing to compile. Ending in
 * {@link unreachableConnectorKind} makes the seventh a build error here.
 *
 * Four of the five outside systems answer `undefined` for the same reason: what
 * an HTTP endpoint, a file, a bucket or a query produces is discovered against
 * the live system, and the graph holds an address rather than a shape.
 *
 * `inline` answers `undefined` too, and that one is a judgement rather than an
 * absence. The records are *in the config*, so their keys could be read off
 * them — but they are a sample somebody pasted to try a transform against, and
 * a set derived from a sample is not closed: the real load reads the same source
 * with more records in it and no reason for them to share a key set. Treating
 * three pasted objects as the definition of a column set would refuse a filter
 * that is going to be right.
 *
 * `catalog` is the one that answers, when a caller supplied the lookup. Its
 * records are the store's own rows, keyed by the property names of the type it
 * names — `fetchCatalog` asks for exactly those and the store returns exactly
 * those — so the set is closed in the sense {@link workflowKnownColumns}
 * requires: an upper bound that holds whatever is upstream, since nothing is.
 *
 * ## …and it stops answering the moment the node names a snapshot
 *
 * This is the subtle one, and the answer went the other way at first. The
 * argument for keeping the published set is that the store selects the type's
 * *declared* properties whatever snapshot is being read, so the record keys come
 * back the same either way — a property added after the old load simply arrives
 * null. On that reading the set is still an upper bound and still closed.
 *
 * It is wrong, and it is wrong in **both** directions, which is what settles it.
 * The published properties describe the type as it is declared *now*; the
 * snapshot was written under whatever was declared *then*, and nothing in the
 * graph, the registry or this function can say whether those are the same
 * declaration. Rename a property — publish `unit_mel`, load, republish as
 * `unitMel` — and reading the old snapshot gives:
 *
 * - a filter on `unitMel` **allowed**, because the published set has it, that
 *   matches no row, because that column is null for every row of that load. The
 *   graph comes out empty and green: the failure this whole check exists to
 *   catch, waved through by the check itself.
 * - a filter on `unit_mel` **refused**, because the published set no longer has
 *   it — a wrong refusal of a graph that is right about the load it named.
 *
 * So the published schema is a claim about the type and not about the snapshot,
 * and the two are the same claim only for the snapshot the type is serving.
 * Where a claim cannot be proved this file says `undefined` and stays silent
 * — the answer it already gives for four kinds — rather than a set that is
 * confidently the wrong shape.
 */
function sourceProducedColumns(
  node: WorkflowSourceNode,
  knowledge: WorkflowColumnKnowledge | undefined,
): ReadonlySet<string> | undefined {
  const kind = node.sourceKind;
  if (kind === 'http' || kind === 'sql' || kind === 'file' || kind === 's3' || kind === 'inline') {
    return undefined;
  }
  if (kind === 'catalog') {
    // A named snapshot is a load whose shape the published type does not
    // describe. See the docblock: silence, not the current property set.
    if (workflowSourceSnapshot(node) !== undefined) return undefined;
    const named = workflowSourceObjectType(node);
    if (named === undefined || knowledge === undefined) return undefined;
    const columns = knowledge.columnsOfType(named);
    // Absent means "this caller cannot see a type by that name", which is not
    // the same as a type with no columns and must not become an empty set — a
    // graph read by a console that has not loaded its types would otherwise have
    // every filter below the source refused.
    return columns === undefined ? undefined : new Set(columns);
  }
  return unreachableConnectorKind(kind, 'workflowKnownColumns');
}

/**
 * That no node names a column the graph can prove is not there.
 *
 * Only where {@link workflowKnownColumns} answers: downstream of a rename that
 * drops what it does not name, or — when the caller supplied a
 * {@link WorkflowColumnKnowledge} — downstream of a `catalog` source, whose
 * columns are the named type's published properties. Everywhere else this is
 * silent, and that silence is correct rather than a gap being tolerated:
 * refusing a column the graph merely has no opinion about would make every
 * filter downstream of a transform unsaveable.
 *
 * A refusal rather than a warning, because both failures are silent and total.
 * A filter on a column that cannot exist matches no row — a comparison against
 * an absent column is false under the three-valued logic
 * {@link workflowFilterMatches} implements, *including the inverses* — so the
 * load comes out empty and every node reports success. A rename of a column that
 * cannot exist renames nothing, so the target is absent, and a sink writing it
 * commits NULL into every row. That is the exact shape `property-names.ts` was
 * written about, one node upstream of where it can be caught.
 */
function checkColumnsProduced(
  graph: WorkflowGraph,
  issues: WorkflowValidationIssue[],
  knowledge: WorkflowColumnKnowledge | undefined,
): void {
  for (const node of graph.nodes ?? []) {
    // Narrowed off the union rather than tested with a property check, so a kind
    // that starts naming columns without being answered for here is a type error
    // at `missingColumnMessage` and not a check that silently passes.
    if (node.kind === 'lookup') checkLookupColumns(graph, node, issues, knowledge);
    else if (node.kind === 'filter' || node.kind === 'rename' || node.kind === 'aggregate') {
      checkNamedColumns(graph, node, issues, knowledge);
    }
  }
}

/**
 * The columns a node names, per kind that names any.
 *
 * Its own function so the union it takes and the union
 * {@link missingColumnMessage} takes are the same three kinds written down
 * twice — which is what makes a fourth kind that starts naming columns a type
 * error in both places rather than a check that silently passes.
 */
function columnsNamedBy(
  node: WorkflowFilterNode | WorkflowRenameNode | WorkflowAggregateNode,
): string[] {
  if (node.kind === 'filter') return workflowFilterColumns(node.predicate);
  if (node.kind === 'rename') return Object.keys(node.columns ?? {});
  return workflowAggregateColumns(node);
}

/**
 * The columns a filter, a rename or an aggregate names, checked against
 * everything reaching the node.
 *
 * The union is the right set for these three, and it is the whole difference
 * from {@link checkLookupColumns}: the rows a multi-input node receives arrive
 * concatenated, so a column any one of its inputs carries is a column it can
 * see. A lookup is the one kind that is not like that — its reference is held as
 * a map and never passed on — which is why it is dispatched away from here
 * rather than folded in.
 */
function checkNamedColumns(
  graph: WorkflowGraph,
  node: WorkflowFilterNode | WorkflowRenameNode | WorkflowAggregateNode,
  issues: WorkflowValidationIssue[],
  knowledge: WorkflowColumnKnowledge | undefined,
): void {
  const named = columnsNamedBy(node);
  if (named.length === 0) return;
  const known = workflowKnownColumns(graph, node.id, knowledge);
  if (known === undefined) return;
  const missing = named.filter((column) => column.length > 0 && !known.has(column));
  if (missing.length === 0) return;
  issues.push({
    code: 'column-not-produced',
    nodeIds: [node.id],
    message: missingColumnMessage(node, missing, known),
  });
}

/**
 * A lookup's columns, checked against the side each of them lives on.
 *
 * Its own function rather than a branch inside {@link checkColumnsProduced},
 * because a lookup is the one node whose named columns do not all come from one
 * place: `key` is on the rows being enriched, and `referenceKey` and every field
 * source are on the reference. Folding it into the loop above would have meant
 * checking both against the union — which is *worse than not checking*, because
 * the union would accept a key column that only exists on the reference. That
 * join matches nothing on every row and the load commits, which is what this node
 * is for.
 *
 * What is deliberately **not** checked here is a field landing on a name the
 * driving rows already carry. See {@link checkLookupDriving}.
 *
 * Every check is skipped where the set is unknown, for the reason the walk
 * answers `undefined` rather than empty: silence is correct here, and refusing a
 * column the graph merely has no opinion about would make every lookup below a
 * transform unsaveable.
 */
function checkLookupColumns(
  graph: WorkflowGraph,
  node: WorkflowLookupNode,
  issues: WorkflowValidationIssue[],
  knowledge: WorkflowColumnKnowledge | undefined,
): void {
  const { driving, reference } = workflowLookupColumns(graph, node, knowledge);
  if (driving !== undefined) checkLookupDriving(node, driving, issues);
  if (reference !== undefined) checkLookupReference(node, reference, issues);
}

/** `"a", "b"`, for a message that has to name a set of columns. */
function quotedColumns(names: Iterable<string>): string {
  return [...names].map((column) => JSON.stringify(column)).join(', ');
}

/**
 * The key this lookup matches on, against the rows it enriches.
 *
 * The *driving* set specifically, and pooling the inputs would make this wrong in
 * the dangerous direction: a key column that exists only on the reference would
 * be accepted here and then match nothing on every row.
 *
 * ## Why a name the driving rows already carry is not refused here
 *
 * Because *that is the normal case*, and refusing it made the node unable to do
 * the one thing it was built for. A published object type declares the columns it
 * holds, so a graph that reads a type back to enrich it receives every one of
 * those columns — `SubwoReplica` hands over 44,720 rows all carrying `planName`,
 * `planDescription` and `unitMel` with `null` in them, which is precisely the
 * three columns the lookup exists to fill. Whether a column holds a *value* is a
 * fact about the data and not about the graph, so the run decides it, per row:
 * empty is filled and occupied fails the node, naming the row. See
 * `withLookupFields`.
 */
function checkLookupDriving(
  node: WorkflowLookupNode,
  driving: ReadonlySet<string>,
  issues: WorkflowValidationIssue[],
): void {
  if (typeof node.key === 'string' && node.key.length > 0 && !driving.has(node.key)) {
    issues.push({
      code: 'column-not-produced',
      nodeIds: [node.id],
      message: `Lookup "${node.name}" (${node.id}) matches on ${quotedColumns([node.key])}, and nothing feeding the rows it enriches produces that column. Something above this node closes the column set — a rename that drops what it does not name, or a source reading a published object type — so what reaches here is exactly ${quotedColumns(driving)}. A key column that is not there has no key on any row, so nothing would match and every row would come out with the enriched columns null.`,
    });
  }
}

/** The reference key and every field source, against the reference side only. */
function checkLookupReference(
  node: WorkflowLookupNode,
  reference: ReadonlySet<string>,
  issues: WorkflowValidationIssue[],
): void {
  const wanted = [
    ...(typeof node.referenceKey === 'string' && node.referenceKey.length > 0
      ? [node.referenceKey]
      : []),
    ...Object.keys(node.fields ?? {}).filter((from) => from.length > 0),
  ];
  const missing = wanted.filter((column) => !reference.has(column));
  if (missing.length === 0) return;
  issues.push({
    code: 'column-not-produced',
    nodeIds: [node.id, node.reference],
    message: `Lookup "${node.name}" (${node.id}) reads ${quotedColumns(missing)} off its reference rows, and nothing on that side produces ${missing.length === 1 ? 'that column' : 'those columns'} — what reaches it is exactly ${quotedColumns(reference)}. A reference key that is not there means no reference row has a key, so nothing matches; a field that is not there lands as undefined on every row that did.`,
  });
}

/** The sentence {@link checkColumnsProduced} says, per kind. */
function missingColumnMessage(
  node: WorkflowFilterNode | WorkflowRenameNode | WorkflowAggregateNode,
  missing: readonly string[],
  known: ReadonlySet<string>,
): string {
  const quoted = (names: Iterable<string>) =>
    [...names].map((column) => JSON.stringify(column)).join(', ');
  const consequence =
    node.kind === 'filter'
      ? 'A test on a column that is not there matches no row — not even a "does not equal" test — so this load would come out empty and every node would report success.'
      : node.kind === 'rename'
        ? 'A rename of a column that is not there does nothing, so the column it was meant to produce is absent and a sink writing it commits NULL into every row.'
        : // Both halves of an aggregate fail silently, and they fail differently,
          // which is why this sentence names both rather than picking one.
          'Grouping on a column that is not there puts every record into one null-keyed group, so a summary of sixteen thousand work orders comes out as a single row. Aggregating one that is not there answers null for every group, which a sink commits as a column of NULLs. Neither reports an error.';
  const label = node.kind === 'filter' ? 'Filter' : node.kind === 'rename' ? 'Rename' : 'Aggregate';
  return `${label} "${node.name}" (${node.id}) names ${quoted(missing)}, and nothing upstream produces ${missing.length === 1 ? 'that column' : 'those columns'}. Something above this node closes the column set — a rename that drops what it does not name, an aggregate, or a source reading a published object type — so what reaches here is exactly ${quoted(known)}. ${consequence}`;
}

function sortedEntries(config: Record<string, unknown>): Array<[string, unknown]> {
  return Object.keys(config)
    .sort()
    .map((key) => [key, config[key]]);
}

function fnv1a(input: string, offset: number): string {
  let hash = offset;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    // The 32-bit FNV prime, by shifts rather than multiplication, so the result
    // stays inside a 32-bit integer instead of drifting through float precision.
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    hash >>>= 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Narrow a stored node, loudly.
 *
 * Used when reading a graph back out of a JSON column, and it throws rather than
 * skipping what it does not recognise for a reason specific to graphs: dropping
 * an unknown node silently changes what the workflow does — the surrounding
 * edges then point at nothing, or worse, the graph still validates and simply
 * omits a step — and a load that quietly ran nine of ten nodes is far harder to
 * notice than one that refused to start.
 */
export function isWorkflowNode(value: unknown): value is WorkflowNode {
  if (typeof value !== 'object' || value === null) return false;
  const kind = Reflect.get(value, 'kind');
  if (!isWorkflowNodeKind(kind)) return false;
  // Everything every kind carries, checked once before the narrowing below
  // rather than inside the branches that could carry it. See {@link hasNodeBase}.
  if (!hasNodeBase(value)) return false;
  if (kind === 'transform') {
    return typeof Reflect.get(value, 'transformId') === 'string';
  }
  if (kind === 'sink') {
    return typeof Reflect.get(value, 'targetType') === 'string';
  }
  if (kind === 'call') return isCallNodeShape(value);
  if (kind === 'if') {
    // The predicate in full, refused rather than defaulted: a gate read back
    // without a test it recognises would have to invent one, and inventing one
    // means half the graph runs on a decision nobody made.
    return isWorkflowIfPredicate(Reflect.get(value, 'predicate'));
  }
  if (kind === 'filter') {
    return isNarrowsList(Reflect.get(value, 'narrows'))
      ? isWorkflowFilterPredicate(Reflect.get(value, 'predicate'))
      : false;
  }
  if (kind === 'rename') return isRenameNodeShape(value);
  if (kind === 'aggregate') return isAggregateNodeShape(value);
  if (kind === 'lookup') return isLookupNodeShape(value);
  if (kind === 'source') return isSourceNodeShape(value);
  return isWorkflowNodeKindUnhandled(kind);
}

/**
 * Everything a `source` node carries.
 *
 * Its own function beside the four kinds that already have one, and for the
 * reason those have one: {@link isWorkflowNode} is a narrowing dispatcher, and a
 * dispatcher that also carries its cases inline stops being readable at exactly
 * the point a new kind is added to it.
 */
function isSourceNodeShape(value: object): boolean {
  const sourceKind = Reflect.get(value, 'sourceKind');
  const config = Reflect.get(value, 'config');
  return isConnectorKind(sourceKind) && typeof config === 'object' && config !== null;
}

/**
 * Everything a `rename` node carries.
 *
 * `unnamed` absent is accepted and always will be — it is what every rename
 * written before the field existed carries, and it means `keep`. A value that is
 * present and unrecognised is refused rather than defaulted, for the reason an
 * unrecognised `edge.branch` is: reading it back as `keep` would turn a
 * projection into a pass-through silently, and the sink would commit every
 * column the author meant to remove.
 */
function isRenameNodeShape(value: object): boolean {
  const unnamed = Reflect.get(value, 'unnamed');
  if (unnamed !== undefined && !isWorkflowRenameUnnamed(unnamed)) return false;
  return isWorkflowRenameColumns(Reflect.get(value, 'columns'));
}

/**
 * Everything an `aggregate` node carries, through the one refusal list.
 *
 * The whole node rather than field by field, so a stored aggregate is read back
 * under exactly the rule that would have refused to store it. Refused rather
 * than repaired, the stance every guard in this file takes: an aggregate read
 * back with one entry silently dropped is a load that commits a column of nulls
 * under a name somebody put in an object type on purpose, and one read back with
 * its `groupBy` dropped is a load that commits a single row.
 */
function isAggregateNodeShape(value: object): boolean {
  return (
    aggregateRefusals({
      groupBy: Reflect.get(value, 'groupBy'),
      aggregates: Reflect.get(value, 'aggregates'),
      maxGroups: Reflect.get(value, 'maxGroups'),
    }).length === 0
  );
}

/**
 * Everything a `lookup` node carries.
 *
 * `reference` is checked as a non-empty string and no further, because whether
 * it names a node that is actually wired in is a fact about the graph and this
 * guard sees one node. `validateWorkflow` owns that, and refuses it loudly.
 *
 * An unrecognised `unmatched` is refused rather than defaulted, and this is the
 * one where defaulting would be worst of the three kinds that have the same
 * field: reading an unknown word back as `null` would turn a `fail` — which
 * somebody chose because the reference is a prerequisite — into a load that
 * commits nulls and reports success.
 */
function isLookupNodeShape(value: object): boolean {
  const unmatched = Reflect.get(value, 'unmatched');
  if (unmatched !== undefined && !isWorkflowLookupUnmatched(unmatched)) return false;
  const reference = Reflect.get(value, 'reference');
  if (typeof reference !== 'string' || reference.length === 0) return false;
  // Read into an `unknown` before the guard, so the narrowing that follows is
  // the guard's and not an assertion dressed as one.
  const fields: unknown = Reflect.get(value, 'fields');
  if (!isWorkflowLookupFields(fields)) return false;
  const key: unknown = Reflect.get(value, 'key');
  const referenceKey: unknown = Reflect.get(value, 'referenceKey');
  return lookupConfigRefusals({ key, referenceKey, fields }).length === 0;
}

/**
 * Everything a `call` node carries, checked as strictly as a source's.
 *
 * Its own function rather than a branch of {@link isWorkflowNode}, which the
 * complexity bound will not hold any more of — and the split is where it should
 * be, because this is the kind with the most to check.
 *
 * A stored call node missing its version is a node that would run whatever is
 * registered today, which is the failure the pin exists to remove, and a graph
 * that half-narrows is a load that runs nine nodes of ten. A `callMode` that is
 * present and unrecognised is refused rather than dropped, for the reason an
 * unrecognised `edge.branch` is: reading it back as the default would turn a
 * plain call into an envelope call silently, and the callee would be handed a
 * payload nobody authored. Absent is accepted and always will be — it is what
 * every call node written before the field existed carries, and it means the
 * envelope, which is what those nodes have always sent.
 */
function isCallNodeShape(value: object): boolean {
  const callMode = Reflect.get(value, 'callMode');
  if (callMode !== undefined && !isWorkflowCallMode(callMode)) return false;
  const config = Reflect.get(value, 'config');
  return (
    typeof Reflect.get(value, 'callName') === 'string' &&
    typeof Reflect.get(value, 'callVersion') === 'string' &&
    typeof config === 'object' &&
    config !== null &&
    !Array.isArray(config)
  );
}

/**
 * Whether a stored `narrows` is one this build can read.
 *
 * Checked as strictly as the predicate beside it, and it has to be:
 * {@link WorkflowFilterNode.narrows} is what stands between "filter into the
 * type that already exists" and a published snapshot quietly becoming a subset.
 * A value that is not a list of strings is refused rather than dropped, because
 * dropping it turns a graph somebody acknowledged into one that never was — and
 * `validateWorkflow` would then refuse it with a message about a field they did
 * fill in.
 *
 * Absent is accepted, because that is what every filter narrowing nothing looks
 * like and what every node stored before this field existed is.
 */
function isNarrowsList(value: unknown): boolean {
  if (value === undefined) return true;
  return Array.isArray(value) && value.every((type) => typeof type === 'string');
}

/**
 * A version pin as it comes back out of a JSON column: absent, or a whole number
 * of at least one.
 *
 * The same rule {@link checkVersionPins} states, applied at the read boundary,
 * because the two answer different questions about the same field. The validator
 * tells an author their graph will not run; this decides whether a graph stored
 * by some other build can be read at all. Absent is accepted and always will be
 * — it is what every node written before pins existed carries, and it means
 * "follows the latest", which is exactly what those nodes have always done.
 */
function isOptionalVersion(value: unknown): boolean {
  if (value === undefined) return true;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/**
 * Everything every node kind carries, whatever kind it is: its identity, and
 * the things it points at outside itself.
 *
 * Checked once, before {@link isWorkflowNode} narrows per kind, rather than in
 * the branches that could carry each field. The references are declared on two
 * members of the union and a node arriving as JSON does not respect that, so a
 * single check is both cheaper and stricter than two — and a kind that becomes
 * reusable later inherits it rather than having to remember it.
 *
 * A pin read back as `"3"` or as `0` names no stored version, and the resolution
 * happens inside a durable step in the middle of a load. So it is refused where
 * a graph is read out of a column rather than surviving as far as the run that
 * cannot honour it.
 */
function hasNodeBase(value: object): boolean {
  if (typeof Reflect.get(value, 'id') !== 'string') return false;
  if (typeof Reflect.get(value, 'name') !== 'string') return false;
  if (!isOptionalVersion(Reflect.get(value, 'transformVersion'))) return false;
  if (!isOptionalVersion(Reflect.get(value, 'useVersion'))) return false;
  const useId = Reflect.get(value, 'useId');
  return useId === undefined || typeof useId === 'string';
}

/**
 * The narrowing counterpart of {@link unreachableNodeKind}.
 *
 * A guard cannot take a `never` — `kind` here is a string that
 * {@link isWorkflowNodeKind} already accepted — so exhaustiveness is bought by
 * assigning it to one, which is the compile error a new kind has to answer, and
 * refusing the value at run time, which is what a build that skipped this file
 * would do to a node it has no rule for.
 */
function isWorkflowNodeKindUnhandled(kind: never): false {
  void kind;
  return false;
}

export function isWorkflowEdge(value: unknown): value is WorkflowEdge {
  if (typeof value !== 'object' || value === null) return false;
  // A `branch` that is present and unrecognised is refused rather than dropped,
  // for the reason `isWorkflowNode` refuses an unknown node: an edge silently
  // read back without its label is a wire that stops belonging to a branch, and
  // everything behind it stops running with nothing to point at.
  const branch = Reflect.get(value, 'branch');
  if (branch !== undefined && !isWorkflowBranchLabel(branch)) return false;
  return (
    typeof Reflect.get(value, 'from') === 'string' && typeof Reflect.get(value, 'to') === 'string'
  );
}

/**
 * Holding and serving workflows.
 *
 * Its own interface, mixed into {@link CatalogPipelineStore} as optional
 * members, because a store may legitimately not have these — the routing proxy
 * in the MikroORM package and any store written against the previous shape of
 * this interface both implement `CatalogPipelineStore` today, and turning that
 * into a compile error would be a breaking change for a feature that is
 * additive. {@link supportsWorkflows} is how a caller asks, and "this deployment
 * cannot hold workflows" is then a sentence a UI can say rather than a method
 * that is missing at run time.
 */
export interface CatalogWorkflowStore {
  listWorkflows(): Promise<CatalogWorkflow[]>;
  getWorkflow(id: string): Promise<CatalogWorkflow | undefined>;
  /**
   * Writes. Validates only what it must.
   *
   * A **draft** is written without validating, which is the whole of the change
   * and the reason {@link WORKFLOW_STATUSES} exists: a graph you have not
   * finished has to be storable, or closing the tab loses it. A **ready**
   * workflow is still validated on every save, because it is the one that runs.
   *
   * `status` is not an input. A save cannot promote a draft to ready — that is
   * {@link publishWorkflow}, which exists so there is one place that validates
   * and one place that can explain why it refused. A save of an already-ready
   * workflow keeps it ready, and **refuses an edit that would make it invalid**
   * rather than quietly demoting it to draft. Demotion was the other option and
   * it is the one that loses a running pipeline silently: a connector may only
   * point at a ready graph, so a save that dropped the status would disable a
   * scheduled load with nothing said to anybody. Refusing puts the error in
   * front of the person who is editing, at the moment they edit. To park a
   * broken idea on a live graph, {@link unpublishWorkflow} it first — which
   * disables the connector it runs as, so the parking is visible rather than a
   * graph that is quietly still on a cron.
   *
   * `schedule` and `enabled` are not inputs either, and for a different reason
   * from the derived three: they are authored, but not *here*. See
   * {@link saveWorkflowSchedule} for why a cron must not ride along on an
   * autosave.
   *
   * `version`, `graphHash` and `targetType` are not inputs: the first two are
   * derived from the graph and the third from the sink, and accepting them from
   * a caller would let a client claim a version it did not produce.
   */
  saveWorkflow(
    input: Pick<CatalogWorkflow, 'name' | 'nodes' | 'edges'> & {
      id?: string;
      description?: string;
    },
    createdBy: string,
  ): Promise<CatalogWorkflow>;
  /**
   * Declare a graph finished: validate it, and make it `ready`.
   *
   * A transition rather than a field on save, and the argument is that this is
   * the only shape with somewhere to put the refusal. "Ready" is a claim that
   * has to be checked, and a check that fails owes an explanation naming the
   * nodes — `validateWorkflow` produces exactly that, and a boolean field on a
   * save request has nowhere to return it that is not an error on an operation
   * the caller thought was about something else. It also makes the audit
   * question answerable: publishing is an act with an actor, and a field set in
   * passing during an autosave is not.
   *
   * Idempotent on an already-ready graph, because the honest answer to "publish
   * this thing that is published" is the graph, not an error.
   *
   * **Publishing is also what mints the connector.** That is the load-bearing
   * half of "the workflow is the only thing anybody authors": there is no
   * `POST connectors` any more, so this is the only way one comes into
   * existence. The minted row carries this workflow's id, its sink's type, its
   * schedule and its enabled flag, and it is the identity every later run,
   * watermark and mutex is keyed on — so publishing an already-published graph
   * must **update** that row rather than mint a second one, or a re-publish
   * would orphan a pipeline's entire history.
   */
  publishWorkflow(id: string, publishedBy: string): Promise<CatalogWorkflow>;
  /**
   * Take a graph back to `draft`, and stop what it was running.
   *
   * This used to refuse while any connector still ran the graph, on the reasoning
   * that unpublishing one out from under a schedule breaks a working load and the
   * operator should point those connectors elsewhere first. That reasoning
   * assumed a connector was an independently authored object that could be
   * pointed somewhere; it no longer is. A published graph now has exactly one
   * connector and it is this graph's own, so the old refusal would refuse
   * every unpublish there is — a rule that always fires is not a rule.
   *
   * So the cascade the old docblock argued against is now the correct behaviour,
   * and the thing it was protecting is protected differently: the connector is
   * **disabled, not deleted**. Its id, its run history and its watermark all
   * survive, so re-publishing resumes the same pipeline rather than starting a
   * new one, and nothing silently keeps running in the meantime.
   */
  unpublishWorkflow(id: string, unpublishedBy: string): Promise<CatalogWorkflow>;
  /**
   * Delete the graph and the connector it ran as.
   *
   * Cascading for the reason {@link unpublishWorkflow} gives — the connector is
   * this graph's own and there is nowhere else to point it — and destructive
   * here rather than disabling, because the graph is going too and a connector
   * whose workflow does not exist is precisely the dangling row this cascade
   * exists to avoid leaving behind.
   */
  deleteWorkflow(id: string): Promise<boolean>;
  /**
   * The connector this graph runs as, as a list.
   *
   * A list rather than an optional single value, because that is what it
   * honestly is: a store predating this change may hold several connectors
   * pointing at one graph, and answering with the first would hide the rest from
   * the operator who has to reconcile them. A graph published under the current
   * rules has exactly one.
   */
  connectorsUsingWorkflow(id: string): Promise<CatalogConnector[]>;
  /**
   * Set when this graph runs, and whether it runs.
   *
   * Its own method rather than fields on {@link saveWorkflow}, and for the
   * reason `saveConnectorState` is separate from `saveConnector`: a canvas
   * autosaves. A cron folded into the save every drag of a node passes through
   * is a cron that a stale editor tab can silently revert, and the symptom would
   * be a load that stopped running with a diff nobody made.
   *
   * Writes through to the minted connector's copy in the same call, so the two
   * cannot be observed disagreeing.
   */
  saveWorkflowSchedule(
    id: string,
    input: { schedule?: string; enabled?: boolean },
    changedBy: string,
  ): Promise<CatalogWorkflow>;
}

/**
 * One version of a graph, kept exactly as it was, because somebody said so.
 *
 * ## The archive `CatalogWorkflow` argues against, and why this is not it
 *
 * {@link CatalogWorkflow} states plainly that a graph is not revisioned, and the
 * decisive reason it gives is the counter: {@link CatalogWorkflow.version} is
 * bumped on **draft** edits by design, so archiving one body per version would
 * store every autosave of a canvas somebody is still dragging boxes around on —
 * and under a bounded archive that noise would evict the versions that actually
 * ran. **That argument is correct and nothing here weakens it.** It is an
 * argument against archiving *saves*, and this archives *releases*: a release is
 * minted only by `releaseWorkflow`, which is a route a person presses, and a
 * canvas autosave does not reach it. So the counter stays cheap to inflate, the
 * archive stays keyed on a deliberate act, and the two now compose because they
 * are counting different things.
 *
 * The second half of that docblock — that a graph is a structure and a line
 * differ over serialised JSON would report a dragged box as a change — is also
 * untouched. This is not a diff feature. It stores the graph so a version can be
 * *run*, and diffing graphs remains a graph problem deserving a screen that
 * draws one.
 *
 * ## Why not `catalog_revision`, which already archives versioned bodies
 *
 * Two reasons, and the second is the one that decides it.
 *
 * `CatalogRevision.body` is text a person typed — a transform's code, a saved
 * query's SQL — and every route over it is built to render text. A graph is
 * nodes and edges, and folding it into that column would put JSON nobody wrote
 * in front of a differ built for source.
 *
 * The one that decides it is {@link CATALOG_REVISION_LIMIT}. That cap is right
 * for code, for the reason its own docblock gives: revisions grow with how often
 * somebody edits, which nobody meters. A release does not grow that way — it
 * grows with how often somebody deliberately ships — and, crucially, a release
 * is the thing a live pointer names. An eviction rule over this table could
 * delete the graph that production is *currently running*, turning
 * {@link CatalogWorkflow.liveVersion} into a pin nothing can honour and stopping
 * a working pipeline on a retention policy. **So releases are never evicted.**
 * That makes this an unbounded table, which this codebase is careful about — and
 * it earns it on the same test `catalog_audit_event` and `catalog_connector_run`
 * pass: one row per thing a person deliberately did, at a rate an operator can
 * read off their own change process.
 *
 * ## Immutable, and there is no route that removes one
 *
 * Nothing edits a release and nothing deletes one. That is the strongest form of
 * "refuse to delete the version that is live": there is no operation to refuse.
 * The one exception is {@link CatalogWorkflowStore.deleteWorkflow}, which takes
 * the graph, its connector and its whole run history — releases go with it,
 * because nothing survives that could still name one. (The opposite call is made
 * for a transform, whose revisions outlive it precisely *because* runs that ran
 * them survive.)
 */
export interface CatalogWorkflowRelease {
  /**
   * `{workflowId}:{version}`, derived rather than random.
   *
   * The same construction `revisionKey` uses in the MikroORM store and for the
   * same property: releasing the same version twice cannot append a second copy,
   * because the second write would collide with the first rather than land
   * beside it.
   */
  id: string;
  workflowId: string;
  /**
   * The {@link CatalogWorkflow.version} this release IS.
   *
   * The same number, not a parallel sequence. A release sequence of its own was
   * the alternative and it is worse in the one place it matters: a run records
   * `workflowVersion`, so a second numbering would mean a run naming "v3" and an
   * operator reading "release 3" could be two different graphs, which is exactly
   * the ambiguity the edit counter was made cheap to avoid.
   */
  version: number;
  /** Fingerprint of the graph as released. See {@link workflowGraphHash}. */
  graphHash: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  /** The type the sink committed at this version. */
  targetType: string;
  /** Whatever the releaser wanted to say about it. */
  notes?: string;
  releasedBy: string;
  releasedAt: string;
}

/**
 * Minting releases, and pointing at one.
 *
 * Its own interface mixed in optionally, for the reason {@link
 * CatalogWorkflowStore} is: a store written against the previous shape must keep
 * compiling, and "this deployment cannot hold releases" has to be a sentence a
 * UI can say rather than a method missing at run time.
 *
 * The split from `CatalogWorkflowStore` is not only compatibility. These four
 * are the only members in this file that can change *what a cron executes*
 * without touching a graph, and keeping them behind their own predicate means a
 * store can hold graphs without acquiring that power by accident.
 */
export interface CatalogWorkflowReleaseStore {
  /**
   * Freeze the graph as it currently stands, under its current version.
   *
   * **The only thing that mints one.** Not `saveWorkflow`, which is the autosave
   * this whole feature exists to stop being a deploy; not `publishWorkflow`,
   * which is idempotent and is called by a promotion apply — a release minted as
   * a side effect of promoting configuration into an environment would be a
   * release nobody in that environment chose.
   *
   * Refuses a draft, for the reason `WORKFLOW_STATUSES` already gives about what
   * a connector may point at and what a promotion may carry: what gets shipped
   * should be something a person declared finished.
   *
   * **Idempotent per version.** Releasing a graph whose current version is
   * already released answers with the existing release rather than minting a
   * second or overwriting its notes — the graph has not changed, so a second
   * release would be a record of an event that did not happen, and re-attributing
   * the first one would erase who actually shipped it.
   */
  releaseWorkflow(
    id: string,
    releasedBy: string,
    options?: { notes?: string },
  ): Promise<CatalogWorkflowRelease>;
  /** Newest first. */
  listWorkflowReleases(id: string): Promise<CatalogWorkflowRelease[]>;
  /**
   * The graph as it was at a released version, or `undefined`.
   *
   * `undefined` for a version that was never released as much as for a workflow
   * that does not exist, and callers must treat the two the same way: **fail,
   * never fall back to the latest.** Running the current graph because the named
   * one could not be produced is precisely the substitution a pin is written
   * down to prevent.
   *
   * Answers with a whole {@link CatalogWorkflow} rather than the bare release,
   * because that is what a run needs: the released graph, carried on the row's
   * present identity. The graph fields — nodes, edges, `targetType`,
   * `graphHash`, `version` — come from the release. The operational ones —
   * `name`, `status`, `schedule`, `enabled`, `liveVersion` — come from the row
   * as it is now, because they are not part of what was released. A cron somebody
   * changed this morning applies to the version that is live, not to whatever
   * cron was on the row the day it was released.
   */
  getWorkflowAt(id: string, version: number): Promise<CatalogWorkflow | undefined>;
  /**
   * Point {@link CatalogWorkflow.liveVersion} at a released version — or clear it.
   *
   * One method for going live, for rolling back and for going back to following
   * the latest, because they are one act with a different argument. Rollback in
   * particular is not a separate mechanism to build and test: it is this call
   * with a smaller number, and it works because the older graph is still stored.
   *
   * Refuses a version with no release behind it, naming what there is. A pointer
   * accepted at a number nothing can produce would be a pipeline that stops at
   * its next window, discovered by a load failing rather than by the person who
   * typed it.
   *
   * `undefined` clears the pointer and takes the graph back to following the
   * latest. Allowed rather than refused — it is the state every graph in every
   * deployment is in, so refusing would strand anything that ever went live —
   * and stated as a decision because it hands back exactly the hazard the
   * pointer removes: from that moment, saving the graph changes what the next
   * window runs.
   */
  setLiveWorkflowVersion(
    id: string,
    version: number | undefined,
    changedBy: string,
  ): Promise<CatalogWorkflow>;
}

/**
 * Where the rows between two nodes actually sit.
 *
 * Separate from {@link CatalogWorkflowStore} because they are different kinds of
 * thing — one holds authored metadata, the other holds a run's intermediate
 * data — and a deployment could reasonably keep the second somewhere the first
 * is not, a columnar store or object storage rather than the catalog database.
 *
 * The rows cannot simply be staged in the target type's own table, which was the
 * first thing tried: that table has the columns the *type* declares, and an
 * intermediate node's rows are mid-transformation and generally have others. A
 * write there would drop them, and the load would come out missing fields that
 * the transform demonstrably produced.
 */
export interface CatalogStageStore {
  /**
   * Idempotent per `(runId, nodeId, batch)`, exactly like the warehouse's own
   * `write`. A retried durable step re-sends its batches and each one replaces
   * itself, so a retry cannot double a node's output.
   *
   * May be called again before an earlier call has settled, always for a
   * different batch. The order those calls finish in does not matter.
   */
  writeStage(input: {
    runId: string;
    nodeId: string;
    /** 1-based, matching the batch numbering the connector runner already uses. */
    batch: number;
    rows: Array<Record<string, unknown>>;
  }): Promise<{ written: number }>;
  /**
   * One batch per call, so reading a stage never means holding all of it. Calls
   * for different batches may overlap each other, and may overlap a write.
   */
  readStage(ref: {
    runId: string;
    nodeId: string;
    batch: number;
  }): Promise<Array<Record<string, unknown>>>;
  /**
   * Drop everything a run staged. Called after the sink commits, and after a
   * failed run has been given up on — intermediate rows are worth keeping only
   * as long as something might still resume onto them.
   */
  dropStages(runId: string): Promise<number>;
  /**
   * The batch exactly as it is stored, without decoding it into rows.
   *
   * Optional, and the only thing that reads it is the `rename` node. See
   * {@link renameStagePayload}: a staged batch names its columns once, in
   * `shapes`, and carries the data in positional arrays — so renaming a column
   * is a rewrite of tens of strings rather than a rebuild of a hundred thousand
   * objects. `readStage` cannot express that, because decoding to
   * `Record<string, unknown>` *is* the rebuild.
   *
   * Optional rather than required so that a store written against the shipped
   * interface keeps working: {@link supportsStagePayloads} is what asks, and a
   * store that answers no gets the row path, which produces the same rows more
   * slowly. It is deliberately `unknown` — the encoding is
   * `catalog.stage-encoding.ts`'s business and a store's job is to hand back
   * what it was given.
   */
  readStagePayload?(ref: { runId: string; nodeId: string; batch: number }): Promise<unknown>;
  /** The other half. Idempotent per `(runId, nodeId, batch)`, exactly like {@link writeStage}. */
  writeStagePayload?(input: {
    runId: string;
    nodeId: string;
    batch: number;
    payload: unknown;
    /** How many rows the payload holds. The store does not decode it to count. */
    rows: number;
  }): Promise<{ written: number }>;
}

/**
 * Whether this store can hold workflows at all.
 *
 * Checks the methods rather than a flag, the same way {@link isPipelineStore}
 * does, because a flag is a claim and a method is the thing itself.
 */
export function supportsWorkflows(
  store: CatalogPipelineStore,
): store is CatalogPipelineStore & CatalogWorkflowStore {
  return (
    typeof store.listWorkflows === 'function' &&
    typeof store.getWorkflow === 'function' &&
    typeof store.saveWorkflow === 'function' &&
    // Asked for by name like the rest, rather than assumed to come with
    // `saveWorkflow`. Promotion publishes what it saves, so a store that has the
    // save and not the transition would narrow cleanly here and then fail one
    // call later, in the middle of an apply that has already written types and
    // transforms into the target.
    typeof store.publishWorkflow === 'function' &&
    // Asked for by name for the same reason `publishWorkflow` is, and it earned
    // the place the hard way: a schedule authored on a graph is worthless if the
    // store cannot hold one, and a predicate that narrowed without checking
    // would let the schedule route resolve, accept a cron, and throw
    // "saveWorkflowSchedule is not a function" at the person who typed it. This
    // is the surface a scheduling incident already came through once.
    typeof store.saveWorkflowSchedule === 'function'
  );
}

/**
 * Whether this store can mint a release and be pointed at one.
 *
 * All four asked for by name, for the reason `supportsWorkflows` asks for
 * `publishWorkflow` and `saveWorkflowSchedule` by name rather than assuming they
 * arrive together: a store with the mint and not the pointer would narrow
 * cleanly here, let somebody release a graph, and then fail on the call that was
 * supposed to make it run.
 *
 * {@link getWorkflowAt} is the one whose absence is least visible and most
 * expensive. A store that could hold a `liveVersion` and not resolve it would
 * point a scheduled load at a version it cannot produce — and the only place
 * that shows up is a cron window that stops firing.
 */
export function supportsWorkflowReleases(
  store: CatalogPipelineStore,
): store is CatalogPipelineStore & CatalogWorkflowReleaseStore {
  return (
    typeof store.releaseWorkflow === 'function' &&
    typeof store.listWorkflowReleases === 'function' &&
    typeof store.getWorkflowAt === 'function' &&
    typeof store.setLiveWorkflowVersion === 'function'
  );
}

/**
 * Which version of this graph a run gets when the caller names none.
 *
 * The one implementation of "follow the latest unless something is live", shared
 * by the scheduler and by the manual run route so the two cannot disagree about
 * what a cron does and what the button next to it does. That divergence is not
 * hypothetical: the schedule used to live on the connector and on the workflow
 * at once, and the whole of `ConnectorScheduler`'s docblock is about what it
 * cost to have two copies of one answer.
 *
 * Not a fallback in the defensive sense. `liveVersion` absent is a stated
 * position — this graph follows its head — and this function is where that
 * position is turned into a number, not where a missing value is patched over.
 */
export function liveWorkflowVersion(workflow: CatalogWorkflow): number {
  return workflow.liveVersion ?? workflow.version;
}

/**
 * Whether this store keeps a transform's history.
 *
 * The method rather than a flag, exactly as {@link supportsWorkflows} argues: a
 * flag is a claim and a method is the thing itself.
 */
export function supportsTransformRevisions(
  store: CatalogPipelineStore,
): store is CatalogPipelineStore & Required<Pick<CatalogPipelineStore, 'listTransformRevisions'>> {
  return typeof store.listTransformRevisions === 'function';
}

/**
 * Whether this store can produce one particular version of a transform's code.
 *
 * Separate from {@link supportsTransformRevisions}, and not implied by it: one
 * answers "can a screen show the history", the other "can a run honour a pin".
 * A store could reasonably have the first and not the second, and folding them
 * together would let a graph be saved with a pin this deployment cannot resolve
 * — discovered mid-load rather than at the moment the pin was set.
 */
export function supportsTransformPins(
  store: CatalogPipelineStore,
): store is CatalogPipelineStore & Required<Pick<CatalogPipelineStore, 'getTransformAt'>> {
  return typeof store.getTransformAt === 'function';
}

/**
 * The four reads and two writes a reusable node needs, as one derived type.
 *
 * `Required<Pick<...>>` rather than a second interface, which is the lesson
 * {@link CatalogLoadExpectationStore} records: these are optional members OF the
 * pipeline store, so writing them out again here would be a copy that can drift.
 */
export type CatalogReusableNodeStore = Required<
  Pick<
    CatalogPipelineStore,
    | 'listReusableNodes'
    | 'getReusableNode'
    | 'getReusableNodeAt'
    | 'saveReusableNode'
    | 'deleteReusableNode'
    | 'reusableNodeUses'
  >
>;

/**
 * Whether this store can hold reusable nodes.
 *
 * All six, and never a subset. A store with `getReusableNode` but no
 * `reusableNodeUses` could serve a picker and could not answer the question the
 * feature exists for — and the shape of that failure is a console offering to
 * share a node while being unable to say who already depends on it, which is
 * worse than not offering at all.
 */
export function supportsReusableNodes(
  store: CatalogPipelineStore,
): store is CatalogPipelineStore & CatalogReusableNodeStore {
  return (
    typeof store.listReusableNodes === 'function' &&
    typeof store.getReusableNode === 'function' &&
    typeof store.getReusableNodeAt === 'function' &&
    typeof store.saveReusableNode === 'function' &&
    typeof store.deleteReusableNode === 'function' &&
    typeof store.reusableNodeUses === 'function'
  );
}

export function supportsWorkflowStages(
  store: CatalogPipelineStore,
): store is CatalogPipelineStore & CatalogStageStore {
  return typeof store.writeStage === 'function' && typeof store.readStage === 'function';
}

/**
 * Whether this store will hand a staged batch over without decoding it.
 *
 * Both methods, never one: a rename that could read the payload and not write
 * one back would have to decode its own output to store it, which is the rebuild
 * the pair exists to avoid. The methods rather than a flag, the same argument
 * {@link supportsWorkflows} makes.
 *
 * A store that answers no is not broken and nothing degrades except speed — the
 * rename node falls back to `readStage`/`writeStage` and produces identical
 * rows. Which path ran is said in the run log, because "this rename was
 * metadata-only" is a claim, and a claim that could quietly stop being true is
 * worse than no claim.
 */
export function supportsStagePayloads(
  store: CatalogPipelineStore,
): store is CatalogPipelineStore &
  CatalogStageStore &
  Required<Pick<CatalogStageStore, 'readStagePayload' | 'writeStagePayload'>> {
  return (
    supportsWorkflowStages(store) &&
    typeof store.readStagePayload === 'function' &&
    typeof store.writeStagePayload === 'function'
  );
}

/**
 * A store that really does hold operator-set expectations, all four members
 * present.
 *
 * Derived from {@link CatalogPipelineStore} rather than declared as a separate
 * interface the way {@link CatalogWorkflowStore} is, and the difference is not
 * stylistic: these four are optional members OF the pipeline store, so writing
 * them out a second time here would be a copy that can drift from the one the
 * signatures are read from. `CatalogWorkflowStore` predates that lesson and is
 * mixed in through `Partial<>`, which reaches the same place from the other
 * side.
 */
export type CatalogLoadExpectationStore = Required<
  Pick<
    CatalogPipelineStore,
    'listLoadExpectations' | 'getLoadExpectation' | 'saveLoadExpectation' | 'clearLoadExpectation'
  >
>;

/**
 * Whether an operator can set a load expectation on this deployment at all.
 *
 * The methods rather than a flag, the same argument as {@link supportsWorkflows}
 * — and all four of them by name rather than one standing in for the rest, for
 * that function's other reason: the write path and the read path are used at
 * different moments, so a store with the getter and not the setter would narrow
 * cleanly here and fail on the save, after the screen had already offered an
 * editor.
 *
 * A store that has none of them is not broken and is not second-class. It
 * behaves exactly as every store did before this existed: the host's
 * `CATALOG_LOAD_EXPECTATIONS` object is the only layer, which is a complete and
 * supported answer. What this probe buys is that the console can say "this
 * deployment's store cannot hold operator-set expectations" instead of offering
 * an editor whose save has nowhere to go.
 */
export function supportsLoadExpectations(
  store: CatalogPipelineStore,
): store is CatalogPipelineStore & CatalogLoadExpectationStore {
  return (
    typeof store.listLoadExpectations === 'function' &&
    typeof store.getLoadExpectation === 'function' &&
    typeof store.saveLoadExpectation === 'function' &&
    typeof store.clearLoadExpectation === 'function'
  );
}

export interface CatalogPipelineStore
  extends Partial<CatalogWorkflowStore>,
    Partial<CatalogWorkflowReleaseStore>,
    Partial<CatalogStageStore> {
  listConnectors(): Promise<CatalogConnector[]>;
  getConnector(id: string): Promise<CatalogConnector | undefined>;
  saveConnector(
    input: Omit<CatalogConnector, 'id' | 'createdAt' | 'updatedAt' | 'createdBy'> & { id?: string },
    createdBy: string,
  ): Promise<CatalogConnector>;
  deleteConnector(id: string): Promise<boolean>;
  /**
   * Record where a run got to.
   *
   * Its own method rather than part of `saveConnector`, so advancing a
   * watermark can never carry an accidental edit to the query beside it.
   */
  saveConnectorState(id: string, state: Record<string, unknown>): Promise<void>;

  listConnections(): Promise<CatalogConnection[]>;
  getConnection(id: string): Promise<CatalogConnection | undefined>;
  saveConnection(
    input: Omit<CatalogConnection, 'id' | 'createdAt' | 'updatedAt' | 'createdBy'> & {
      id?: string;
    },
    createdBy: string,
  ): Promise<CatalogConnection>;
  /**
   * Refuses while any connector still reads through it.
   *
   * Deleting one out from under its connectors would turn every one of them
   * into a load that fails at run time with a missing address, discovered on a
   * schedule rather than at the moment somebody decided.
   */
  deleteConnection(id: string): Promise<boolean>;
  recordConnectionCheck(id: string, check: ConnectionCheck): Promise<void>;
  /** Which connectors read through a connection. Named, so a refusal can say. */
  connectorsUsingConnection(id: string): Promise<CatalogConnector[]>;

  listTransforms(): Promise<CatalogTransform[]>;
  getTransform(id: string): Promise<CatalogTransform | undefined>;
  saveTransform(
    input: Pick<CatalogTransform, 'name' | 'language' | 'code'> & {
      id?: string;
      description?: string;
      /**
       * Absent leaves the stored mode alone rather than resetting it to
       * `'batch'`, which is what a caller written before this field existed
       * means and the only reading under which such a caller cannot silently
       * change what a transform computes. See {@link TRANSFORM_MODES}.
       */
      mode?: TransformMode;
    },
    createdBy: string,
  ): Promise<CatalogTransform>;
  deleteTransform(id: string): Promise<boolean>;
  /**
   * Every version of this transform's code, newest first.
   *
   * **Optional**, mixed in for the same reason {@link CatalogWorkflowStore} is:
   * a store written against the previous shape of this interface still
   * implements it, and turning that into a compile error would be a breaking
   * change for an additive feature. {@link supportsTransformRevisions} is how a
   * caller asks, so a deployment whose store keeps no history gets a sentence
   * rather than a method that is missing at run time.
   *
   * The list is what makes `transformVersion` on a run mean something: the
   * revision whose {@link CatalogRevision.version} equals it holds the code that
   * produced those rows. Bounded — see {@link CATALOG_REVISION_LIMIT} for what
   * that bound costs.
   */
  listTransformRevisions?(id: string): Promise<CatalogRevision[]>;

  /**
   * The code at one particular version, which is what a pin resolves through.
   *
   * Separate from {@link listTransformRevisions} rather than left to a caller
   * filtering that list, and the difference is the whole point: this is on the
   * hot path of every pinned transform node of every run, and reading up to
   * {@link CATALOG_REVISION_LIMIT} whole code bodies to keep one of them is a
   * cost paid per node per run. It is also a different answer — the list falls
   * back to a synthesised head for a subject that predates the revision table,
   * and this must not, because "the only version we can produce is the current
   * one" is exactly the case a pin needs to be told about rather than handed.
   *
   * `undefined` means the version cannot be produced: it predates the archive,
   * or it has fallen off the far end of the per-subject cap. The runner turns
   * that into a failed node rather than a fall-back to the latest, which is the
   * same stand `WorkflowRunSteps.checkCall` takes — a pin nobody could check is
   * not a pin.
   *
   * **Optional**, mixed in exactly as its neighbour above is and for the same
   * reason. {@link supportsTransformPins} is how a caller asks; a store without
   * it can still run graphs, and a graph with a pinned node is refused there
   * with a sentence rather than by a method that is missing at run time.
   */
  getTransformAt?(id: string, version: number): Promise<CatalogTransform | undefined>;

  /**
   * Node bodies saved under a name and used from several graphs.
   *
   * **Optional**, mixed in for the reason every optional member here is: a store
   * written against the previous shape of this interface still satisfies it, and
   * a purely additive feature must not turn that into a compile error — or,
   * worse, into a run-time discovery, since the `supports*` probes narrow
   * structurally. {@link supportsReusableNodes} is how a caller asks.
   *
   * A deployment whose store implements none of these behaves exactly as it does
   * today: every node is configured in place, which is what they all are.
   */
  listReusableNodes?(): Promise<CatalogReusableNode[]>;
  getReusableNode?(id: string): Promise<CatalogReusableNode | undefined>;
  /**
   * The body at one particular version, for a reference that pinned one.
   *
   * The sibling of {@link getTransformAt}, with the same contract and the same
   * `undefined`: a version the archive can no longer produce is reported as
   * absent and never substituted with the latest.
   */
  getReusableNodeAt?(id: string, version: number): Promise<CatalogReusableNode | undefined>;
  /**
   * Bumps {@link CatalogReusableNode.version} when the **body** changed, and
   * archives it, exactly as {@link saveTransform} does for code.
   *
   * Editing a reusable node that other graphs pin therefore creates a new
   * version rather than refusing. Refusing was the other candidate and it is the
   * wrong one: this is the only editor there is, so a refusal would strand
   * whoever owns the node the moment anybody else pinned it, and would make
   * pinning a way to take something hostage. Creating a version costs the pinned
   * graphs nothing — they resolve through the archive and keep running the body
   * they named — and what the editor gets instead of a refusal is the count of
   * who is downstream, at the moment they are about to press save.
   */
  saveReusableNode?(
    input: Pick<CatalogReusableNode, 'name' | 'body'> & { id?: string; description?: string },
    createdBy: string,
  ): Promise<CatalogReusableNode>;
  /**
   * Refuses while any graph still references it.
   *
   * The same refusal {@link deleteConnection} makes and for the same reason:
   * deleting one out from under its graphs turns every one of them into a load
   * that fails at run time, discovered on a schedule rather than at the moment
   * somebody decided.
   */
  deleteReusableNode?(id: string): Promise<boolean>;
  /**
   * Which graphs use a reusable node, and at which node within each.
   *
   * On the store rather than derived in a controller from `listWorkflows`,
   * unlike `connections/:id/workflows` which does exactly that. The difference
   * is that this number is rendered *beside every entry of a picker*, so
   * deriving it would mean parsing every graph in the deployment once per
   * reusable node offered. A store can answer it from the rows it holds.
   */
  reusableNodeUses?(id: string): Promise<CatalogReusableNodeUse[]>;

  /**
   * Per-type load expectations as an operator set them.
   *
   * **Optional**, and here more deliberately than anywhere else in this
   * interface. `@dudousxd/nestjs-catalog-store-mikro-orm` is not the only
   * implementation — a host may have written its own against an earlier shape of
   * this file — and every one of them satisfies `CatalogPipelineStore` today.
   * Widening it with four required members would turn all of them into compile
   * errors for a feature that is purely additive, and, worse, would do it
   * *silently* to the ones checked structurally: `isPipelineStore` and the
   * `supports*` probes narrow on methods, so a store that no longer satisfies
   * the interface is discovered by a caller, at run time, rather than by a build.
   * {@link supportsLoadExpectations} is how a caller asks, and a store that
   * implements none of these behaves exactly as it does today — the host's
   * `CATALOG_LOAD_EXPECTATIONS` object is then the whole policy.
   *
   * These hold rows; they do not resolve them. Precedence — a host's `byType`
   * entry over a stored row over the host's `default`, field by field — is the
   * pipeline package's business, beside the enforcement functions that consume
   * it, and it stays pure and synchronous. A store that resolved would be a
   * second place the precedence is decided, which for a policy whose whole point
   * is "somebody decided this" is the one duplication that cannot be tolerated.
   */
  listLoadExpectations?(): Promise<StoredLoadExpectation[]>;
  getLoadExpectation?(typeName: string): Promise<StoredLoadExpectation | undefined>;
  /**
   * Upsert, keyed by type name, recording the principal and the instant.
   *
   * `setBy` and `setByActor` are arguments rather than fields on the
   * `expectation` for the reason `startRun` records attribution the way it does:
   * a caller cannot claim them. `setAt` is not an input at all — a stored
   * timestamp a client could choose is not an audit record.
   *
   * `setByActor` is the person behind the principal when there was one. The
   * write route requires a human, so in practice there always is; it is
   * separate from `setBy` because a principal is a key and an actor is a
   * subject, and the trail needs the second to answer "who decided this".
   */
  saveLoadExpectation?(
    typeName: string,
    expectation: Pick<StoredLoadExpectation, 'deletes' | 'rowCount'>,
    setBy: string,
    setByActor?: string,
  ): Promise<StoredLoadExpectation>;
  /**
   * Drop the stored row for a type. The host's layer is untouched, so a type the
   * deployment declared in code keeps that declaration.
   *
   * `false` means there was nothing stored, which is a fact a caller may report
   * and never an error.
   */
  clearLoadExpectation?(typeName: string): Promise<boolean>;

  startRun(input: {
    connectorId: string;
    snapshotId: string;
    principalId: string;
    /**
     * Which graph is about to run, and how.
     *
     * Recorded at the *start* rather than at the finish, deliberately. A run
     * that crashes hard enough never to reach `finishRun` still has to be
     * traceable to the graph that was running, and a run row that only learns
     * which workflow it was on the way out is exactly the row that will be
     * missing it for the failure somebody is investigating. All optional, so a
     * single-transform connector calls this precisely as it did before.
     */
    workflowId?: string;
    workflowVersion?: number;
    graphHash?: string;
    executionMode?: WorkflowExecutionMode;
  }): Promise<ConnectorRun>;
  finishRun(
    id: string,
    outcome: Partial<
      Pick<
        ConnectorRun,
        'status' | 'fetched' | 'written' | 'logs' | 'error' | 'transformVersion' | 'nodeOutcomes'
      >
    >,
  ): Promise<ConnectorRun | undefined>;
  listRuns(connectorId?: string, limit?: number): Promise<ConnectorRun[]>;
}

export const CATALOG_PIPELINE_STORE = Symbol('CATALOG_PIPELINE_STORE');

export function isPipelineStore(store: unknown): store is CatalogPipelineStore {
  return (
    typeof store === 'object' &&
    store !== null &&
    typeof Reflect.get(store, 'listConnectors') === 'function'
  );
}

/**
 * A source somebody can reach, named once and reused.
 *
 * Connectors used to carry their own URL and their own credential reference, so
 * five connectors reading one database held five copies of the same
 * configuration and moving that database meant editing five rows — with no way
 * to find them, and no way to test the connection except by running a load.
 *
 * This is the shape Airflow calls a Connection and NiFi a Controller Service,
 * and it is worth the extra concept for one reason above the rest: it gives
 * "who reaches this system, and with whose credential" a single place to be
 * answered.
 *
 * Credentials stay out of it, exactly as before. What is stored is the *name*
 * of an environment variable, so a leaked catalog database gives away the shape
 * of an integration rather than the keys to it. Encrypting a secret at rest
 * here would mean owning a master key, its rotation and its blast radius, which
 * is a larger promise than this service should make.
 */
export interface CatalogConnection {
  id: string;
  name: string;
  description?: string;
  /**
   * Which kind of source it reaches.
   *
   * Deliberately the same vocabulary a connector uses: a connection to a
   * database and a connector reading from one must agree about what they are
   * talking to, and two vocabularies would let them disagree.
   */
  kind: ConnectorKind;
  /** Everything but the credential — host, bucket, endpoint, region. */
  config: Record<string, unknown>;
  /** Env var holding the credential, if reaching it needs one. */
  secretEnvVar?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** When it was last reached successfully, if it ever has been. */
  lastCheckedAt?: string;
  lastCheckOk?: boolean;
  lastCheckError?: string;
}

/**
 * What a redacted password reads as, on the wire.
 *
 * Declared here rather than in `@dudousxd/nestjs-catalog-pipeline`, where the
 * redaction itself lives, because this literal is not an implementation detail
 * of the redaction: it is part of what `GET pipeline/connections` answers, and
 * a browser is the audience it was invented for. A form that lets somebody
 * paste an address has to be able to recognise the string it was shown — a
 * `url` whose password is exactly this came out of a read, and posting it back
 * as a NEW connection stores the word "REDACTED" as the password. There is no
 * stored row behind a create for `restoreRedactedSecrets` to put the real one
 * back from, so nothing downstream can catch it: the row saves, and the failure
 * arrives at the first scheduled load as an authentication error against a
 * password nobody typed.
 *
 * The pipeline package re-exports this rather than declaring its own, so the
 * two halves cannot drift. A fixed literal rather than a run of asterisks, so
 * it is greppable in a bug report and cannot be mistaken for a password
 * somebody actually chose.
 */
export const REDACTED_SECRET = 'REDACTED';

/** What checking a connection found. */
export interface ConnectionCheck {
  ok: boolean;
  /** What was reached, in words — a server version, a bucket, a status code. */
  detail: string;
  elapsedMs: number;
  error?: string;
}
