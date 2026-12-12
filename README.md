# Assistwen (`uh-SIST-wen`)

Open-source gamified Executive Assistant for Inbox Zero, Chrono Calendar scheduling, contacts, and Sealed Scroll Drive triage across **Google Workspace**, **Microsoft 365**, and **Apple iCloud**, paired with `$0` Cloudflare Edge `/mcp` and 13+ AI Desktop Apps. Apache-2.0.

```mermaid
flowchart LR
  AI["13+ AI Desktop Apps<br/>Antigravity · Gemini · OpenCode · Devin<br/>Goose · Zed · Claude · ChatGPT · Codex<br/>Copilot/M365 · Grok · LM Studio · AnythingLLM"] -->|"/mcp (Read + Propose)"| CF["Buyer's $0 Cloudflare Edge<br/>1 Worker + 1 SQLite Durable Object"]
  CF <-->|"/link HMAC WS"| APP["Assistwen Engine / Store App<br/>Mirror Spire v2 + Wax Seal + 10s Recall"]
  APP -->|"Only After Wax Seal Click"| WS["Google · Microsoft 365 · Apple iCloud"]
```

## Mirror Spire v2 Loop

| Arena | Business Outcome | Game Mechanic | Safety Rail |
|---|---|---|---|
| **Dispatch Desk** | Inbox Zero + fast replies | Sub-100ms 5-card intent hands (`R/E/S/D/U/C/F/Z`), Balatro clarity combos | VIP Smart Threshold + Wax Seal + 10s Recall |
| **Mirror of Time** | Calendar triage & time-blocking | Inline 3-Chip Slot Picker (`C`, `1/2/3`), spatial Chrono-Grid focus charters | 70% cap warning + explicit slot confirm |
| **Scroll Vault** | Drive / OneDrive / iCloud attachments | Drive Compass recent ranker (`F`), zero raw blobs in SQLite | External-recipient leak check + `> 3 MB` uploadSession |
| **Storm Boss Waves** | Backlog clearing without burnout | 5 phased waves (*Newsletter Swarm* to *VIP Summit*) + Tier A/B Deck Culls | Aligned Unsubscribe Gate + Quiet Spire exit |

## Code Area Map

| Area | Path | Purpose | Key Files |
|---|---|---|---|
| **Core Engine** | [`src/`](src/) | SQLite/FTS5 store, classifier, Chrono calendar, providers, Voice Gate, stdio MCP, RAM edge sync | [`src/store/`](src/store/schema.sql), [`src/classify/`](src/classify/sender.ts), [`src/mcp/`](src/mcp/server.ts), [`src/sync/edge-push.ts`](src/sync/edge-push.ts) |
| **Cloudflare Edge** | [`worker/src/`](worker/src/) | `$0` Cloudflare Worker router, `AssistwenSpire` SQLite DO, OAuth 2.1 + Streamable HTTP `/mcp` | [`worker/src/index.ts`](worker/src/index.ts), [`worker/src/do.ts`](worker/src/do.ts), [`worker/src/mcp.ts`](worker/src/mcp.ts), [`worker/src/auth.ts`](worker/src/auth.ts) |
| **Mirror Spire HUD** | [`game/src/`](game/src/) | Sunlit TypeScript UI compiled to [`game/public/`](game/public/) (`<15 KB` startup JS), Chrono Grid, Canvas Spire | [`game/src/app.ts`](game/src/app.ts), [`game/src/chrono.ts`](game/src/chrono.ts), [`game/src/spire-canvas.ts`](game/src/spire-canvas.ts), [`game/src/hud-modals.ts`](game/src/hud-modals.ts) |
| **CLI Binaries** | [`bin/`](bin/) | CLI entrypoints for buyer vault setup, IMAP/Edge sync, and stdio MCP | [`bin/assistwen-setup.ts`](bin/assistwen-setup.ts), [`bin/assistwen-sync.ts`](bin/assistwen-sync.ts), [`bin/assistwen-mcp.ts`](bin/assistwen-mcp.ts) |
| **Vault Starter** | [`templates/`](templates/) | Zero-mail GitHub Vault template (`product.lock`, `bump.yml`, `rules.json`, persona files) | [`templates/buyer-vault/README.md`](templates/buyer-vault/README.md) |
| **AI Client Bundle** | [`plugin/`](plugin/) | Portable AI Desktop App skill bundle, `server.json`, and connector configs for 13+ clients | [`plugin/README.md`](plugin/README.md), [`plugin/plugin.json`](plugin/plugin.json) |
| **Coaches & Docs** | [`coaches/`](coaches/), [`docs/wiki/`](docs/wiki/) | Email Responder & Legal Strategist coach frameworks and architecture wiki | [`coaches/email-responder.md`](coaches/email-responder.md), [`docs/wiki/Home.md`](docs/wiki/Home.md) |
| **Quality & Tests** | [`test/`](test/), [`tools/`](tools/), [`quality/`](quality/) | Node 26 unit/privacy/MCP tests, dash hygiene check, Quality Speed & Consumption config | [`test/privacy.test.ts`](test/privacy.test.ts), [`tools/check-dashes.ts`](tools/check-dashes.ts), [`quality/config.json`](quality/config.json) |

