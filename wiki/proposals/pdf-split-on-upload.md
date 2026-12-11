# Proposal: Split PDFs on Upload

- **Status**: Draft
- **Date**: 2026-12-08
- **Supersedes**: PDF Split as a Normal Cruncher
- **Affects**: MessyDesk, MessyDesk-UI, MD-consumers, MD-pypdf_fs, and PDF service matching

## Upload and destination set

PDFs uploaded directly, extracted by **Unzip**, or returned as files by an external-source import (such as a DSpace or Nextcloud connector) go through the same PyPDF intake. Each imported original has a source File node in the graph and its bytes are staged in temporary storage accessible to the worker. The source node is not a member of the destination set and is hidden from the normal desk and set views. The pages, not the original, are the files the user works with.

- An upload containing PDFs creates **one shared set for the upload**. If the user uploads into an existing set, append to that set without renaming it or replacing its contents.
- If PyPDF is not registered, reject any direct upload request containing a PDF before creating files or sets, and tell the user that an administrator must register PyPDF. A registered service with no active worker can still accept uploads and queue them.
- All PDFs in the same upload or import result use its destination set. Non-PDF files are added normally without waiting for the split. ZIP archives still use the Unzip action; PDFs found by that action become pages in its output set. Ordinary processing outputs do not enter the intake path.
- PyPDF splits all pages, including page 1 of a single-page PDF. Each page becomes an ordinary `pdf` File in the destination set, with a one-based `page_number`. Replace the source extension with a double dot, a page number padded to at least three digits, and `.pdf`: `report.pdf` becomes `report..001.pdf`, `report..002.pdf`, and so on. Page numbers above 999 are not truncated.
- Link each page to its source File using the normal `DERIVED_FROM` lineage and record its `page_number`. Use the source node's RID and label for the existing `origin_rid` and `origin_label` grouping metadata; propagate those attributes and the page number to page-derived outputs. Separate uploads and ZIP entries have separate source nodes even when filenames match.
- Keep the source node in the graph after its bytes are deleted. Show it in the file viewer's lineage as a source whose file has been deleted, not as an openable PDF. Splitting provenance remains visible without displaying the source as a separate desk or set item.

## Progress, failure, and retry

Queue the split against the destination set using the existing processing queue and progress updates. The set shows **Splitting PDFs** and the normal processing progress bar. Use indeterminate progress until the total page count is known, then count unique pages saved across the PDFs in the upload. When the queue is waiting for a PyPDF worker, show a waiting state; when a split fails, show which PDF failed and, where known, which pages are missing. Do not show success for a partial split.

The desk updates its counter as pages arrive. An open set browser batches background refreshes, keeps existing cards visible, and only reloads individual thumbnails whose image changed.

Keep pages already saved and allow retry while the staged original is available. Use the source RID and page number to make result handling idempotent, so neither a retry nor a duplicate worker result creates duplicate pages. Failure of one PDF does not roll back other files or PDFs in the set. Delete each original's bytes only after all of its pages have been saved successfully, and mark the source node's file as removed. Retain failed inputs for a bounded retry period; after expiry, remove their bytes, mark the source node accordingly, and tell the user to upload again. The lineage message must distinguish expiry after failure from deletion after a successful split. A failure to remove bytes must be surfaced and retried rather than reported as a successful cleanup.

With no shared storage, the HTTP consumer stages each returned page locally for the multipart callback, preserves the split metadata, and removes the temporary copy after the callback attempt.

When upgrading an installation, deploy a splitter that emits `page_number` for each output and `page_count` for the whole split (MD-pypdf_fs commit `7dca5dc` or later), and a consumer that preserves them as `file.page_number` and `response.page_count` (MD-consumers commit `6d5eb4f` or later for HTTP intake). Older workers can return a PDF page whose callback is rejected with HTTP 422. After updating the workers, use the set's PDF intake retry while the staged original is still available.

## Lineage and grouping

The hidden source node is a provenance record, not a reconstruction of the deleted original. Existing lineage traversal and the grouped set browser should continue to identify it as the source for every page and descendant. Hide the source only in normal desk and set views: do not filter it from lineage traversal or source grouping.

Update Clever text join's `text_source` boundary in `src/modules/processing/grouping.ts` to recognize the new source-node marker instead of relying solely on `original-pdf`. Preserve its existing handling of uploaded text sources. Page-derived texts from the same PDF then remain one group, including when their source is not in the input set. Join PDF also needs explicit per-source grouping for pages: ordinary `many-to-one` grouping currently only selects source groups whose source node is in the input set. Both joins sort by page number and must keep distinct sources separate.

## PyPDF tasks and PDF types

- Remove **Split PDF to pages** from the user-facing PyPDF descriptor. The backend still calls PyPDF's internal split operation for uploads. There is no split range or keep-original option in the upload flow.
- Add **Join PDF** as a set task. Group eligible page PDFs by source node, sort each group numerically by `page_number`, and produce one joined PDF per source represented in the input. Keep the page files. Join reconstructs the selected pages, not the original bytes or any missing pages; it does not combine different source PDFs into one document.
- **Create PDF from images** remains unchanged. PDFs produced by processing, including Join PDF and Create PDF from images, remain intact. Do not send them through upload splitting.
- Use `pdf` for newly stored PDFs, including hidden source nodes; distinguish those nodes with an explicit source role or marker rather than a new `original-pdf` type. Keep page-only features based on page metadata, not on the `pdf` type alone; an intact output PDF or source node is not an imported page. Hidden source nodes are not offered user-facing processing tasks. Ignore legacy `original-pdf` records: no migration, deletion, or automatic processing of those existing records.

## Acceptance scenarios

- Upload two same-named PDFs and a PNG, with one PDF inside a ZIP. One set receives the PNG and both complete page groups; filenames follow `report..001.pdf`, and grouping keeps the two documents distinct.
- Upload a PDF into an existing set. The set shows split progress and receives the pages without altering its name or previous members. Its hidden source node is not a set member or desk item; after success its bytes are deleted and the node remains visible as a removed source in page lineage.
- With PyPDF unregistered, a direct PDF upload is rejected with an explanation and leaves the destination unchanged. With PyPDF registered but no active worker, an upload waits until a worker starts. If another run fails after writing some pages, retry produces only the missing pages and clears the failure when complete.
- Join a set containing pages from two sources, including pages 2 and 10. The result is two intact PDFs, each in numeric page order, with no new split job and no removal of input pages.
- Run Clever text join on texts derived from pages of two uploaded PDFs. It produces one text per source in page order, even though neither source is in the input set. The source is reachable in each text's lineage.
- Receive PDF and non-PDF files from an external-source connector. Automatically split only the PDFs into the connector's output set. A connector returning metadata rather than a PDF file does not trigger a download or split.
