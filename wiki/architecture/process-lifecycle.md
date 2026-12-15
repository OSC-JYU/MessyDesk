# Process Lifecycle

This document describes how a file processing job flows from user action to result materialization.

## Overview

```
User triggers pipeline
    ↓
Backend creates Process node in graph
    ↓
Backend publishes message to SQLite queue
    ↓
MD-consumers adapter picks up message
    ↓
Adapter calls service HTTP endpoint
    ↓
Service processes file, returns result
    ↓
Adapter POSTs result to backend callback endpoint
    ↓
Backend materializes output files in graph + filesystem
    ↓
Backend sends SSE update to UI
```

### PDF split

An uploaded PDF (type `original-pdf`) is not processed automatically. The user runs **PyPDF → Split PDF to pages** like any other cruncher (`one-to-many`, on a file or on a set of PDFs). Params: `pages` (page range, empty = all pages) and `delete_original` (default on). The output set "PDF pages" holds `pdf` files (one page each, with `page_number`). When the last page of an input PDF has arrived, `finishSplit()` in `src/modules/results/results.ts` removes the original from disk and sets `_file_removed: true` (unless `delete_original` is false). Poppler tasks run on those pages and take a `pages` range that filters the set by `page_number` (see [invariants](../invariants.md) 10-12).

## Step 1: Trigger

**[verified]** from `src/modules/processing/routes.ts`:

The UI submits a task (`{id, params, model?, ...}`) to one of:

```
POST /api/queue/{service}/files/{file_rid}/{roi?}
POST /api/queue/{service}/sets/{set_rid}
POST /api/queue/{service}/sources/{source_rid}
```

## Step 2: Process Node Creation

**[verified]** from `NodesService.createProcess()` (src/modules/nodes/nodes.ts):

1. Directory: `<DATA_DIR>/projects/<project>/processes/<uuid shard>/files/`
2. Create `Process` vertex with: uuid, status `queued`, task, service_id, description, model info
3. Link to Project via `BELONGS_TO` edge
4. Save full message as `message.json` in process directory (enables replay/debugging)

### Task Behaviour Modes

**[verified]** from `resolveBehaviour()` (src/modules/services/registry.ts):

Resolution order: task definition → service definition → default `one-to-one`.

| Mode | Meaning | Example |
|------|---------|---------|
| `one-to-one` | 1 input file → 1 Process → output file(s) in same context | Rotate image, OCR |
| `one-to-many` | 1 input file → 1 Process → multiple output files in new Set | Split PDF into pages |
| `many-to-one` | N input files → 1 SetProcess → 1 aggregated output | Merge documents |
| `whole-set` | N input files → 1 SetProcess → **one job** with every file in `files` (`[{@rid, label, path, type, extension}]`); `file` is the input Set, so outputs derive from it | Vector index (md-embeddings), clustering |

**Non-obvious**: a `whole-set` job is published to `<service>_batch` as a many-to-one run with `total_files: 1` and `whole_set: true`, so results and batch progress need no special case; it is offered only on sets. A many-to-one task of a Solr/FAISS service (or one with `search_output: true`) writes its output into a search Set (`isSearchOutputTask`). **[verified]**

### Output Set Creation

For `one-to-many` tasks, `NodesService.createOutputSet()` creates a new Set linked to the input file via `DERIVED_FROM` with `process_rid` on the edge. **[verified]**

## Step 3: Message Construction

**[verified]** from `src/modules/queue/publisher.ts`:

Messages are enriched before publishing:

```json
{
    "service": { "id": "md-ocr" },
    "task": { "id": "ocr", "params": { "lang": "fin" } },
    "file": {
        "@rid": "#12:0",
        "@type": "File",
        "path": "data/messydesk/.../source.txt",
        "metadata": { "width": 1024, "height": 768 },
        "project_rid": "#11:0"
    },
    "process": { "@rid": "#14:0" },
    "output_set": "#15:0",
    "set_process": "#16:0",
    "project_rid": "#11:0",
    "userId": "user@email.com",
    "total_files": 100,
    "current_file": 1
}
```

**Key invariant**: `project_rid` is auto-populated from file → process → node traversal, ensuring access control context is always present during async processing. **[verified]**

### ROI Handling

**[verified]** The optional `{roi}` path segment of `POST /api/queue/{service}/files/{rid}/{roi}` is ignored: an ROI run is queued like a file run.

## Step 4: Queue Publication

**[verified]** from `src/modules/queue/queue.ts`:

Message published to SQLite queue with topic = service ID (e.g., `md-pypdf_fs`). Jobs have status tracking, retry logic (max 3 attempts), and lease-based claiming.

For batch processing (`dispatchSetFilesForBatch`): one message per file, each with its own Process node. All share a parent `SetProcess` node.

## Step 5: Consumer Picks Up Message

**[verified]** from `MD-consumers/src/index.mjs`:

