# Proposal: Admin overview dashboard

**Implementation:** **Admin → Overview** shows registered users, enabled accounts, and distinct users who opened the app in the last 30 days. Queue wait warnings and historical trends remain follow-ups.

## Goal

Give admins one place to answer three questions: How much is MessyDesk being used? Are processing jobs backing up? Where is storage going?

Add **Overview** as the first tab under **Admin** (`/admin?tab=overview`) and make it the default for `/admin`. Keep the existing tab links, including `?tab=requests`. The overview is read-only: it shows what needs attention and links to the existing pages where admins can act.

## Layout

Illustrative values only:

```text
Admin
Overview | Requests | Users | Services | Service groups | Demos | Email

System overview                              [Refresh]
Updated at 10:12

[ Active users ]  [ Desks      ]  [ Files      ]  [ Data volume       ]
[ 48 last 30 d ]  [ 126 total  ]  [ 82,410     ]  [ 720 / 1,000 GiB  ]
[ 73 enabled  ]                                  [ 280 GiB available ]

Needs attention
• OCR: oldest ready job has waited 42 min.                  [View queues ↓]

Processing queues                         38 ready · 4 retrying · 12 running
Queue/service       Ready   Retrying   Running   Expired   Failed*   Oldest ready
OCR                    31          3         8         0         2          42 min
Text indexing           7          1         4         0         0           5 min
                                                        [Open existing job view ↗]

Storage                                   Snapshot taken at 10:00
Managed desk data: 510 GiB across 126 desks
Largest desks by stored data                               [Show all]
Desk                                  Stored data        Files
Newspaper archive                         142 GiB       24,616
Manuscript collection                      89 GiB       11,734

* Failed jobs still retained in the queue, not a historical failure count.
```

Put **Processing queues** above **Storage** because a blocked queue usually needs faster action than a large desk. Default the queue table to queues with current work or retained failures, sorted by oldest ready job, with a **Show idle queues** option if queue inventory is known. Show the top 10 desks by bytes with a paginated **Show all** view. On narrow screens, wrap the cards and stack the sections. Use text labels and counts rather than color alone.

## What each number means

| Metric | Proposed definition |
|---|---|
| **Active users (30 days)** | Distinct human accounts with at least one real authenticated app visit in the last rolling 30 days. Exclude service accounts, background polling, and development auth. Show **Enabled accounts** separately, using the same account-status rule as sign-in. Do not label enabled users as active or imply that they are currently online. |
| **Registered users** | All current user accounts, including deactivated accounts. Pending access requests and deleted accounts are not included. |
| **Desks** | Count each current `Project` once, including private and shared desks. A shared desk counts once, not once per owner. |
| **Files** | Count distinct desk-linked `File` records, including original uploads and generated outputs. A file in multiple sets counts once. This is a count of application records, not blobs on disk, folders, or sets. |
| **Data volume** | Used capacity and available space on the filesystem backing the MessyDesk data directory. Label the scope explicitly: it is not the host's total storage, and a shared volume can include data from outside MessyDesk. If used plus available differs from capacity because of reserved space, display the measured values rather than deriving one from the others. |
| **Managed desk data / largest desks** | Sum the apparent bytes of regular files under each current desk's data directory, including project-local outputs and artifacts. Rank by bytes, not file count, and show each desk's file count alongside it. Do not equate this total with used filesystem capacity: the latter can also include queues, logs, non-desk temporary data, other applications, and filesystem overhead. |
| **Ready / Retrying / Running / Expired** | Count queue job rows, not files or batches. **Ready** means queued and due now; **Retrying** means queued with a future retry time; **Running** means claimed with a valid lease; **Expired** means still marked running but its lease has expired and it is eligible for recovery. **Oldest ready** is elapsed time since the oldest job that is currently ready became eligible, excluding delayed retries. |
| **Failed** | Terminal failed rows still present in the queue. Cleanup can remove them, so use **Retained failures** in tooltips and do not call this “failures in the last 24 hours.” Paused batch work may be absent from the queue; don't present queue rows as the total number of unfinished files. |

The browser records a visit during authenticated session initialization. Only the most recent timestamp per account is stored, and individual activity is not shown. The 30-day count is labeled partial during the first 30 days and shows when tracking began.

## Refresh, warnings, and access

- **Overview counts and queues:** refresh roughly every 30 seconds while the tab is visible and on demand. **Volume capacity:** refresh with the overview. **Managed desk sizes:** refresh from a cached background inventory (start with every 15 minutes; tune against real data). The Refresh button fetches the latest snapshot; it never starts a disk crawl.
- Show independent freshness for data with different refresh rates. When a section cannot refresh, show its last successful data as **Stale**, or **Unavailable** if there is none. Reserve zero and “No queued jobs” for verified empty results. If a disk scan misses directories, show how many desks were measured and mark the ranking and total as incomplete.
- Surface actionable warnings, not a blanket “System healthy” badge: e.g. low available disk space, a queue exceeding its expected wait time, or jobs with expired leases. Start with low-disk and expired-lease warnings; add queue-wait thresholds once normal waits are known for each service. Point to the affected section or existing job view.
- Enforce administrator access on the backend, not only in navigation. Limit the overview to aggregates and desk labels/IDs; do not expose file paths, user emails, job payloads, or raw errors. Only link directly to a desk if the existing access rules permit opening it; otherwise leave a plain-text row. Do not broaden desk access to support the dashboard.

## First release

1. Ship the Overview tab, enabled account/desk/file counts, data-volume capacity, a cached largest-desks table, and exact per-queue job totals. Keep queue actions on the existing services page and account actions on the Users tab.
2. Add the rolling active-user count once human activity can be measured. Add queue trends or historical failure rates only if admins need them and after collecting durable samples. Worker availability and external scheduler state are separate metrics; a zero running count alone is not evidence that a worker is down.

### Fit with the current code

- [AdminPage.vue](../../../MessyDesk-UI/src/features/admin/AdminPage.vue) already supports URL-backed tabs. [ServicesPage.vue](../../../MessyDesk-UI/src/features/services/ServicesPage.vue) already exposes job and queue controls.
- The [graph model](../architecture/graph-data-model.md) provides the account, desk, and file records. [ProjectsService](../../src/modules/projects/projects.ts) already measures project directories, but its storage summary is scoped to the user's projects and quota, not deployment-wide volume capacity. Reuse the directory layout and measurement semantics in a background inventory; don't run the existing recursive size update on dashboard requests.
- The [SQLite queue](../../src/modules/queue/queue.ts) already tracks status, retries, and leases. Add aggregate queries there: the current active-jobs list is limited to 200 rows and cannot supply system totals.
