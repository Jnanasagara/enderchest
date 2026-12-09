import { getSessionUser } from "@/app/lib/auth/session";
import { requireCsrf } from "@/app/lib/auth/csrf";
import { checkRateLimit } from "@/app/lib/auth/rate-limit";
import { readJsonBody } from "@/app/lib/http/request";
import { aiConfig, claimGeneration, ollamaRequest, ollamaText, validateMessages } from "@/app/lib/ai";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
const error = (message: string, status: number) => Response.json({ error: message }, { status, headers });

export async function GET() {
  if (!await getSessionUser()) return error("Sign in to use AI.", 401);
  const config = aiConfig();
  if (!config) return Response.json({ enabled: false, available: false, model: null }, { headers });
  try {
    const response = await ollamaRequest("/api/tags", undefined, AbortSignal.timeout(5000));
    let body = "";
    for await (const chunk of response) { body += chunk; if (body.length > 262144) { response.destroy(); throw new Error("Model list too large"); } }
    const data = JSON.parse(body);
    return Response.json({ enabled: true, available: response.statusCode === 200 && data.models?.some((m: { name?: string }) => m.name === config.model) === true, model: config.model }, { headers });
  } catch {
    return Response.json({ enabled: true, available: false, model: config.model }, { headers });
  }
}

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return error("Sign in to use AI.", 401);
  if (requireCsrf(req)) return error("CSRF validation failed", 403);
  const config = aiConfig();
  if (!config) return error("The host hasn’t enabled local AI yet.", 503);
  const parsed = await readJsonBody<{ messages?: unknown }>(req, { maxBytes: 65536 });
  const messages = parsed.error ? null : validateMessages(parsed.value?.messages);
  if (!messages) return error("Send a message of up to 8,000 characters. Start a new chat if the conversation is too long.", 400);
  const release = claimGeneration();
  if (!release) return error("AI is helping someone else right now. Try again shortly.", 429);
  const controller = new AbortController();
  let upstream: Awaited<ReturnType<typeof ollamaRequest>> | undefined;
  let finished = false;
  const abort = () => finish();
  const finish = () => { if (finished) return; finished = true; clearTimeout(timer); req.signal.removeEventListener("abort", abort); controller.abort(); upstream?.destroy(); release(); };
  const timer = setTimeout(finish, 180000);
  req.signal.addEventListener("abort", abort, { once: true });
  if (req.signal.aborted) finish();
  try {
    const limit = await checkRateLimit(`ai:${user}`, 20, 600000, 60000);
    if (!limit.allowed) { finish(); return error("You’ve sent several messages. Please wait a minute and try again.", 429); }
    upstream = await ollamaRequest("/api/chat", {
      model: config.model, messages, stream: true, think: false,
      options: { num_ctx: 4096, num_predict: 1024 }, keep_alive: "5m",
    }, controller.signal);
    if (upstream.statusCode !== 200) { finish(); return error("The local model couldn’t start. Ask the host to check Ollama.", 503); }
    const iterator = ollamaText(upstream), encoder = new TextEncoder();
    let ended = false;
    const stream = new ReadableStream({
      async pull(streamController) {
        if (ended) return;
        try {
          const next = await iterator.next();
          if (ended) return;
          if (next.done) { ended = true; finish(); streamController.close(); }
          else streamController.enqueue(encoder.encode(JSON.stringify(next.value) + "\n"));
        } catch {
          if (ended) return;
          ended = true;
          streamController.enqueue(encoder.encode(JSON.stringify({ error: "The response was interrupted. Please try again." }) + "\n"));
          finish(); streamController.close();
        }
      },
      cancel() { ended = true; finish(); },
    });
    return new Response(stream, { headers: { ...headers, "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" } });
  } catch {
    finish();
    return error("Local AI is unavailable. Ask the host to check Ollama, then try again.", 503);
  }
}
