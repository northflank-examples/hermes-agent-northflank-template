# Hermes Agent Northflank Template (1‑click deploy)

This repo packages **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** by Nous Research for Northflank. It adds a small **/setup** web wizard, so users can deploy and onboard **without running any commands**.

## What you get

- **Setup wizard** at `/setup`, protected by a password. Pick a model provider, paste a key, optionally connect Telegram, Discord or Slack, and press **Save & start**.
- **Hermes dashboard** at `/`, behind the same login. It has Chat, Models, Keys, Channels, Pairing, Skills, Cron, Logs and System pages.
- **Messaging gateway**: Telegram, Discord, Slack, WhatsApp, Signal, Email, Matrix and more. It is supervised and restarts automatically if it crashes.
- **Persistent state** on a Northflank volume, so config, credentials, chat history, memories and skills survive redeploys.

## How it works (high level)

- The image is built on the official `nousresearch/hermes-agent` image. Its entrypoint runs a root bootstrap (volume ownership, first-boot config), then starts the wrapper as the unprivileged `hermes` user.
- The wrapper (`src/`, Node built-ins only) is the container's main process.
  - It starts `hermes dashboard` and `hermes gateway run`, and restarts either one if it exits, with backoff.
  - On Northflank the platform's env-injector is PID 1, so the image's own supervisor (s6-overlay, which requires PID 1) can't run. That's why the wrapper supervises.
- The wrapper listens on `$PORT` (8080), the only public surface.
  - `/healthz` is public, so Northflank can probe it.
  - Everything else needs `SETUP_PASSWORD`. Signing in sets a session cookie.
  - `/setup` saves settings with `hermes config set`, then restarts the gateway. Keys go to `/opt/data/.env`; the model goes to `/opt/data/config.yaml`.
  - `/setup` also shows status and recent gateway and dashboard logs. Those logs also stream to the Northflank service logs.
  - All other paths are reverse-proxied, including WebSockets, to the Hermes dashboard, which listens only on `127.0.0.1:9119`.
- Until `/setup` has been run once, `/` redirects to `/setup`.

```
Northflank service (1 instance, volume at /opt/data)
└── env-injector (PID 1, Northflank)
    └── node src/server.js   0.0.0.0:8080   ← public port "web" (/setup, /healthz, proxy)
        ├── hermes dashboard 127.0.0.1:9119 (loopback only, reached through the wrapper)
        └── hermes gateway   messaging adapters; API server 0.0.0.0:8642 ← private port "api"
```

## Northflank deploy instructions

