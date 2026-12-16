# KickoffAI

Internal AI chat backend for Kickoff Africa — a private, org-only Claude-powered assistant.

## Overview

KickoffAI gives every Kickoff Africa team member access to Claude-powered chat within a governed, auditable system. Org members authenticate via magic link, consume AI within a metered time window, and can request extensions from admins. All conversations and usage are tracked and visible to administrators.

## Features

- **Magic link auth** — no passwords; login links sent to org email, expire in 15 minutes and are single-use
- **JWT sessions** — stateless auth with jti-based revocation on logout
- **Open chat (faan branch)** — conversation and message endpoints need no login or Bearer token; unauthenticated callers share a guest user (`guest@public.local`), and a valid JWT is still honoured. Token limits are not enforced (usage is still tracked)
- **Extension requests** — users request +50k, +100k, or +150k bonus tokens; admins approve or deny
- **Model routing** — text messages go to the configured moderate model, image attachments route to the vision model
- **Live flight fares** — asks for missing trip details, then searches Wakanow in Chromium and summarizes current result cards with a results link
- **Full conversation history** — all messages stored with model used and token count
- **Admin panel** — full visibility into users, conversations, usage stats, and extension requests
- **Structured logging** — pino with pretty-printing in development, JSON in production
- **OpenAPI docs** — interactive Swagger UI served at `/docs`

## Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Node.js + TypeScript |
| Framework | Express 5 |
| Database | PostgreSQL |
| AI | Claude — chat and images; Ollama or llama.cpp — knowledge-base embeddings |
| Auth | JWT (`jsonwebtoken`) + magic links |
| Logging | pino + pino-http |
| Docs | swagger-jsdoc + swagger-ui-express |

## Getting Started

### Prerequisites

- Node.js 20+
- PostgreSQL 14+
- An Anthropic API key (for Claude chat and image support), and an Ollama or llama.cpp embedding server reachable over HTTP
- SMTP credentials (or `NODE_ENV=development` to log magic links to console)

### Installation

```bash
git clone <repo-url>
cd kickoff-ai
npm install
npm run browser:install
```

The browser install is required for Wakanow live fare searches. Run it in the application build environment so the matching Chromium binary is present at runtime. Wakanow may occasionally block automated browser sessions; in that case FAAN Assist reports that live results could not be retrieved rather than guessing.

### Coolify Docker deployment

The repository Dockerfile installs the Chromium revision required by the exact Playwright version in `package-lock.json`, along with its Linux libraries. In Coolify, select the Dockerfile build pack, set the Dockerfile path to `/Dockerfile`, and expose port `3000`. Redeploy after changing the Dockerfile or flight-search code.

This makes Node.js, Playwright, and Chromium consistent between deployments. It cannot guarantee that an external flight site will return the same response from Coolify: the provider may reject or rate-limit requests based on the server's egress IP or network.

### Configuration

```bash
cp .env.example .env
```

Edit `.env`:

```env
PORT=3000
DATABASE_URL=postgresql://user:password@localhost:5432/kickoffai
JWT_SECRET=your-32-char-secret
JWT_EXPIRY=24h
MAGIC_LINK_EXPIRY_MINUTES=15
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=your-email@example.com
SMTP_PASS=your-password
SMTP_FROM=noreply@kickoff.africa
APP_URL=http://localhost:3000
ADMIN_EMAIL=work@kickoff.africa
ANTHROPIC_API_KEY=your-anthropic-api-key
CLAUDE_MODERATE_MODEL=claude-sonnet-5-5
CLAUDE_SIMPLE_MODEL=claude-haiku-5-5
CLAUDE_COMPLEX_MODEL=claude-opus-5-5
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_VISION_MODEL=gemma3:4b
OLLAMA_EMBED_MODEL=nomic-embed-text
```

### Database Setup

```bash
npm run migrate
```

This runs all pending migrations idempotently. Safe to run multiple times.

### Development

```bash
npm run dev
```

Server starts on `http://localhost:3000`. In development mode:
- Magic links are logged to the console instead of sent via email
- Logs are pretty-printed with colors

