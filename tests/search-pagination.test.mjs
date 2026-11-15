import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { isolatedDatabase, createUser } from "./helpers/database.mjs";
import { loadRoute } from "./helpers/route.mjs";

let database, actor, route;
before(async () => {
  database = await isolatedDatabase();
  actor = await createUser(database.pool);
  const other = await createUser(database.pool);
  await database.pool.query("INSERT INTO folders(id,owner_id,parent_id,name) SELECT gen_random_uuid(),$1::uuid,$2::uuid,'bucket-'||i FROM generate_series(1,301) i", [actor.id, actor.root]);
  await database.pool.query("INSERT INTO folders(id,owner_id,parent_id,name) SELECT gen_random_uuid(),$1::uuid,id,'match-folder' FROM folders WHERE owner_id=$1 AND name LIKE 'bucket-%'", [actor.id]);
  await database.pool.query("INSERT INTO files(id,owner_id,folder_id,name,object_key,size_bytes,mime_type,updated_at) SELECT gen_random_uuid(),$1::uuid,$2::uuid,'match-file-'||i,gen_random_uuid()::text,0,'text/plain','2026-11-15 00:00:00.123456' FROM generate_series(1,401) i", [actor.id, actor.root]);
  await database.pool.query("INSERT INTO files(id,owner_id,folder_id,name,object_key,size_bytes,deleted_at) VALUES(gen_random_uuid(),$1,$2,'match-deleted',gen_random_uuid()::text,0,now()),(gen_random_uuid(),$3,$4,'match-other',gen_random_uuid()::text,0,NULL)", [actor.id, actor.root, other.id, other.root]);
  route = loadRoute("app/api/library/route.ts", {
    "@/app/lib/auth/session": { getSessionUser: async () => actor?.id ?? null },
    "@/app/lib/db/pool": { pool: database.pool },
  });
});
after(async () => { await database?.close(); });
async function search(query = "match", cursor) {
  const params = new URLSearchParams({ q: query });
  if (cursor !== undefined) params.set("cursor", cursor);
  return route.GET(new Request(`http://localhost/api/library?${params}`));
}

// Removing continuation or either deterministic id tie-break loses matching rows.
test("search visits every matching file and same-name folder exactly once in bounded deterministic pages", async () => {
  const allFiles = [], allFolders = [];
  let cursor;
  for (const [fileCount, folderCount, hasMore] of [[200, 100, true], [200, 100, true], [1, 100, true], [0, 1, false]]) {
    const response = await search("match", cursor);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.files.length, fileCount);
    assert.equal(body.folders.length, folderCount);
    assert.ok(body.pagination, "Search must advertise continuation metadata");
    assert.equal(body.pagination.hasMore, hasMore);
    allFiles.push(...body.files); allFolders.push(...body.folders);
    cursor = body.pagination.nextCursor;
  }
  assert.equal(cursor, null);
  assert.equal(new Set(allFiles.map(file => file.id)).size, 401);
  assert.equal(new Set(allFolders.map(folder => folder.id)).size, 301);
  assert.equal(allFiles.some(file => /deleted|other/.test(file.name)), false);
  assert.deepEqual(allFiles.map(file => file.id), [...allFiles].sort((a,b) => b.id.localeCompare(a.id)).map(file => file.id));
  assert.deepEqual(allFolders.map(folder => folder.id), [...allFolders].sort((a,b) => a.id.localeCompare(b.id)).map(folder => folder.id));
});

test("an exhausted result kind stays exhausted while the other kind continues and Recent stays capped", async () => {
  let cursor;
  for (const expected of [200, 200, 1]) {
    const body = await (await search("match-file", cursor)).json();
    assert.equal(body.files.length, expected); assert.equal(body.folders.length, 0);
    assert.ok(body.pagination, "Search must supply a next page");
    cursor = body.pagination.nextCursor;
  }
  const recent = await (await search("")).json();
  assert.equal(recent.files.length, 200); assert.equal(recent.folders.length, 0);
  assert.equal(recent.pagination, undefined);
});

test("invalid and cross-query search cursors return a controlled client error", async () => {
  assert.equal((await search("match", "bad-cursor")).status, 400);
  const first = await (await search()).json();
  assert.equal((await search("different", first.pagination.nextCursor)).status, 400);
  assert.equal((await search("", first.pagination.nextCursor)).status, 400);
  const cursor = JSON.parse(Buffer.from(first.pagination.nextCursor, "base64url").toString("utf8"));
  for (const invalid of [
    { ...cursor, files: { ...cursor.files, updatedAt: "2026-02-31 00:00:00" } },
    { ...cursor, files: { ...cursor.files, updatedAt: "Infinity" } },
    { ...cursor, files: { ...cursor.files, updatedAt: "0000-01-01 00:00:00" } },
    { ...cursor, files: { ...cursor.files, id: "bad-id" } },
    { ...cursor, folders: { ...cursor.folders, name: 23 } },
    { ...cursor, folders: { ...cursor.folders, name: "\u0000" } },
    { ...cursor, folders: { ...cursor.folders, id: "bad-id" } },
  ]) {
    assert.equal((await search("match", Buffer.from(JSON.stringify(invalid)).toString("base64url"))).status, 400);
  }
});

test("authentication is checked before parsing a search cursor", async () => {
  const previous = actor;
  try { actor = null; assert.equal((await search("match", "bad-cursor")).status, 401); }
  finally { actor = previous; }
});
