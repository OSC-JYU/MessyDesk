# Cruncher pipelines: implementation plan

This plan implements the agreed [v1 proposal](./pipeline.md). Development takes
place on the `pipeline` branch in each of the three repositories. Pipeline
orchestration belongs to MessyDesk, not to the consumers or the UI.

| Repository | Responsibility |
| --- | --- |
| MessyDesk | Save and authorize definitions, convert historical process chains, schedule runs, record file checkpoints, and expose run controls. |
| MessyDesk-UI | Convert and preview chains, manage and assign definitions, choose inputs, and inspect and control runs in the project. |
| MD-consumers | Carry pipeline job identity through the shared worker and result callbacks, and distinguish processing failures from successful completion. Keep the existing cruncher service contract. |

## 1. Agree on the worker contract and prove the PDF path

- First slice: claims advertise `pipeline_version: 1`. Pipeline claims
  have a separate `pipeline` envelope containing `version`, `run_id`, and
  `step_attempt_id`; the ordinary adapter payload is unchanged. For these
  jobs, the worker sends the claimed `attempts` value as `lease_attempt` on
  heartbeat, complete, and fail. A reported adapter error uses the queue's
  failure path, not the legacy project error callback. Only adapters that opt
  into the result contract advertise capability; initially this is ELG and
  ELG FS. No application code enqueues pipeline jobs yet.
- ELG file callbacks identify the job, worker, lease attempt, and output
  index through backend-only HTTP headers. MessyDesk reserves a durable
  receipt before saving the file and records its file ID only while the
  sending lease is valid. A committed duplicate does not save another
  file. An interrupted save can leave an uncommitted receipt; the run
  engine must recover through a fresh lease and use only receipts from
  successful leases. Pipeline PDF split must explicitly keep its original
  so that retry or resume can still read it.
- Trace the split, render, and recombine tasks as configured in the project.
  Identify the source of page order and the actual completion signal for each
  step, including grouped jobs. Verify that every page is accounted for and
  the final PDF receives pages in source order. Do not rely on callback order
  or filename sorting. Split results already persist `page_number` and
  existing grouping sorts on it when present; verify that render preserves
  it and recombine consumes the ordered inputs in the integration test.
- Define a versioned, pipeline-only claim and callback contract between
  MessyDesk and MD-consumers. Correlate each callback and terminal report with
  its run, step attempt, job, and queue lease attempt. Keep this metadata in
  the worker/backend exchange, not in requests to cruncher services. Ensure
  workers that do not support the contract cannot claim pipeline jobs.
- Define success as both successful job completion and persistence of that
  step's required outputs. Queue `/complete` alone is not enough: today some
  adapters call `sendError` and then return normally, which the shared worker
  can otherwise report as complete. Make a reported pipeline error visible to
  the retry/terminal-failure path; do not allow it to become success even if
  the adapter returns normally. Cover callback delivery failures as well as
  thrown errors. Preserve the legacy contract for ordinary jobs.

## 2. Build the MessyDesk execution engine

- Queue foundation: dispatch all jobs for a step attempt in one SQLite
  transaction. Replaying a dispatch with the same attempt ID returns the
  original job IDs. The queue retains terminal status and the winning lease
  separately from queue rows so checkpoint recovery works after cleanup.
  Checkpoints use only outputs of successful leases, in dispatch and output
  order. The project processing integration must still supply correctly
  ordered inputs for recombination.
- A permanent queue failure or a cancellation closes the step's claim gate.
  Polling its outcome lets still-valid leases finish and settles unclaimed
  or expired work. The queue can report a completed checkpoint during
  cancellation. Pipeline history retention is separate from ordinary queue
  cleanup.
- The internal run coordinator now persists the definition snapshot, source
  order, current input and step, attempt ID, and the files required by the
  next step. It consumes queue checkpoints, advances the cursor before a new
  dispatch, and saves checkpoints that finish during cancellation without
  dispatching more work. Resume takes a project validation callback and uses
  a fresh attempt ID. `PIPELINES_ENABLED=true` enables startup and periodic
  reconciliation against project processing and exposes the pipeline API;
  it is off by default. Step preparation reuses the project
  process for the same attempt on replay, and tags it with the run and
  attempt IDs. Add output-level run/attempt metadata and project status
  updates without replacing existing lineage.
- Project step preparation validates access and compatibility, uses only
  the checkpoint files, and sorts aggregate inputs by page number. A
  whole-set job sends the exact checked file list rather than reopening a
  mutable project set. Reject pipeline PDF split results that report missing
  pages instead of treating those results as a complete split. The PDF
  acceptance run against actual cruncher services remains outstanding.
