# Cruncher pipelines

A cruncher pipeline is a named, reusable sequence of existing cruncher tasks.
For example, **PDF to image PDF** splits a PDF into pages (pypdf), renders each
page (Poppler), and combines the images back into a PDF (pypdf).

See the [implementation plan](./pipeline-implementation.md) for the
repository split, delivery order, and integration tests.

## Create and share

- In the project graph, select the first cruncher in an already-run chain and
  choose **Convert to pipeline**. Preview the full chain through its final step
  before naming and saving it. Do not truncate it or choose a route through a
  branch. Explain why conversion is blocked if the path is ambiguous, a step's
  settings cannot be recovered, or a step does not both consume and produce files.
- Save the ordered task IDs and exact task settings, with no prompts at run
  time other than choosing inputs. Do not copy credentials, source file IDs,
  or project-specific execution data into the reusable definition.
- Users manage their own pipelines and can reuse them in any project where they
  can run the relevant crunchers. Admins can assign a centrally managed pipeline
  to groups or individual users. Recipients can run it but cannot edit it.
  Sharing never grants project or cruncher access.
- Allow renaming and admin assignment changes. To change the steps, convert
  another chain and replace the saved definition. A new run uses the latest
  definition; an existing run, including any resume, uses its frozen snapshot.

## Run and inspect

- Before dispatch, validate access, availability, and saved settings for all
  steps where possible. Validate actual intermediate file compatibility when
  the files exist. Never substitute another task or setting silently.
- A run processes one selected input at a time through the entire pipeline.
  For each step, wait until all required work succeeds and its files are saved
  before starting the next step. Split children stay with the selected input
  that produced them. Pages can run in parallel within a step; recombination
  uses page order, not completion order. Separate runs can proceed independently
  under existing queue limits.
- Final and intermediate files are browsable in the same project as the inputs.
  Preserve normal file lineage and distinguish the run, step, and attempt that
  produced each file. Show the current input and step, completed inputs, and
  any failure, cancellation, or unstarted work.

## Failure, cancellation, and resume

- Use normal job retries. If a job permanently fails, stop new claims for the
  run and let jobs already in flight settle. Do not start another step or
  input. A step that reports success but saves no output files fails with an
  explicit reason. Keep outputs from earlier completed inputs and steps.
- Manual cancellation also stops new claims and lets active jobs settle.
  If the current step fully succeeds and its files are saved, retain that
  checkpoint without dispatching more work. Otherwise leave the step unfinished.
- Once active work settles, the initiating user can resume a failed or
  cancelled run in place. Recheck current project, pipeline, and cruncher
  access. If any file needed for resume was deleted, identify it and block
  resume rather than recreating it silently.
- Resume from the first unfinished step or input using the frozen definition.
  Restart a failed or interrupted step in a new attempt; keep any partial
  files from the older attempt inspectable but never pass them to later steps.

## Implementation and verification

1. **Run state and dispatch.** Persist the frozen definition, ordered inputs,
   step attempts, and completion checkpoints. Reuse the current queue and
   file lineage without changing cruncher implementations or ordinary runs.
   Queue completion and project file persistence are separate: require both
   successful work and saved outputs before advancing. Make dispatch and
   advancement safe across duplicate or late notifications and server restarts.
2. **Saved definitions and controls.** Add conversion and preview in the graph,
   personal management, admin assignment and replacement, and a way to select
   a pipeline when processing project files.
3. **Run details and recovery.** Show progress and errors, make outputs
   identifiable by run and attempt, and add Cancel and Resume controls.
4. **Acceptance tests.** Run at least two multi-page PDFs through
   split → render → recombine. Prove the second PDF does not start before the
   first PDF's final output is saved, and verify that output page order survives
   out-of-order page completion. Exercise terminal failure, cancellation with
   and without a completed checkpoint, missing resume files, denied access,
   duplicate notifications, and restart without duplicate dispatch.

Out of scope for v1: branching pipelines, a standalone step editor,
non-file-producing steps, and changes to existing cruncher implementations.
