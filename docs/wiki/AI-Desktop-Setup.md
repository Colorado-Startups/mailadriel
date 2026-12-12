# AI Desktop Setup (13+ Supported Clients)

```mermaid
flowchart LR
  U["Owner"] --> OSS["OSS CLI: assistwen-mcp / connect-ai<br/>Atomic 0600 + .bak + Symlink Refusal"]
  U --> PRO["Store App: NSSavePanel ZIP<br/>+ Remote /mcp URL + goose://"]
  OSS --> CLIENTS["13+ AI Desktop Apps"]
  PRO --> CLIENTS
```

| Client ID | App Name | OSS Local Config Target | Store App Mode |
|---|---|---|---|
| `antigravity` | **Antigravity** | `~/.gemini/config/mcp_config.json` | Remote `/mcp` URL + ZIP |
| `gemini` | **Gemini CLI / Desktop** | `~/.gemini/settings.json` | Remote `/mcp` URL + ZIP |
| `opencode` | **OpenCode Desktop** | `~/.config/opencode/opencode.json` | Remote `/mcp` URL + ZIP |
| `devin` | **Devin Desktop** | `~/.config/devin/mcp.json` | Remote `/mcp` URL + ZIP |
| `goose` | **Goose Desktop** | `~/.config/goose/config.yaml` | `goose://` link + ZIP |
| `zed` | **Zed Desktop** | `~/.config/zed/settings.json` | JSONC ZIP |
| `claude` | **Claude Desktop / Cowork** | `claude_desktop_config.json` | Custom connector + ZIP |
| `chatgpt` | **ChatGPT Desktop** | `~/.codex/config.toml` | Remote `/mcp` URL + TOML ZIP |
| `codex` | **OpenAI Codex CLI** | `~/.codex/config.toml` | TOML ZIP |
| `copilot` | **VS Code / M365 Copilot** | `.vscode/mcp.json` | ZIP + M365 manifest |
| `grok` | **xAI Grok Build** | `~/.grok/config.toml` | TOML ZIP |
| `lmstudio` | **LM Studio** | `~/.lmstudio/mcp.json` | JSON ZIP |
| `anythingllm` | **AnythingLLM** | `anythingllm_mcp_servers.json` | JSON ZIP |

- All clients pair over HTTPS `/mcp` with OAuth 2.1 PKCE `S256` (`server.json` + `plugin/SKILL.md`). China-hosted endpoints (`.cn`) and private/loopback SSRF targets are rejected.
