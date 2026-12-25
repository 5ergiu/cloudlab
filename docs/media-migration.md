# Media storage and recovery

The media stack separates persistent application configuration from bulk media.
The [storage chart](../kubernetes/storage/) references static volume bindings;
the [backup chart](../kubernetes/backup/) uses restic to snapshot and verify
application configuration.

## Before cutover

1. Confirm the expected retained volume and persistent volume claim. Test durable
   nonroot writes and reads through the actual mount.
2. Check SMB mount options, access rights, and hardlinks if downloads and the
   media library share a filesystem.
3. Save a consistent application config snapshot and restore it into an isolated
   directory. Verify important files and database integrity before moving traffic.
4. Verify ingress, tailnet access, and VPN routing independently. Test actual
   playback and a representative download/import with your own test media.

## Recovery

Identify the known-good snapshot and expected volume binding. Restore into an
isolated directory and verify the data before touching the active claim. Pause
writers before replacing live configuration. Preserve the previous files until
the recovered services pass startup, storage, and client checks.

Silo creates its own logical database and asset backups. Keep its scheduled
backups enabled and verify a completed archive before relying on recovery. The
config backup includes Silo's local backup artifacts and excludes its live
PostgreSQL directory, lock file, Redis and Meilisearch data. The isolated
restore checks the native archive's object sizes and checksums. Restoring those
objects to disk is separate from loading the Silo database into a test server.

Keep recovery credentials and backup destinations outside the repository.
