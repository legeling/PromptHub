# Image Generation Workbench Sync Delta

## Scope

The generation library is stored on the device. The transfer scope depends on the operation selected in Data Settings. The current contracts are [Unified full snapshot](../../../../../knowledge/behavior/data-recovery.md#unified-full-snapshot) and [Desktop synchronization](../../../../../knowledge/behavior/sync.md).

## MODIFIED Requirements

### `FR-IGW-015`: Generation backup and sync scope

A full workspace backup includes generation batches, their saved prompt content and managed original images. Local and configured WebDAV, S3 and self-hosted full backups use the same snapshot. Restore must preserve batch identity, source relationships, favorites and original bytes.

When the user enables WebDAV or S3 continuous sync with this scope disclosed, the generation records and managed originals participate in the existing resource merge protocol. A self-hosted desktop backup does not enable continuous sync. Generating an image does not publish it or activate a remote destination.

#### Scenario: Backup or enable sync

Show the configured destination and the included generation data before the first transfer. Distinguish a backup snapshot from ongoing automatic transfer of later changes. For an existing automatic configuration previously described as device-only, obtain the user's choice of the disclosed scope before the next automatic upload of generation data. A deferred choice must preserve the local library and remote history.

#### Scenario: User adds one output to a Prompt

Adding an image to a Prompt creates the existing Prompt media reference. The copy action does not publish the batch or change backup or sync settings.

### `NFR-IGW-SYNC-001`: Use the managed resource scope

Use the existing snapshot and sync resource inventories. Keep credentials, device bindings and regenerable thumbnail caches outside the transferred generation library. A selective export follows its selected scope. Verify with controlled destinations and separate receiver data, including unopened/disabled remote operations and an existing configuration awaiting its scope choice.

## Future Boundary

Optional member cloud storage is not implied by this delta. It requires a separate
change defining entitlement, available quota, explicit per-user selection, upload and
download state, remote deletion, restore behavior, encryption/privacy, and downgrade
handling.
