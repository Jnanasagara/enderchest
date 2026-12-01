import { NextResponse } from "next/server";
import { requireCsrf } from "@/app/lib/auth/csrf";
import { getSessionUser } from "@/app/lib/auth/session";
import { query } from "@/app/lib/db";
import { logError } from "@/app/lib/http/logging";
import { readJsonBody } from "@/app/lib/http/request";
import { readUpdates, requestUpdate } from "@/app/lib/updates";

export const runtime = "nodejs";

function reply(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function administrator() {
  const userId = await getSessionUser();
  if (!userId) return { error: reply({ error: "Unauthorized" }, 401) };
  const [user] = await query<{ is_admin: boolean }>(
    "SELECT is_admin FROM users WHERE id = $1 AND status = 'active'", [userId],
  );
  return user?.is_admin ? { userId } : { error: reply({ error: "Forbidden" }, 403) };
}

export async function GET() {
  try {
    const account = await administrator();
    return account.error ?? reply(await readUpdates());
  } catch {
    logError("updates.get.failed");
    return reply({ error: "Could not load updates." }, 500);
  }
}

export async function POST(request: Request) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return reply({ error: csrfError }, 403);

    const account = await administrator();
    if (account.error) return account.error;
    const body = await readJsonBody(request, { maxBytes: 1024 });
    if (body.error) return reply({ error: body.error }, 400);

    const { status, ...result } = await requestUpdate(body.value, request.headers.get("authorization"), account.userId);
    return reply(result, status);
  } catch {
    logError("updates.post.failed");
    return reply({ error: "Could not queue the update request." }, 500);
  }
}