## Governance & Links

| Surface | Link |
|---|---|
| **Project Board** | [Board #14: Assistwen](https://github.com/orgs/Colorado-Startups/projects/14) |
| **Issues & Quick Fixes** | [Issues](https://github.com/Colorado-Startups/assistwen/issues) |
| **Visual Wiki** | [Wiki](https://github.com/Colorado-Startups/assistwen/wiki) ([`docs/wiki/Home.md`](docs/wiki/Home.md)) |
| **Next-Session Handoff** | [Next-Session Build and Dogfood Blueprint](docs/wiki/Next-Session-Build-and-Dogfood.md) (`v2.0.0` + `#53` shipped) |
| **Store Companion** | Private Mac & Microsoft Store Tauri 2 app in `Colorado-Startups/assistwen-pro` |
| **Security & Marks** | [`SECURITY.md`](SECURITY.md), [`THREAT-MODEL.md`](THREAT-MODEL.md), [`TRADEMARKS.md`](TRADEMARKS.md) |

## $0 Free Linux & macOS OSS Quickstart

Self-host Assistwen on Linux (`bash`/`zsh`) or macOS for `$0` using your own private GitHub Vault, Cloudflare Free Tier Worker + SQLite Durable Object, and any supported AI Desktop App over `/mcp`.

```mermaid
flowchart LR
  CLI["1. assistwen-setup<br/>Scaffolds Zero-Mail Vault"] --> GH["2. Private GitHub Vault<br/>product.lock + bump.yml + rules.json"]
  GH --> CF["3. wrangler deploy<br/>$0 Cloudflare Worker + SQLite DO"]
  CF --> AI["4. assistwen-connect<br/>OAuth 2.1 /mcp to AI Desktop"]
```

```bash
# 1. Install dependencies and build the CLI binaries
npm ci --ignore-scripts
npm run build

# 2. Scaffold your zero-mail buyer GitHub Vault (preview first with --dry-run)
node dist/bin/assistwen-setup.js --vault-dir ~/assistwen-vault --worker-url https://assistwen-spire.example.workers.dev

# 3. Deploy your $0 Cloudflare Worker + SQLite Durable Object
cp worker/wrangler.example.jsonc worker/wrangler.jsonc
npx wrangler secret put LINK_HMAC_SECRET --config worker/wrangler.jsonc
npx wrangler deploy --config worker/wrangler.jsonc

# 4. Connect your AI Desktop App over Remote /mcp
node dist/tools/connect-ai.js --client all --url https://assistwen-spire.example.workers.dev
```

## Developer Verification

```bash
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
node tools/check-dashes.ts
```