- Reuse existing processing and grouping for a step, but only pass the
  current input or the previous successful attempt's files. Keep page-level
  jobs eligible for parallel claims. Do not schedule the next step or input
  before the current step is durably complete. A completed step with no
  output files fails explicitly.
- Persist dispatch intent before enqueueing and deduplicate queue inserts by
  a stable logical job key. Make project file callbacks idempotent and fence
  stale leases and attempts. Reconcile unfinished dispatch and completion on
  startup: the SQLite queue and project graph do not share a transaction,
  so a restart between their writes must neither skip work nor publish a
  second copy. Do not depend on completed queue rows remaining after cleanup.
- Gate claims on run state. On manual cancellation or permanent failure,
  atomically close the claim gate and let existing leases settle or expire;
  no new claims or retries may start for that run while draining. On manual
  cancellation, commit a step that completed during the drain without
  advancing to the next dispatch. After drain, Resume revalidates the
  original user's access and required files, then reuses committed steps and
  starts a fresh attempt at the first unfinished step. Retain the old
  attempt's project files, but exclude them from downstream inputs.

## 3. Expose saved definitions and project controls

- The gated backend API supports preview and conversion, definition listing
  and updates, admin group/user assignments, and starting a run from a saved
  pipeline. Preview and conversion take the first process RID, not arbitrary
  client-supplied step definitions.
- `POST /api/pipelines/{id}/runs` takes a project RID and ordered input file
  IDs. `GET /api/projects/{project}/pipeline-runs` lists the current user's
  runs. The `/api/pipeline-runs/{id}` resource provides status and accepts
  `/cancel` and `/resume` requests. Resume checks the saved pipeline is
  still assigned to the user, then validates the frozen steps and remaining
  inputs rather than substituting the latest definition.
- **MessyDesk:** Add server-side conversion preview and save. Walk from the
  selected process to the end of one unambiguous chain, recover the original
  task settings from its recorded payload, and report any branching, missing
  settings, or unsupported step. Save portable task settings only: strip
  execution metadata and reject steps that cannot run without additional
  credentials or prompts. Reuse existing user/group access patterns for admin
  assignments; enforce pipeline, project, and cruncher access server-side.
- **MessyDesk:** Add definition list/management and run start/read/cancel/resume
  endpoints. Validate the latest saved settings and selected inputs before
  dispatch, and validate actual files as each step starts. Make run status
  available through the existing project update mechanism and on reload.
- **MessyDesk-UI:** Add **Convert to pipeline** to the process actions, a
  full-chain preview with validation errors, a saved pipeline picker, personal
  management, and admin assignment/replacement controls. In the project, show
  the current input and step, completed/failed/unstarted inputs, and
  Cancel/Resume when available. Keep output files in the usual project views
  and distinguish run and attempt so repeated runs can be inspected.
- The project UI now exposes conversion on process nodes, run selection on
  files and sets, and a **Pipelines** drawer entry for saved definitions
  and run history. The desk graph refreshes on run checkpoints and displays
  run and attempt identifiers on pipeline processes and output files.

## 4. Verify and roll out

1. **Worker and backend contract tests:** legacy and pipeline claims,
   adapter-reported and thrown errors, retry exhaustion, duplicate callbacks,
   and rejection of callbacks from superseded leases.
2. **Execution tests:** crashes around enqueue and result persistence,
   cancel versus claim, drain with and without a completed checkpoint, missing
   files or revoked access on Resume, empty output, and isolation between
   runs and attempts. Verify ordinary processing still behaves as before.
3. **UI and authorization tests:** conversion rejects ambiguous chains or
   missing settings; admin assignment controls availability rather than
   granting project access; run status, controls, and files agree after
   reload; edits affect new runs but not existing snapshots.
4. **Cross-repository acceptance:** convert and run the real split → render →
   recombine chain on at least two multi-page PDFs. Force out-of-order render
   completion and verify ordered recombination. Verify the second input is
   not claimed until the first PDF's final output is saved, and that
   failure/cancellation followed by Resume neither loses completed files nor
   mixes partial attempts into the recombined result.
5. **Deployment order:** ship the additive backend contract first with
   pipeline execution disabled, then compatible workers, then the UI. Enable
   pipeline execution after the integration check; legacy jobs must continue
   to run throughout the rollout.

The targeted backend, worker, and UI tests pass. A browser smoke test with
mocked responses confirmed shared definitions are listed and a failed run
can be resumed and then cancelled. The PyPDF service tests also verify
splitting and numeric page order during image assembly in isolation. The
live two-PDF acceptance case in step 4 is still pending.
