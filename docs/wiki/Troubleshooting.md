# Troubleshooting

```mermaid
flowchart LR
  SYM["Symptom Detected"] --> GATE{"Gate Type"}
  GATE -->|"Privacy / Dash"| LOC["Run privacy.test.ts + check-dashes.ts"]
  GATE -->|"Workspace Auth"| OAUTH["PKCE S256 / App Password / MPN Check"]
  GATE -->|"Wiki / Docs"| WIKI["Copy docs/wiki/*.md + _Sidebar.md -> *.wiki.git"]
```

| Symptom | Cause | Fix |
|---|---|---|
| `test/privacy.test.ts` fails on email regex | Tracked file holds an email outside `@*.example.{com,net,org}` | Replace with `@example.com` or `@example.org` fixture |
| `tools/check-dashes.ts` exits `1` | Em dash (`U+2014`) or spaced en dash (`U+2013`) in docs or code | Replace with commas, colons, or parentheses |
| Apple iCloud auth rejected | Using regular Apple ID password instead of 2FA App-Specific Password | Generate App-Specific Password at `appleid.apple.com` and store in OS Keyring |
| Google OAuth asks for CASA audit | Shared remote server requesting Gmail restricted scopes | Keep sync local-first on device or use BYO Google Workspace Internal client |
| Microsoft `AADSTS90094` admin consent | Multi-tenant Entra app missing MPN publisher verification | Complete Microsoft Partner Center MPN verification or grant tenant admin consent |
| Live wiki lags behind `docs/wiki/*.md` | Wiki remote updates are pushed separately from `main` PRs | Sync `docs/wiki/*.md` plus `_Sidebar.md` to `https://github.com/Colorado-Startups/assistwen.wiki.git` after merge |