Each consumer process:
1. Polls the SQLite queue via `POST /api/queue/claim`
2. Processes one message at a time
3. Dynamically loads adapter: `import('./adapters/{adapter_name}.mjs')`
4. Calls `process_msg(service_url, message)`
5. Posts result back to backend callback endpoint

## Step 6: Adapter Calls Service

**[verified]** from various adapter files in `MD-consumers/src/adapters/`:

Adapters translate the queue message into service-specific HTTP calls. Common patterns:

| Adapter Type | Service Call Pattern |
|-------------|---------------------|
| `elg` / `elg_fs` | `POST {service_url}/process` with multipart (message JSON + content file) |
| `poppler` | `POST {service_url}/{task.id}` with FormData |
| `ollama` | `POST {service_url}/api/generate` or `/api/chat` with JSON |
| `gemini-ai` | Google GenAI SDK call with uploaded file |
| `azure-ai` | Azure OpenAI SDK call |
| `solr` | `POST {solr_url}/update` with document JSON |

## Step 7: Result Callback

**[verified]** from `MD-consumers/src/funcs.mjs`:

Adapters send results back to the backend via HTTP:

| Endpoint | Purpose |
|----------|---------|
| `POST /api/nomad/process/files` | File result (multipart: content + message JSON). Max 500MB. |
| `POST /api/nomad/process/files/done` | Processing complete signal |
| `POST /api/nomad/process/files/error` | Processing error |
| `POST /api/nomad/process/files/metadata` | Metadata-only result. Max 200MB. |
| `POST /api/nomad/process/files/tmp` | Temp file staging (disk mode) |

## Step 8: Result Materialization

**[verified]** from `src/modules/results/results.ts`:

## Description and parameters shown on the cruncher card

The task description is saved on the process and included in both the live add event and the desk graph loaded on refresh.

When a `Process` or `SetProcess` node is created, `modules/nodes/params-summary.ts` saves a readable copy of the task's parameters as the `params_summary` attribute (JSON: `{ params: [{ name, label, value }], prompt? }`). Labels and value titles come from the descriptor's `params_help`; a prompt run keeps the prompt text as used. API keys, `secret_ref` and credential-like param names are never included. The desk graph passes it to the UI, which shows a few rows on the card; the full payload stays in `params.json` and the details view.

### Normal files
1. Create `File` vertex in graph
2. Write file bytes to disk
3. Extract metadata (dimensions, text summary)
4. Link via `DERIVED_FROM` edge (with process_rid, cruncher, task on edge)
5. If `output_set` present: set `set` attribute, sync manifest, increment count

### Reference files (`isReference=true`)
1. Create `File` vertex with `ref` attribute pointing to source file RID
2. **No bitstream written** — shares source file path on disk
3. Skip metadata extraction

**[verified]** from `src/modules/results/results.ts`.

### Batch state checking

Before materializing each file output, the controller checks `SetProcess.status`. If status is `paused`, `cancelling`, `cancelled`, or `done`, the output is silently skipped. **[verified]**

## Step 9: UI Update

**[verified]** from `src/modules/results/routes.ts`:

After successful processing:
1. `batch_processed` counter incremented with processing time
2. `process_finished` SSE event sent to user
3. UI reactively updates file lists

### Error handling in callbacks

**[verified]** from `src/modules/results/routes.ts`:

| Condition | Behavior |
|-----------|----------|
| Thumbnail failure (`role=thumbnail`) | Warning logged, no error node created |
| Internal versioning failure (`role=internal_versioning`, `role=exif_rotate`) | Logged, no error node created |
| All other errors | Error node created in graph, `error.json` written to disk, SSE update sent |

## Batch Processing (SetProcess)

**[verified]** from `src/modules/processing/` and `src/modules/batches/`:

For processing multiple files:

1. `SetProcess` vertex created as parent
2. One `Process` child per file, each linked to SetProcess via `set_process` attribute
3. Messages published individually to queue
4. Each consumer processes independently
5. Each callback increments `SetProcess.batch_processed`
6. Completion detected when all files processed

### Queue control

| Endpoint | Action |
|----------|--------|
| `POST /api/queue/{topic}/pause` | Pause queue consumption |
| `POST /api/queue/{topic}/resume` | Resume queue consumption |
| `POST /api/queue/{topic}/cancel` | Cancel queued jobs |
| `GET /api/queue/{topic}/drain/{process_rid?}` | Flush queued jobs |

**[verified]** from `src/modules/processing/routes.ts`.

## State Machine

```
Process status transitions:
    queued → running → done
    queued → running → error
    queued → cancelled (via drain)

SetProcess status transitions:
    queued → running → done
    queued → running → paused → running → done
    queued → running → cancelling → cancelled
```

**[inferred]** from reading status checks in ResultsService (src/modules/results/results.ts) and queue routes. The status values are set as strings; there is no formal state machine enforcer.
