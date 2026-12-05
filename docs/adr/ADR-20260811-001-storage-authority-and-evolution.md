# ADR-20260811-001: Storage Authority And Evolution

## Status

Partially superseded on 2026-09-15: client structured business records (Prompts,
Folders, Versions, Rules metadata, Skills metadata, MCP library records) use
SQLite (`data/prompthub.db`) as the single durable authority, while actual file
assets (media files, skill packages, generation manifests/originals, external
rule targets) live on the filesystem under `data/`. The sections below retain
the historical storage-evolution principles (independent version axes,
non-authoritative browser cache, bounded recovery artifacts, and staged atomic
migrations). Current runtime ownership is documented in
[Storage and Sync](../subsystems/storage-sync.md).

## Context

PromptHub has published multiple local-first versions while durable state has
accumulated across SQLite, domain files, renderer storage, settings files,
external Agent directories, scattered rollback copies, portable snapshots, and
remote sync stores. Treating all of these stores as equivalent authorities
caused upgrade data loss, mixed layouts, unbounded backup files, and ambiguous
local/remote overwrite behavior.

The architecture must preserve historical users while allowing new asset
families, portable backup, and multi-device sync without redesigning storage
ownership for every feature.

## Decision

PromptHub adopts one logical resource model with explicit physical authority:

1. Client persistence uses only SQLite and the filesystem under the bound
   PromptHub root. Structured records commit through SQLite transactions; actual
   file payloads and package bundles use staged atomic filesystem publication.
2. Renderer LocalStorage, IndexedDB, SessionStorage, cache, and external Agent
   projections are not authoritative user-asset stores.
3. Non-secret configuration, device-bound secrets, managed recovery artifacts,
   cache, and logs have separate owners outside business asset domains.
4. Root layout (`layoutEpoch`), per-domain resource schemas, user revisions,
   local database schema, portable export envelopes, and sync protocols carry
   independent versions and immutable migration/converter entries.
5. Domain version history, ephemeral rollback material, managed safety points,
   portable snapshots, and remote backups are distinct artifacts with bounded
   retention policies.

## Alternatives

| Option | Benefits | Costs/Risks | Decision |
| --- | --- | --- | --- |
| Every store uses last-write-wins | Minimal conversion work | No deterministic authority, silent overwrite, mixed versions, unsafe multi-device behavior | Rejected |
| Universal file-first copies alongside SQLite | Human-inspectable mirrors | Dual-authority drift, O(N) whole-graph rewrite costs, cross-boundary transaction splits | Superseded for structured client records |
| Single SQLite authority for structured records + filesystem authority for file assets | Atomic transactions, bounded rebuilds, explicit file ownership, clean migration boundary | Requires guarded historical conversion and journaled file publication | Current target |

## Consequences

- Positive: structured writes avoid dual-authority divergence between SQLite and
  mirrored JSON trees.
- Positive: recovery safety points, domain history, and portable snapshots keep
  clear semantics and bounded retention.
- Cost: legacy layouts require explicit upgrade/import conversion boundaries
  with preflight validation and rollback safety points.
- Verification: historical fixtures, interruption at publication boundaries,
  reopen verification, and rollback checks are required before release claims.

## Links

- Subsystem: [Storage and Sync](../subsystems/storage-sync.md)
- Standards: [Code Standards](../code-standards.md#5-存储权威与演进规范)
- Related ADR: [ADR-20260820-001](ADR-20260820-001-desktop-settings-authority.md)
