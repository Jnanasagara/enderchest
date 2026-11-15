import { getSessionUser } from "@/app/lib/auth/session";
import { pool } from "@/app/lib/db/pool";
import { logError } from "@/app/lib/http/logging";

type SearchCursor = {
  version: 1;
  search: string;
  files: { updatedAt: string; id: string } | null;
  folders: { name: string; id: string } | null;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseCursor(value: string, search: string): SearchCursor {
  if (!search || value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid cursor");
  const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  if (!cursor || cursor.version !== 1 || cursor.search !== search) throw new Error("Invalid cursor");
  if (cursor.files !== null) {
    const file = cursor.files;
    if (!file || typeof file.id !== "string" || !uuid.test(file.id) || typeof file.updatedAt !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/.test(file.updatedAt)) throw new Error("Invalid cursor");
    const date = new Date(file.updatedAt.replace(" ", "T") + "Z");
    if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.toISOString().slice(0, 19) !== file.updatedAt.replace(" ", "T").slice(0, 19)) throw new Error("Invalid cursor");
  }
  if (cursor.folders !== null && (!cursor.folders || typeof cursor.folders.id !== "string" || !uuid.test(cursor.folders.id) || typeof cursor.folders.name !== "string" || cursor.folders.name.includes("\0"))) throw new Error("Invalid cursor");
  return cursor;
}

export async function GET(req: Request) {
  const userId = await getSessionUser();
  if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const params = new URL(req.url).searchParams;
  const search = (params.get("q") ?? "").trim().slice(0, 100);
  let cursor: SearchCursor | undefined;
  if (params.has("cursor")) {
    try { cursor = parseCursor(params.get("cursor")!, search); }
    catch { return Response.json({ error: "Invalid search cursor" }, { status: 400 }); }
  }
  try {
    const [quota, files, folders] = await Promise.all([
      pool.query("SELECT allocated_bytes, used_bytes FROM quotas WHERE user_id = $1", [userId]),
      cursor?.files === null ? Promise.resolve({ rows: [] }) : pool.query("SELECT id, name, folder_id, size_bytes, mime_type, updated_at, updated_at::text AS cursor_updated_at FROM files WHERE owner_id = $1 AND deleted_at IS NULL AND ($2 = '' OR name ILIKE '%' || $2 || '%') AND ($3::timestamp IS NULL OR (updated_at, id) < ($3::timestamp, $4::uuid)) ORDER BY updated_at DESC, id DESC LIMIT $5", [userId, search, cursor?.files?.updatedAt ?? null, cursor?.files?.id ?? null, search ? 201 : 200]),
      search && cursor?.folders !== null ? pool.query("SELECT id, name, parent_id, updated_at FROM folders WHERE owner_id = $1 AND parent_id IS NOT NULL AND deleted_at IS NULL AND name ILIKE '%' || $2 || '%' AND ($3::text IS NULL OR (name, id) > ($3::text, $4::uuid)) ORDER BY name, id LIMIT 101", [userId, search, cursor?.folders?.name ?? null, cursor?.folders?.id ?? null]) : Promise.resolve({ rows: [] }),
    ]);
    const filePage = files.rows.slice(0, 200), folderPage = folders.rows.slice(0, 100);
    const nextFiles = files.rows.length > 200 ? { updatedAt: filePage.at(-1)!.cursor_updated_at, id: filePage.at(-1)!.id } : null;
    const nextFolders = folders.rows.length > 100 ? { name: folderPage.at(-1)!.name, id: folderPage.at(-1)!.id } : null;
    const hasMore = Boolean(nextFiles || nextFolders);
    return Response.json({
      quota: quota.rows[0] ?? { allocated_bytes: 0, used_bytes: 0 },
      files: filePage.map(({ id, name, folder_id, mime_type, updated_at, size_bytes }) => ({ id, name, folder_id, mime_type, updated_at, size: Number(size_bytes) })),
      folders: folderPage,
      ...(search ? { pagination: { hasMore, nextCursor: hasMore ? Buffer.from(JSON.stringify({ version: 1, search, files: nextFiles, folders: nextFolders } satisfies SearchCursor)).toString("base64url") : null } } : {}),
    });
  } catch (error) {
    logError("library.failed", { error: String(error) });
    return Response.json({ error: "Could not load files" }, { status: 500 });
  }
}
