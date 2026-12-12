# Assistwen Wiki (`Colorado-Startups/assistwen`)

Visual guide to **Assistwen** (`uh-SIST-wen`, `Assistant` + `Arwen`), the open-source (`Apache-2.0`, `$0` Linux & macOS OSS) executive assistant engine for **Mirror Spire v2** Inbox Zero, Chrono Calendar scheduling, VIP contacts, and Drive + iWork Scroll triage on `$0` Cloudflare Edge.

```mermaid
flowchart LR
  AI["13+ AI Desktop Apps<br/>(OAuth 2.1 + PKCE S256)"] -->|"/mcp (read + propose)"| CF["Buyer's $0 Cloudflare Worker<br/>AssistwenSpire SQLite DO (15m Cron)"]
  VAULT["Private Buyer GitHub Vault<br/>product.lock + style.md + initiatives.md"] -->|"bump.yml"| CF
  CF <-->|"/link HMAC"| APP["Assistwen CLI (`assistwen-setup` / `assistwen-sync`)<br/>or Store App"]
  APP -->|"Wax Seal + 10s Recall"| WS["Google · Microsoft 365 · Apple iCloud + iWork"]
```

## Shipped Highlights (`v2.0.0`)

| Surface | State | Verification |
|---|---|---|
| **Mirror Spire v2 HUD** | Live (`13,755 B` startup JS `< 15,360 B`) | Lighthouse `100 / 100 / 100 / 100` (Accessibility, Best Practices, SEO, Agentic Browsing), zero `innerHTML` |
| **13+ AI Desktop Surfaces** | Live (`tools/connect-ai.ts`, `server.json`, `plugin/SKILL.md`) | OAuth 2.1 `/authorize` 302 + DCR + symmetric `assistwen:read` / `assistwen:propose` + fail-closed owner guard |
| **Edge-Native Sync & Storage** | Live (`worker/src/{do,index}.ts`, `15m` Cron) | Google + M365 sync, RAM-only Apple `--mode cloudflare-only` (`0 B` local SQLite DB), `16 KB` cap, `90d` compaction |
| **Buyer GitHub Vault** | Live (`templates/buyer-vault/`, `assistwen-setup`) | Automated upstream lock PRs (`bump.yml`), `STYLE.md` + `initiatives.md` persona config |

## Wiki Map

| Page | Covers |
|---|---|
| [Architecture](Architecture.md) | OSS/Store/Personal Vault boundaries, SQLite DO seam, read+propose & owner-only invariants |
| [Mirror Spire Game](Mirror-Spire-Game.md) | 5-Card Intent Hands, Balatro combos, 3 Jokers, lazy Chrono-Grid, VIP Contacts, Style & Prune Quest, Scrolls |
| [Workspace Connectors](Workspace-Connectors.md) | Google Workspace PKCE, M365 Graph delta, Apple iCloud CalDAV/CardDAV & iWork `.pages/.numbers/.key` |
| [Cloudflare and MCP](Cloudflare-and-MCP.md) | `$0` Free Workers + 1 SQLite Durable Object, 15m Cron, Streamable HTTP `/mcp` & `server.json` |
| [AI Desktop Setup](AI-Desktop-Setup.md) | All 13+ AI Desktop Apps (`connect-ai.ts` + OpenAI Codex / Grok Build TOML + M365) |
| [Ecosystem Alignment](Ecosystem-Alignment.md) | 100% TypeScript consolidation, `v2.0.0` Free Linux OSS release, [Board #14](https://github.com/orgs/Colorado-Startups/projects/14) |
| [Next-Session Build & Dogfood](Next-Session-Build-and-Dogfood.md) | Shipped `v2.0.0` + PR `#53` record & `[1/1]` npm / MCP Directory handoff |
| [Troubleshooting](Troubleshooting.md) | Dash checks, privacy gate, CASA exemption, sandbox compose, and board/issue flow |