### Production

```bash
npm run build
npm run start
```

Logs output as newline-delimited JSON. Use `LOG_LEVEL` to control verbosity (default: `info`).

## API Reference

Interactive docs available at `http://localhost:3000/docs` when the server is running.

### Auth

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/auth/request-magic-link` | — | Send magic link to email |
| `GET` | `/auth/verify?token=...` | — | Verify token, receive JWT |
| `GET` | `/auth/me` | JWT | Current user profile |
| `POST` | `/auth/logout` | JWT | Revoke session |

### Access

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/access/status` | JWT | Remaining token budget in current window |

### Extension Requests

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/extensions/request` | JWT | Request +50k/+100k/+150k tokens |
| `GET` | `/extensions/pending` | Admin | List pending requests |
| `POST` | `/extensions/:id/approve` | Admin | Approve and grant time |
| `POST` | `/extensions/:id/deny` | Admin | Deny request |

### Conversations

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/conversations` | — (optional JWT) | Create conversation |
| `GET` | `/conversations` | — (optional JWT) | List your conversations |
| `GET` | `/conversations/:id` | — (optional JWT) | Get conversation + messages |
| `POST` | `/conversations/messages` | — | Send message in a new, auto-created conversation (ID returned in `X-Conversation-Id`) |
| `POST` | `/conversations/:id/messages` | — (optional JWT) | Send message, receive Ollama response |

