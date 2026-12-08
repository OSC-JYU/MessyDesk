# Proposal: Desk sharing

**Status**: Implementation in progress

**Date**: 2026-12-08

**Related**: [Text ROIs and coding](text-roi-coding.md)

## Goal and scope

Let a project (desk) owner share a desk with another registered MessyDesk user. Members can have
different levels of access. This proposal covers desk membership and access control; ROI-set
assignments for coders and real-time collaborative editing are separate future work.

## Roles

| Role | Access |
|---|---|
| `owner` | Full desk access, including managing members and deleting the desk. All owners have equal rights; the original owner has no special status. |
| `editor` | Normal desk work: edit metadata and tags, upload, create/delete desk content, and run services. Cannot manage members or delete the desk. |
| `viewer` | Read-only access to the desk and its files, including opening, previewing, and downloading files. |
| `coder` | Stored as a distinct role for future ROI coding. Until coding access is implemented, access is the same as `viewer`. |

A desk may have multiple owners, but must always have at least one. An owner may remove or
demote the original owner only if another owner remains. Only owners may add, remove, or change
members' roles; editors cannot manage membership.

## Sharing flow

An owner enters the email address of an existing user and selects a role. Access is granted
immediately; there is no invitation-acceptance step. An unknown email is rejected with a clear
error. Owners can change a member's role or remove them, subject to the minimum-owner rule.

## Data model and safe upgrades

Represent membership as one `HAS_MEMBER` edge from a `Project` to a `User`, with a `role`
property. Membership is the authorization source for project and node access. Existing
`HAS_OWNER` edges are backfilled as owner memberships and kept synchronized as a compatibility
mirror; they are not used to authorize access.

The schema setup/migration must be safe both for fresh databases and for an already-running
instance upgraded in place:

- Ensure the edge type and its role property exist when absent; make repeated startup/migration
  runs harmless.
- Backfill owner memberships from existing `HAS_OWNER` edges without duplicating memberships
  or changing project data.
- Preserve access for every existing owner during and after the migration.
- Update project listing and all project/node authorization checks to use membership roles, not
  assumptions that every access path reaches the caller through `HAS_OWNER`.
- Test both fresh schema creation and upgrade of an owner-only database, including access after
  migration and the last-owner constraint.

## Implementation status

The backend schema/backfill, membership API, and role checks are implemented. The home desk list
has an owner-facing member dialog; viewer/coder write controls are hidden in the desk, tag, file,
and ROI interfaces. Focused unit and contract tests cover schema backfill and role boundaries.

The `HAS_OWNER` edge remains only as a synchronized compatibility mirror for older code. Coder
permissions and assignment-specific ROI access remain future work as described above.

## Implementation outline

1. Add schema setup and an idempotent owner-membership backfill.
2. Centralize membership lookup and role checks; apply them to project listing, graph reads,
   file viewing/download, and every mutating route. Deny access by default and return 404 for
   inaccessible project/node IDs, consistent with current behavior.
3. Add owner-facing member management UI and API, including immediate lookup by registered email,
   role changes, removal, and last-owner protection.
4. Add tests for each role's read/write boundaries, owner transfer/removal, unknown users, and
   fresh-install plus in-place-upgrade behavior.

## Out of scope

Coder-specific ROI-set grants, coding UI, and collaboration/conflict handling are not part of this
change. When ROI coding is implemented, `coder` access must become restricted to explicitly
assigned ROI sets and their required source text, rather than inheriting editor or desk-wide access.
