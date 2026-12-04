# Cruncher pipelines

A saved cruncher pipeline is a reusable, linear sequence of file-in/file-out
tasks. This page documents the implementation and the boundaries to preserve
when extending it. For user instructions, see the
[help guide](../../docs/help/13.pipelines.md); for decisions and rollout
criteria, see the [proposal](../proposals/pipeline.md) and
[implementation plan](../proposals/pipeline-implementation.md).

## Code map

| Area | Entry points |
| --- | --- |
| Definitions and authorization | [definitions.ts](../../src/modules/pipelines/definitions.ts), [routes.ts](../../src/modules/pipelines/routes.ts) |
| Run state and scheduling | [runs.ts](../../src/modules/pipelines/runs.ts), [startup reconciliation](../../src/main.ts), [step preparation](../../src/modules/processing/processing.ts) |
| Lease and output bookkeeping | [queue.ts](../../src/modules/queue/queue.ts), [callback routes](../../src/modules/results/routes.ts), [result materialization](../../src/modules/results/results.ts) |
| MD-consumers | `src/index.mjs`, `src/queueClient.mjs`, `src/funcs.mjs`, and the `elg` and `elg_fs` adapters |
| MessyDesk-UI | `src/api/pipelines.js`, `PipelinesDialog.vue`, and `useDeskGraph.js` |

## Definitions and access

**[verified]** Conversion starts from a historical process RID, not a
client-supplied step list. It follows file lineage through downstream
processes, recovers recorded task settings, and rejects ambiguous branches,
missing settings, and non-portable parameters. The resulting definition
stores ordered service/task IDs, settings, and an optional model ID.

**[verified]** Definition visibility and project/cruncher access are separate
checks. Personal definitions belong to their author; shared definitions are
managed by administrators and assigned to groups or users. Starting a run
copies the current definition's steps and the ordered source RIDs into the
run. Replacing a definition does not change an existing run. Resume checks
current access and required files but continues with the frozen steps.

## Execution and recovery

**[verified]** SQLite stores definitions, run state, per-attempt dispatch and
terminal job records, and output receipts. ArcadeDB and project storage still
own the process graph and output files. These stores do not share a
transaction: preparation reuses the process for the same attempt, queue
publication is atomic and idempotent by attempt ID, and a run revision
prevents delayed preparation from dispatching after cancellation.

**[verified]** Each run advances one source input and one step at a time.
A checkpoint requires successful jobs and saved output files. The queue reads
only receipts from successful leases, in dispatch and output-index order;
callback arrival order is not a checkpoint order. Terminal job records
outlive ordinary queue cleanup. A step with no saved output fails.

**[verified]** Cancel closes the claim gate and lets already leased jobs settle.
Terminal job failure also prevents new claims for the step. If a cancelled
step finished successfully during the drain, reconciliation can retain its
checkpoint without dispatching further work. Resume starts at the first
unfinished step with a new attempt ID. Old partial files remain inspectable
but are not downstream inputs. Run and attempt fields supplement existing
file lineage rather than replacing it.

**[verified]** Aggregate preparation sorts checkpoint files by page number.
Use `whole-set` with `output: "file"` for one job that consumes all pages and
returns one file; grouped `many-to-one` still dispatches per-file jobs. A
pipeline whole-set job carries the exact prepared file list rather than
re-reading a mutable project set. Pipeline PDF split must keep the original
and cannot checkpoint a response that reports failed pages.

## Worker and UI contracts

**[verified]** Only workers advertising `pipeline_version: 1` can claim
pipeline jobs. The claim's separate `pipeline` envelope identifies the run
and step attempt; heartbeat, complete, and fail must also carry
`lease_attempt`. A step attempt can contain several jobs and a job can have
several queue leases. Do not treat these identifiers as interchangeable.
File callbacks carry `x-md-pipeline-job`, `x-md-pipeline-adapter`,
`x-md-pipeline-attempt` (the lease attempt), and `x-md-pipeline-output`
(the output index). Receipts fence stale leases and deduplicate callbacks.
Keep this metadata between the worker and backend, not in the service API.
An adapter-reported error must go through queue failure even if the adapter
returns normally. Ordinary jobs retain the legacy contract.

**[verified]** `PIPELINES_ENABLED=true` turns on the API and reconciliation;
it defaults to off. The UI probes `GET /api/pipelines` and hides pipeline
entry points on 404. Run history is scoped to the current user and project.
The dialog polls while runs are active; `pipeline_run_updated` prompts a
project graph refresh. Neither polling nor the event drives execution.

## Extending and testing

- When adding an adapter, opt in only after testing lease fencing, duplicate
  callbacks, and both reported and thrown errors. Keep legacy jobs working
  alongside pipeline jobs.
- When changing scheduling, add regression cases to the
  [run](../../test/unit/pipeline-runs.test.ts),
  [queue](../../test/unit/queue.test.ts), or
  [result](../../test/unit/pipeline-results.test.ts) tests. Use the
  [processing](../../test/unit/pipeline-processing.test.ts) and
  [route](../../test/unit/pipeline-routes.test.ts) tests for input validation,
  ordering, snapshots, and authorization.
- **Pending rollout gate:** run two multi-page PDFs through the real split,
  render, and recombine services. Force out-of-order render completion,
  verify the page order and that the second input waits for the first final
  file to be saved, then check that cancel or failure followed by Resume
  excludes partial files from the prior attempt. Unit tests and the mocked
  browser smoke test do not replace this check.