1. Create an [account on Northflank](https://app.northflank.com/signup).
2. Deploy the Hermes Agent stack from Northflank.
3. Click **Deploy stack** and wait for the build and deployment to finish.
4. Open the **hermes-secrets** secret group in the new project and copy `SETUP_PASSWORD`.
5. Visit `https://p01--hermes-agent--xxxx.code.run/setup` and sign in with that password.
6. Choose a provider, paste your API key, optionally add a chat channel, and click **Save & start**.
7. Visit `https://p01--hermes-agent--xxxx.code.run/` to chat, or message your bot.

To change the password, edit `SETUP_PASSWORD` in the secret group and restart the service. Changing it signs everyone out.

## Getting an LLM key

The quickest option is **[OpenRouter](https://openrouter.ai/keys)**: one key covers most models, and the model field can stay blank to use Hermes's default. `/setup` also supports Anthropic, OpenAI, Google AI Studio, DeepSeek, xAI, Z.AI/GLM, Kimi, NVIDIA NIM and Vercel AI Gateway.

OAuth logins (Nous Portal, ChatGPT/Codex), AWS Bedrock, Azure and custom OpenAI-compatible endpoints are configured on the dashboard's **Models** page. Pick **Skip** in `/setup`, then go there.

## Getting chat tokens

### Telegram bot token
1. Open Telegram and message **@BotFather**.
2. Run `/newbot` and follow the prompts.
3. BotFather gives you a token that looks like `123456789:AA...`. Paste it into `/setup`.
4. Optionally, message **@userinfobot** to get your numeric user ID and put it in **Allowed user IDs**.

### Discord bot token
1. Go to the Discord Developer Portal: https://discord.com/developers/applications
2. Click **New Application** and pick a name.
3. Open the **Bot** tab, copy the **Bot Token**, and turn on **Message Content Intent**.
4. Paste the token into `/setup`.
5. Invite the bot to your server: OAuth2 URL Generator, scopes `bot` and `applications.commands`, then choose permissions.

### Slack
Create a Slack app with **Socket Mode** enabled. Paste the bot token (`xoxb-…`) and the app-level token (`xapp-…`) into `/setup`.

Access is **deny by default**. Someone not on an allowlist who messages the bot gets a pairing code; approve it on the dashboard's **Pairing** page.

## Environment variables

The stack sets these in the `hermes-secrets` secret group:

| Variable | Default | Description |
|---|---|---|
| `SETUP_PASSWORD` | random (24-byte hex) | Login for `/setup` and the dashboard. Required: without it everything except `/healthz` returns 503. |
| `SETUP_SESSION_SECRET` | random | Signs login cookies so sessions survive restarts. Optional. |
| `API_SERVER_KEY` | random | Bearer key for the OpenAI-compatible API on port 8642 |
| `API_SERVER_HOST` | `0.0.0.0` | Lets other services in the project reach port 8642 |
| `PORT` | `8080` | Wrapper port (set in the image) |

Provider keys and channel tokens normally live in `/opt/data/.env`, written by `/setup` or the dashboard's Keys page. You can also add them as Northflank variables, but values in `/opt/data/.env` take precedence.

## Using the API server

Port `8642` speaks the OpenAI Chat Completions API. It is private by default; other services in the project reach it at `http://hermes-agent:8642/v1` (for example, Open WebUI). Each request needs `Authorization: Bearer <API_SERVER_KEY>`. To expose it publicly, make the `api` port public in the service's networking settings.

## Upgrading Hermes

1. Change `ARG HERMES_VERSION` in the `Dockerfile` (see the [tags](https://hub.docker.com/r/nousresearch/hermes-agent/tags)).
2. Commit; Northflank rebuilds and redeploys.

Before upgrading:
- Read the upstream release notes. An older image refuses a newer config schema, so downgrades can fail.
- Take a volume backup in Northflank (**Volumes → hermes-data → Backups**).

The dashboard's "Update Hermes" button does nothing in a container; the image is immutable.

## Local smoke test

```bash
docker build -t hermes-northflank .

docker run --rm -p 8080:8080 \
  -e SETUP_PASSWORD=test \
  -v hermes-data:/opt/data \
  hermes-northflank

# open http://localhost:8080/setup (password: test)
```

On macOS, use a named volume as above, not a bind mount: SQLite's WAL mode can corrupt databases on virtiofs bind mounts.

Wrapper tests (no Docker needed):

```bash
npm test
```

## Security notes

- The Hermes dashboard runs in loopback mode with no login of its own. The wrapper's `SETUP_PASSWORD` login is the only boundary. It refuses:
  - cross-origin POSTs and WebSocket upgrades,
  - and anything without a valid session cookie.
- The agent can run shell commands as the `hermes` user, the same user that can read the container's environment and `/opt/data/.env`. Anyone the agent will obey (people you've paired, anyone with dashboard access) should be treated as having full access to the container. Keep allowlists tight.
- Run one instance only. Two gateways must never share a data directory; the ReadWriteOnce volume enforces this.

## Credits

- [Hermes Agent](https://github.com/NousResearch/hermes-agent) by [Nous Research](https://nousresearch.com/)
- Structure modelled on the [OpenClaw Northflank template](https://github.com/northflank-examples/clawdbot-northflank-template)
