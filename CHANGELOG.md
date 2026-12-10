# Changelog

## [Unreleased]

- Planned for 0.4.0: combine the backend and UI into one repository.

## [0.3.0] - 2026-12-10

### Added
- Desk sharing with owner, editor, viewer and coder roles. Existing owners are migrated to
  memberships on startup; coder access is currently read-only.
- Copy image regions of interest to other images in a set.
- PAGE XML previews and text extraction.
- An optional purpose for access requests and email notifications for administrators.

### Changed
- Uploaded and imported PDFs are automatically split into page files by PyPDF. The original
  file's bytes are deleted after all pages are saved; keep a copy if needed. The UI shows
  splitting progress and supports retrying failed splits while the original is retained.
- PDF pages and their descendants are grouped by source in the set browser.

### Upgrade notes
- Deploy the 0.3.0 UI alongside the backend for desk sharing and PDF intake controls.
- Register PyPDF before uploading PDFs. See [PDF handling](docs/help/5.pdf-handling.md).
- Back up the database before upgrading; startup adds membership schema and backfills existing
  owners.

## [0.2.0] - 2026-11-20

First public release of the rewritten MessyDesk backend (TypeScript). It keeps the HTTP API,
events, queue messages, database schema and data layout of the old backend, so MessyDesk-UI and
MD-consumers work with it unchanged.

### Added
- Sets: merging, previews, ZIP export; tags and tag filters with counts.
- Search: full-text search (Solr) with fuzzy and partial/whole-word matching and OCR misspelling
  tolerance; interactive semantic search over vector and similarity (md-gensim) indexes.
- LLM services (OpenAI-compatible and Gemini) with prompts, fixed tasks and token limits per
  service group.
- HPC processing on CSC Roihu (Slurm + Allas), e.g. NAFREC handwritten text recognition.
- Demo projects, user API keys, manual PDF splitting.
- Local Docker Compose setup with the UI and base services (no Nomad needed).
- Default services include Indra-OCR and UVDoc.

### Changed
- Runs on ArcadeDB 26.9.1 (legacy 23.7.1 still supported via `LEGACY_ARCADEDB`).
- Performance: faster lineage and access queries, new indexes, background deletes and batch
  publishing.
