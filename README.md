# Hermes Agent Northflank Template

Packages **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** by Nous Research for Northflank: the official `nousresearch/hermes-agent` image plus a small Node wrapper. The wrapper puts the Hermes dashboard behind a password, offers an optional quick-setup page, and keeps Hermes running.

## How it works

- `Dockerfile` builds on `nousresearch/hermes-agent` (pinned with `ARG HERMES_VERSION`) and makes the wrapper the container's command. The image's entrypoint does its root bootstrap (volume ownership, first-boot config), then runs the wrapper as the `hermes` user.
- The wrapper (`src/`, Node built-ins only) starts `hermes dashboard` and `hermes gateway run` and restarts them if they exit. The image's own supervisor, s6, needs PID 1, which on Northflank is the platform's env-injector.
- The wrapper listens on `$PORT` (8080):
  - `/healthz` is public, for health checks.
  - `/login` takes `SETUP_PASSWORD` and sets a session cookie. After signing in, users choose **Quick setup** or **Open dashboard**. Quick setup is the default until it has been saved once.
  - `/setup` is the optional quick setup. It sets a model provider, API key and model, plus a Telegram, Discord or Slack bot, using `hermes config set`, then restarts the gateway. It also shows status and logs, and links back to the dashboard.
  - Everything else needs the session and is proxied, including WebSockets, to the dashboard on `127.0.0.1:9119`.
- When the dashboard restarts the gateway, the gateway exits and the wrapper starts it again.

```
container
└── node src/server.js     0.0.0.0:8080    login, /setup, /healthz, proxy
    ├── hermes dashboard   127.0.0.1:9119  reached only through the wrapper
    └── hermes gateway     messaging adapters; OpenAI-compatible API on 8642
```

| Path | Purpose |
|---|---|
| `src/server.js` | Entry point: login, `/healthz`, `/setup` API, HTTP/WebSocket proxy, starts Hermes |
| `src/supervisor.js` | Restarts a child process with backoff and prefixes its output |
| `src/auth.js` | Session cookies, same-origin checks, login rate limiting |
| `src/setup.js` | Maps quick-setup fields to `hermes config set` commands |
| `src/pages.js`, `src/setup-app.js` | Login, quick-setup and status pages |
| `scripts/bump-hermes-version.mjs` | Updates `HERMES_VERSION` to the latest stable image |
| `scripts/smoke-test.sh` | Builds the image and boots it the way Northflank runs it |
| `.github/workflows/` | CI and the weekly version bump |
| `test/` | Wrapper unit and end-to-end tests |

## Running on Northflank

A service running this image needs:

- **`SETUP_PASSWORD`** set. Without it, everything except `/healthz` returns 503.
- **A volume mounted at `/opt/data`.** All Hermes state lives there: config, `.env` with API keys, sessions, memories and skills.
- **Port 8080 public**, with the health check on `/healthz`.
- **One instance only.** Two gateways must never share a data directory.

Then open the service URL and sign in with `SETUP_PASSWORD`. Choose **Quick setup** for the guided path, or **Open dashboard** to configure Hermes there (Models, Keys, Channels). For providers and chat platforms, see the [Hermes docs](https://hermes-agent.nousresearch.com/docs/).

## Environment variables

Read by the wrapper:

| Variable | Default | Description |
|---|---|---|
| `SETUP_PASSWORD` | (required) | Login for the dashboard and `/setup`. Changing it signs everyone out. |
| `SETUP_SESSION_SECRET` | empty | Extra key for signing session cookies. Changing it signs everyone out. |
| `PORT` | `8080` | Port the wrapper listens on |
| `HERMES_DASHBOARD_PORT` | `9119` | Loopback port for the dashboard |

Hermes reads its own settings (provider keys, channel tokens, `API_SERVER_*`) from `/opt/data/.env` and from the environment; values in `/opt/data/.env` take precedence. Quick setup and the dashboard's Keys page both write to that file. The gateway's OpenAI-compatible API listens on port 8642, which the Dockerfile exposes. It binds `127.0.0.1` unless `API_SERVER_HOST` is set, and requires `API_SERVER_KEY` as a bearer token. The image generates that key into `/opt/data/.env` if you don't provide one.

## Upgrading Hermes

- **Bump Hermes version** (`.github/workflows/bump-hermes-version.yml`) runs weekly (Mondays). When Docker Hub's `stable` tag points to a newer `vX.Y.Z`, it updates `HERMES_VERSION`, runs the unit tests and the smoke test, and opens or updates a PR with the result. A failing smoke test is flagged in the PR title. Run it manually with the `version` input to pin a specific tag.
- **CI** (`.github/workflows/ci.yml`) runs lint, unit tests and the smoke test on every push to `main` and every PR.

The smoke test runs the container with `docker run --init`, so the entrypoint isn't PID 1, as on Northflank. It checks that login works, the dashboard is reachable through the proxy, and neither Hermes process is crash-looping.

Before merging a bump, read the upstream release notes and back up the volume. An older image refuses a newer config schema, so rolling back can fail.

## Local development

```bash
docker build -t hermes-northflank .
docker run --rm --init -p 8080:8080 -e SETUP_PASSWORD=test -v hermes-data:/opt/data hermes-northflank
# open http://localhost:8080 (password: test)
```

On macOS, use a named volume as above, not a bind mount: SQLite's WAL mode can corrupt databases on virtiofs bind mounts.

```bash
npm test                         # wrapper unit + end-to-end tests (no Docker needed)
scripts/smoke-test.sh [vX.Y.Z]   # build the image and boot it like Northflank does
```

## Security notes

- The dashboard has no login of its own; the wrapper's `SETUP_PASSWORD` login is the only boundary. It refuses requests without a valid session cookie, and cross-origin POSTs and WebSocket upgrades.
- The agent can run shell commands as the `hermes` user, which can read the container's environment and `/opt/data/.env`. Treat anyone the agent will obey (paired chat users, anyone with dashboard access) as having full access to the container.

## Credits

- [Hermes Agent](https://github.com/NousResearch/hermes-agent) by [Nous Research](https://nousresearch.com/)
- Structure modelled on the [OpenClaw Northflank template](https://github.com/northflank-examples/clawdbot-northflank-template)
