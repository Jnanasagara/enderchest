import type { PoolClient } from "pg";
import { pool } from "@/app/lib/db/pool";

// All changes to a user's folder topology and file lifecycle take this lock
// before touching file/folder rows. Uploads and copies already lock the quota.
export async function storageTransaction<T>(userId: string, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const quota = await client.query("SELECT user_id FROM quotas WHERE user_id = $1 FOR UPDATE", [userId]);
    if (!quota.rowCount) throw new Error("Storage account is unavailable");
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}
