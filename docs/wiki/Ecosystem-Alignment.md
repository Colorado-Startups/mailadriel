# Assistwen Ecosystem Alignment (`v2.0.0` Shipped)

> Visual alignment summary for [`Colorado-Startups/assistwen`](https://github.com/Colorado-Startups/assistwen) ([Release `v2.0.0`](https://github.com/Colorado-Startups/assistwen/releases/tag/v2.0.0) | [Project Board #14](https://github.com/orgs/Colorado-Startups/projects/14)).

```mermaid
%%{init: {"theme":"base","themeVariables":{"primaryColor":"#EBF5FE","primaryTextColor":"#001970","primaryBorderColor":"#001970","lineColor":"#001970","textColor":"#001970"}}}%%
flowchart LR
  AI["13+ AI Desktop Apps<br/>SKILL.md + io.github.Colorado-Startups/assistwen"] <--> GH["Buyer GitHub Vault<br/>product.lock + bump.yml"]
  GH <--> CF["Cloudflare Room & /mcp<br/>$0 Free Workers · v2.0.0 Apache-2.0 OSS"]
```

## Language & Packaging Status (`2026-12-12`)

| Metric | Shipped State |
|---|---|
| **Codebase Stack** | `100% TypeScript` (strict `ES2023`, Node 24+ native `.ts` + compiled `dist/` bins & `game/public/*.js`), HTML & CSS |
| **OSS Distribution** | `v2.0.0` public `Apache-2.0` free self-install for Linux & macOS (`assistwen-mcp`, `assistwen-setup`, `assistwen-sync`) |
| **MCP Registry Identity** | Root `server.json` (`2025-12-11` schema, `mcpName: io.github.Colorado-Startups/assistwen`, `npm` + Streamable HTTP) |
| **AI Policy** | OpenAI (`ChatGPT`/`Codex`) and xAI (`Grok Build`) supported via TOML; China-hosted model/endpoint ban enforced |

## 13+ Supported AI Surfaces

| # | Surface | Config Target |
|---:|---|---|
| `1` | Antigravity Desktop | `~/.gemini/config/mcp_config.json` |
| `2` | Gemini CLI / Desktop | `~/.gemini/settings.json` |
| `3` | OpenCode Desktop | `~/.config/opencode/opencode.json` |
| `4` | Devin Desktop | `~/.config/devin/mcp.json` |
| `5` | Goose Desktop | `~/.config/goose/config.yaml` |
| `6` | Zed Desktop | `~/.config/zed/settings.json` |
| `7` | Claude Desktop / Cowork | `claude_desktop_config.json` |
| `8` | ChatGPT Desktop (Local Codex Host) | `~/.codex/config.toml` + hosted Developer Mode |
| `9` | OpenAI Codex CLI | `~/.codex/config.toml` |
| `10` | VS Code / M365 Copilot | `.vscode/mcp.json` + Copilot manifest |
| `11` | xAI Grok Build | `~/.grok/config.toml` |
| `12` | LM Studio | `~/.lmstudio/mcp.json` |
| `13` | AnythingLLM | `anythingllm_mcp_servers.json` |
