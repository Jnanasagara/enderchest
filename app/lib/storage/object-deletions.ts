import { pool } from "@/app/lib/db/pool";
import { objectStorage } from "@/app/lib/storage/s3";
import { logError } from "@/app/lib/http/logging";
import type { PoolClient } from "pg";

// Safe to retry after a crash between S3 deletion and queue acknowledgement:
// S3 DeleteObject succeeds for an already absent key, and metadata stays deleted.
export async function drainObjectDeletions(limit = 100, existingClient?: PoolClient): Promise<number> {
  let client = existingClient;
  let removed = 0;
  try {
    client ??= await pool.connect();
    const visited: string[] = [];
    for (let attempt = 0; attempt < limit; attempt++) {
      await client.query("BEGIN");
      const pending = await client.query<{ object_key: string }>(
        "SELECT d.object_key FROM object_deletions d WHERE d.object_key <> ALL($1::text[]) AND NOT EXISTS (SELECT 1 FROM files f WHERE f.object_key = d.object_key) ORDER BY d.attempted_at NULLS FIRST, d.created_at, d.object_key LIMIT 1 FOR UPDATE SKIP LOCKED", [visited]
      );
      const item = pending.rows[0];
      if (!item) { await client.query("COMMIT"); break; }
      visited.push(item.object_key);
      const claim = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired", [item.object_key]);
      if (!claim.rows[0].acquired) {
        await client.query("UPDATE object_deletions SET attempted_at = NOW() WHERE object_key = $1", [item.object_key]);
        await client.query("COMMIT");
        continue;
      }
      const live = await client.query("SELECT 1 FROM files WHERE object_key = $1", [item.object_key]);
      if (live.rowCount) {
        await client.query("DELETE FROM object_deletions WHERE object_key = $1", [item.object_key]);
        await client.query("COMMIT");
        continue;
      }
      try {
        await objectStorage.removeObject(item.object_key);
      } catch (error) {
        await client.query("UPDATE object_deletions SET attempted_at = NOW() WHERE object_key = $1", [item.object_key]);
        await client.query("COMMIT");
        logError("storage.object_deletion.pending", { objectKey: item.object_key, error: String(error) });
        continue;
      }
      await client.query("DELETE FROM object_deletions WHERE object_key = $1", [item.object_key]);
      await client.query("COMMIT");
      removed++;
    }
    return removed;
  } catch (error) {
    await client?.query("ROLLBACK").catch(() => {});
    logError("storage.object_deletion.failed", { error: String(error) });
    return removed;
  } finally { if (!existingClient) client?.release(); }
}

// The session lock spans the committed intent and the subsequent metadata
// transaction. A process exit releases the lock but leaves the intent durable.
export async function beginObjectWrite(client: PoolClient, objectKey: string): Promise<void> {
  await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [objectKey]);
  await client.query("INSERT INTO object_deletions(object_key) VALUES ($1) ON CONFLICT (object_key) DO NOTHING", [objectKey]);
}

export async function releaseObjectWriter(client: PoolClient, objectKey: string): Promise<void> {
  try {
    await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [objectKey]);
    client.release();
  } catch (error) {
    // A session with an uncertain lock state must never return to the pool.
    client.release(error instanceof Error ? error : new Error(String(error)));
  }
}

// Resolve an uncertain store/COMMIT outcome under the original writer's lock.
// If COMMIT succeeded but its acknowledgement was lost, its live row prevents
// compensation. If it rolled back, the unreferenced bytes get durable retries.
export async function cleanupUnreferencedObject(userId: string, objectKey: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT user_id FROM quotas WHERE user_id = $1 FOR UPDATE", [userId]);
    await client.query(
      "INSERT INTO object_deletions(object_key) SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM files WHERE object_key = $1) ON CONFLICT (object_key) DO NOTHING", [objectKey]
    );
    await client.query("COMMIT");
    await drainObjectDeletions(100, client);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}
