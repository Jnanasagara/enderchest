"use client";
/* eslint-disable @next/next/no-html-link-for-pages -- Full navigation ensures page-memory chat is discarded when returning to files. */

import Markdown from "react-markdown";
import { FormEvent, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUp, Bot, Check, Copy, MessageSquarePlus, RefreshCw, Square } from "lucide-react";
import { api, csrfToken } from "@/app/lib/client-api";

type Turn = { id: string; prompt: string; reply: string; state: "streaming" | "complete" | "stopped" | "failed" };
type Status = { enabled: boolean; available: boolean; model: string | null };

export default function Chat() {
  const [status, setStatus] = useState<Status | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const controller = useRef<AbortController | null>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  async function checkStatus() {
    try { setStatus(await api<Status>("/api/ai")); }
    catch { setStatus({ enabled: false, available: false, model: null }); }
  }
  useEffect(() => {
    let mounted = true;
    void api<Status>("/api/ai").then(value => { if (mounted) setStatus(value); }).catch(() => { if (mounted) setStatus({ enabled: false, available: false, model: null }); });
    const clear = () => { controller.current?.abort(); setTurns([]); setDraft(""); setError(""); };
    window.addEventListener("pagehide", clear);
    return () => { mounted = false; controller.current?.abort(); window.removeEventListener("pagehide", clear); if (copyTimer.current) clearTimeout(copyTimer.current); };
  }, []);
  useEffect(() => { if (follow.current && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight; }, [turns, busy]);

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const prompt = draft.trim();
    if (!prompt || busy || !status?.available) return;
    const abort = new AbortController(); controller.current = abort;
    const id = crypto.randomUUID();
    let reply = "";
    const messages = turns.filter(t => t.reply && t.state !== "failed").flatMap(t => [{ role: "user", content: t.prompt }, { role: "assistant", content: t.reply }]);
    messages.push({ role: "user", content: prompt });
    while (messages.length > 19 || messages.reduce((sum, m) => sum + m.content.length, 0) > 16000) messages.splice(0, 2);
    setTurns(previous => [...previous, { id, prompt, reply: "", state: "streaming" }]);
    setDraft(""); setBusy(true); setError(""); follow.current = true;
    const update = (state: Turn["state"]) => setTurns(previous => previous.map(t => t.id === id ? { ...t, reply, state } : t));
    try {
      const response = await fetch("/api/ai", { method: "POST", credentials: "include", signal: abort.signal,
        headers: { "Content-Type": "application/json", "x-csrf-token": csrfToken() }, body: JSON.stringify({ messages }) });
      if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.error || "Could not send your message."); }
      if (!response.body) throw new Error("No response was received.");
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let pending = "", done = false;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pending += decoder.decode(chunk.value, { stream: true });
        let end;
        while ((end = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, end); pending = pending.slice(end + 1);
          if (!line.trim()) continue;
          const part = JSON.parse(line);
          if (part.error) throw new Error(part.error);
          if (typeof part.text === "string") { reply += part.text; update("streaming"); }
          if (part.done) done = true;
        }
      }
      if (!done) throw new Error("The response ended early. Please try again.");
      update("complete");
    } catch (err) {
      update(abort.signal.aborted ? "stopped" : "failed");
      if (!abort.signal.aborted) { setError(err instanceof Error ? err.message : "Could not reach local AI."); setDraft(prompt); }
    } finally {
      if (controller.current === abort) { controller.current = null; setBusy(false); composer.current?.focus(); }
    }
  }
  async function copy(turn: Turn) {
    try {
      await navigator.clipboard.writeText(turn.reply); setCopied(turn.id);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(""), 2000);
    } catch { setError("Couldn’t copy. You can select and copy the response instead."); }
  }
  function newChat() { if (busy) return; setTurns([]); setError(""); setDraft(""); setCopied(""); composer.current?.focus(); }

  return <div className="ai-page">
    <header className="ai-header"><a className="brand" href="/"><img className="brand-mark" src="/enderchest-mark.png" width={30} height={30} alt=""/><span>EnderChest <span className="ai-brand-label">AI</span></span></a><a className="ai-back" href="/"><ArrowLeft size={17}/> <span>Back to files</span></a></header>
    <div className="ai-toolbar"><div><Bot size={19}/><span>Local AI</span><span className={`ai-connection ${status?.available ? "is-online" : ""}`} role="status">{!status ? "Connecting…" : status.available ? "Online" : "Offline"}</span>{status?.model && <span className="ai-model">{status.model}</span>}</div><button className="secondary-button" onClick={newChat} disabled={busy}><MessageSquarePlus size={17}/><span>New chat</span></button></div>
    <main className="ai-transcript" ref={transcript} onScroll={e => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90; }} aria-label="Conversation">
      {!turns.length ? <div className="ai-empty"><div className="ai-empty-icon"><Bot size={32} strokeWidth={1.4}/></div><h1>What’s on your mind?</h1><p>A local model, running on this EnderChest host.</p><div className="ai-suggestions">{["Explain something simply", "Help me draft a message", "Brainstorm an idea"].map(suggestion => <button key={suggestion} onClick={() => { setDraft(suggestion); composer.current?.focus(); }}>{suggestion}<ArrowUp size={15}/></button>)}</div></div> : <div className="ai-messages">{turns.map(turn => <section className="ai-turn" key={turn.id}><div className="ai-user-message"><span className="visually-hidden">You: </span>{turn.prompt}</div><div className="ai-assistant-message"><div className="ai-assistant-label"><Bot size={17}/><span>Local AI</span></div>{turn.reply ? <div className="ai-response"><Markdown skipHtml components={{ img: ({ alt }) => <span>{alt || "Image"}</span>, a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> }}>{turn.reply}</Markdown></div> : <p className="ai-pending" role="status">{turn.state === "streaming" ? "Preparing a response… The first reply can take a little longer." : turn.state === "stopped" ? "Response stopped." : "No response received."}</p>}{turn.reply && <div className="ai-message-actions"><button onClick={() => void copy(turn)} title="Copy response" aria-label="Copy response">{copied === turn.id ? <Check size={15}/> : <Copy size={15}/>} {copied === turn.id ? "Copied" : "Copy"}</button>{turn.state === "stopped" && <span>Stopped</span>}{turn.state === "failed" && <span>Interrupted</span>}{turn.state === "streaming" && <span role="status">Responding…</span>}</div>}</div></section>)}</div>}
    </main>
    <div className="ai-compose-area">
      {status && !status.available && <div className="ai-offline" role="status"><span>{status.enabled ? "The host’s local AI is offline. Try again when it’s running." : "Local AI hasn’t been enabled by this host yet."}</span><button onClick={() => void checkStatus()} aria-label="Check AI connection"><RefreshCw size={16}/> Retry</button></div>}
      {error && <p className="ai-error" role="alert">{error}</p>}
      <form className="ai-composer" onSubmit={send}><label className="visually-hidden" htmlFor="ai-prompt">Message local AI</label><textarea id="ai-prompt" ref={composer} rows={2} maxLength={4000} value={draft} onChange={e => setDraft(e.target.value)} placeholder="Message local AI…" disabled={!status?.available} onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}/><div className="ai-composer-bottom"><span>{busy ? "Generating on the host" : "Enter to send · Shift+Enter for a new line"}</span>{busy ? <button className="ai-send" type="button" aria-label="Stop response" title="Stop response" onClick={() => controller.current?.abort()}><Square size={16} fill="currentColor"/></button> : <button className="ai-send" type="submit" aria-label="Send message" disabled={!draft.trim() || !status?.available}><ArrowUp size={20}/></button>}</div></form>
      <p className="ai-history-notice">Chat history isn’t saved. Leaving or refreshing this page clears the conversation.</p><p className="ai-disclaimer">AI can make mistakes. Check important information.</p>
    </div>
  </div>;
}
