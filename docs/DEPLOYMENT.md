# Self-Hosting, Demo UI & Portal Webhook Sync

This guide covers running the bundled standalone demo server (`src/server.ts`), deploying to Render/Docker, and configuring the optional portal request & GitHub webhook sync endpoints.

## Running the Bundled Server Locally

```bash
npm install
npm run dev
```

Open http://localhost:8080 in two browser tabs to test the bundled PWA chat canvas.

### Environment Variables

| Variable | Description |
| --- | --- |
| `PORT` | HTTP port (default `8080`) |
| `MONGO_URI` | Optional MongoDB connection string (falls back to in-memory store when omitted) |
| `WS_SECRET` | Optional shared secret for Socket.io connections |
| `ALLOWED_ORIGINS` | Comma-separated list of permitted CORS origins |
| `GITHUB_WEBHOOK_SECRET` | HMAC-SHA256 secret for verifying `/api/github/webhook` |
| `PEACE2074_WEBHOOK_URL` | Optional webhook URL for forwarding Feathers message events |
| `PEACE2074_WEBHOOK_SECRET` | Optional HMAC secret for `PEACE2074_WEBHOOK_URL` |
| `LOG_LEVEL` | Pino log level (default `info`) |

## Docker

```bash
npm run docker:up
npm run docker:down
```

## GitHub Webhook Sync (`/api/github/webhook`)

The standalone server exposes `/api/portal-requests` (`POST`, `GET /:requestId`, `PATCH /:requestId`) and `POST /api/github/webhook` (verified via `GITHUB_WEBHOOK_SECRET` and `X-Hub-Signature-256`).

Supported GitHub event types:

- `issues` → `imported` by default, or `started` when a started-style label is present
- `pull_request` → `started`
- `repository_dispatch` → explicit `client_payload.status`

Include the request ID in either the issue/PR body (`Portal-Request-Id: <requestId>`) or a label (`portal-request:<requestId>`), and optional `Session-Code: <code>` / `session:<code>`.

### Built-in GitHub Actions Helper

`.github/workflows/portal-request-sync.yml` supports manual sync dispatch and automatic `repository_dispatch` normalization for `issues` and `pull_request` activity. Pick either direct webhook mode or workflow-assisted mode per repository to avoid duplicate updates.