### Admin

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/admin/users` | Admin | All users with usage stats |
| `GET` | `/admin/users/:userId/conversations` | Admin | All conversations for any user |
| `GET` | `/admin/conversations/:id/messages` | Admin | Any conversation + full history |
| `GET` | `/admin/extensions` | Admin | All extension requests (`?status=pending\|approved\|denied`) |
| `PATCH` | `/admin/users/:userId/promote` | Admin | Promote user to admin |

## Model Routing

Every text message goes straight to the configured Claude moderate model — there's no per-message classification step. Image attachments are sent to Claude in the Anthropic Messages API format. Embeddings for the knowledge base run through either Ollama or llama.cpp.

| Use | Model | Where it runs |
|-----|-------|----------------|
| Chat messages | `CLAUDE_MODERATE_MODEL` | Claude |
| Conversation title generation | `CLAUDE_SIMPLE_MODEL` | Claude |
| Image attachments (disabled) | `OLLAMA_VISION_MODEL` | Self-hosted |
| Embeddings | `OLLAMA_EMBED_MODEL` | Self-hosted |

Cloud model names default to `gpt-oss:120b-cloud`; the self-hosted vision/embed models default to `gemma3:4b` / `nomic-embed-text`.

## Admin Bootstrap

The account specified in `ADMIN_EMAIL` is automatically seeded as an admin user on every server startup (idempotent). Additional admins can be promoted via `PATCH /admin/users/:userId/promote`.

## Project Structure

```
src/
├── config/
│   ├── database.ts      # pg Pool + query helper
│   ├── env.ts           # Typed env config with validation
│   ├── logger.ts        # pino logger instance
│   └── swagger.ts       # OpenAPI spec + swagger-jsdoc config
├── db/
│   ├── migrate.ts       # Idempotent migration runner
│   ├── seed.ts          # Admin user seed
│   └── migrations/
│       ├── 001_initial_schema.sql
│       └── 002_add_extension_seconds.sql
├── middleware/
│   ├── authenticate.ts  # JWT verification + requireAdmin
│   └── checkAccess.ts   # Reports access-window usage in headers (no longer blocks)
├── routes/
│   ├── access.ts        # GET /access/status
│   ├── admin.ts         # /admin/* (admin-only)
│   ├── auth.ts          # /auth/*
│   ├── conversations.ts # /conversations (CRUD)
│   ├── extensions.ts    # /extensions/*
│   └── messages.ts      # POST /conversations/:id/messages
├── services/
│   ├── access.ts        # Access window logic (get/create/addUsage/extend)
│   ├── llamacpp.ts      # llama.cpp backend (LLM_BACKEND=llamacpp)
│   ├── claude.ts        # Anthropic Claude chat, titles, and image attachments
│   ├── ollama.ts        # Ollama embedding backend
│   ├── email.ts         # nodemailer magic link delivery
│   └── token.ts         # Magic token generation + JWT sign/verify
└── index.ts             # App bootstrap, router mounting, server start
```

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3000` | HTTP server port |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string |
| `JWT_SECRET` | Yes | — | Secret for JWT signing (min 32 chars recommended) |
| `JWT_EXPIRY` | No | `24h` | JWT lifetime (`15m`, `24h`, `7d`, etc.) |
| `MAGIC_LINK_EXPIRY_MINUTES` | No | `15` | Magic link TTL in minutes |
| `SMTP_HOST` | No | — | SMTP server hostname |
| `SMTP_PORT` | No | `587` | SMTP server port |
| `SMTP_USER` | No | — | SMTP username |
| `SMTP_PASS` | No | — | SMTP password |
| `SMTP_FROM` | No | `noreply@kickoff.africa` | Sender address |
| `APP_URL` | No | `http://localhost:3000` | Public URL (used in magic link emails) |
| `ADMIN_EMAIL` | Yes | — | Email address seeded as admin on startup |
| `ANTHROPIC_API_KEY` | Yes | — | Anthropic API key used for Claude chat |
| `CLAUDE_SIMPLE_MODEL` | No | `claude-haiku-5-5` | Claude model used for conversation titles |
| `CLAUDE_MODERATE_MODEL` | No | `claude-sonnet-5-5` | Claude model used for normal chat |
| `CLAUDE_COMPLEX_MODEL` | No | `claude-opus-5-5` | Claude model used for complex/image routing |
| `LLM_BACKEND` | No | `ollama` | Embedding backend: `ollama` or `llamacpp` |
| `LLAMACPP_BASE_URL` | No | `http://localhost:8080` | Legacy llama-server chat endpoint; Claude is now used for chat |
| `LLAMACPP_EMBED_BASE_URL` | No | `http://localhost:8081` | llama-server started with `--embeddings` for the knowledge base |
| `LLAMACPP_VISION_BASE_URL` | No | `LLAMACPP_BASE_URL` | Reserved legacy llama-server vision endpoint |
| `LLAMACPP_API_KEY` | No | — | Only if llama-server runs with `--api-key` |
| `OLLAMA_BASE_URL` | No | `http://203.161.52.27:11434` | Self-hosted Ollama server URL (embeddings) |
| `OLLAMA_EMBED_MODEL` | No | `nomic-embed-text` | Self-hosted embedding model for the knowledge base and web search cache |
| `LOG_LEVEL` | No | `info` | pino log level (`trace`, `debug`, `info`, `warn`, `error`, `fatal`) |
| `NODE_ENV` | No | — | Set to `production` to enable JSON logs and SMTP delivery |


## Fully self-hosted with llama.cpp

Set `LLM_BACKEND=llamacpp` to run embeddings on `llama-server` (llama.cpp). Claude still handles chat and does not run locally.

```bash
# chat model (4-bit GGUF; -c caps the context, -t = physical CPU cores)
llama-server -m qwen2.5-3b-instruct-q4_k_m.gguf --host 0.0.0.0 --port 8080 -c 4096 -t 4

# embeddings (a separate process)
llama-server -m nomic-embed-text-v1.5.Q8_0.gguf --embeddings --port 8081 -c 2048 -b 1024 -ub 1024
```

A ready-made compose file that runs both servers and downloads the models on first start is in [deploy/llamacpp/docker-compose.yml](deploy/llamacpp/docker-compose.yml).

Then set `LLAMACPP_BASE_URL` and `LLAMACPP_EMBED_BASE_URL`. The `OLLAMA_*_MODEL` names are only labels in this mode; the loaded GGUF decides the model. After switching backends, re-run `npm run seed:kb` — embeddings from a different server aren't guaranteed to match the old ones.
