import crypto from "crypto";
import { query } from "@/app/lib/db";
import { cookies } from "next/headers";
import type { PoolClient } from "pg";

export const SESSION_TTL_DAYS = 7;
const PRUNE_PROBABILITY = 0.02;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function maybePruneExpiredSessions(): Promise<void> {
  if (Math.random() > PRUNE_PROBABILITY) return;
  await deleteExpiredSessions();
}

export async function createSession(userId: string, client?: PoolClient): Promise<string> {
  const sessionId = crypto.randomUUID();

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + SESSION_TTL_DAYS);

  // A caller holding a transaction must not need a second pooled connection.
  if (!client) await maybePruneExpiredSessions();

  const sql =
    `
    INSERT INTO sessions (id, user_id, expires_at)
    VALUES ($1, $2, $3)
    `;
  const values = [sessionId, userId, expiresAt];
  if (client) await client.query(sql, values);
  else await query(sql, values);

  return sessionId;
}


export async function getSessionUser(sessionId?: string) {
  // If session not provided → read from cookies
  if (!sessionId) {
    const cookieStore = await cookies();
    sessionId = cookieStore.get("session")?.value;
  }

  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) return null;

  await maybePruneExpiredSessions();

  const sessions = await query<{ user_id: string }>(
    `
    SELECT sessions.user_id
    FROM sessions
    INNER JOIN users ON users.id = sessions.user_id
    WHERE sessions.id = $1
      AND sessions.expires_at > now()
      AND users.status = 'active'
    `,
    [sessionId]
  );

  if (sessions.length === 0) return null;

  return sessions[0].user_id;
}

export async function deleteSession(sessionId: string, client?: PoolClient): Promise<void> {
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) return;
  const sql =
    `
    DELETE FROM sessions
    WHERE id = $1
    `;
  if (client) await client.query(sql, [sessionId]);
  else await query(sql, [sessionId]);
}

export async function deleteUserSessions(userId: string, client?: PoolClient): Promise<void> {
  const sql =
    `
    DELETE FROM sessions
    WHERE user_id = $1
    `;
  if (client) await client.query(sql, [userId]);
  else await query(sql, [userId]);
}


export async function deleteExpiredSessions(): Promise<void> {
  await query(
    `
    DELETE FROM sessions
    WHERE expires_at <= now()
    `
  );
}
