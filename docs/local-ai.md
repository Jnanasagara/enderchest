# Local AI chat

Signed-in, active users can open **AI** from the drive navigation. Chat is always
dark, supports streaming and Stop, and keeps the current conversation only in
page memory. EnderChest does not store chat history in its database, browser
storage, or files. Leaving or refreshing clears the chat. No drive files are
automatically sent to the model, and the model cannot operate the host.

Install Ollama on the host and download a local chat model first. The host
selects the model; users cannot change the endpoint or request model downloads.
One response runs at a time, with per-account request limits, bounded context,
1,024 output tokens and a three-minute timeout. Other users get a clear busy
message. Availability depends on the host's hardware and Ollama being running.

## Linux: existing loopback-only Ollama

This keeps Ollama listening on `127.0.0.1:11434`. No public Ollama port is opened.
The relay uses the distribution's `socat` package and systemd. Inspect the unit
before installing it:

```sh
mkdir -p "$HOME/.config/systemd/user"
install -d -m 700 "$HOME/.local/share/enderchest-ai"
install -m 644 docker/enderchest-ai-relay.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now enderchest-ai-relay
```

Set `ENDER_AI_MODEL=qwen3.5:4b` and
`ENDER_AI_SOCKET_DIR=/home/YOUR_USER/.local/share/enderchest-ai` in the installed
private Docker env file, using the exact model name from `ollama list` and an
absolute directory path. Include `-f docker/compose.ai-local.yml`
in the installation's existing Compose command (keep its original project,
env files, storage and publishing overlays). Recreate **only the app** with
the updated image. Keep including this overlay on future app recreations.
The socket directory is persistent so a reboot does not prevent the file app
from starting. AI is offline until Ollama and the relay run. User services
usually start at Linux login; an administrator can configure systemd lingering
if they want them running before login. The mount assumes the app's default
root container user; a rootless/remapped daemon needs matching socket access.

## Other Ollama hosts / Docker Desktop

Add `ENDER_AI_MODEL` and `ENDER_AI_BASE_URL` to the app service environment in
your existing Compose configuration. For example, use
`http://host.docker.internal:11434` when that address is supported by Docker
Desktop and Ollama is reachable from its VM. On Linux Engine, a private Docker
network address or the Unix socket setup above is required; container localhost
is not host localhost. Keep the Ollama API private to the host/app network.
Do not expose port 11434 through Funnel or a public reverse proxy.

The app uses Ollama's native `/api/tags` and `/api/chat` APIs. Disabling the
model setting makes the AI screen show that the host has not enabled AI.
Requests require a valid EnderChest login; chat POSTs also require CSRF validation.
Messages and upstream errors are not written to the EnderChest application log.
