# Architecture

```mermaid
flowchart LR
  subgraph OSS["Colorado-Startups/assistwen (Apache-2.0 · $0 Linux/macOS OSS)"]
    S["src/store/ (Schema v3 Sql + FTS5)"]
    P["src/providers/ (Google · M365 · Apple iCloud)"]
    C["src/calendar/ & src/attachments/ (iWork Scrolls)"]
    G["src/game/ (Mirror Spire v2)"]
    W["worker/ ($0 DO + 15m Cron + /mcp)"]
    H["game/public/ (Sunlit HUD 13,755 B)"]
  end
  subgraph PRO["Colorado-Startups/assistwen-pro (Store App)"]
    T["Tauri 2 Mac + Windows App (4-File Thin Rust)"]
    Q["Sample Spire + 6-Quest Setup + Wax Seal"]
  end
  OSS -->|"pkg/assistwen.pin.json"| PRO
```

| Layer | Design Rule | Verified By |
|---|---|---|
| **Portable SQL** | Single Schema v3 `Sql` seam (`contacts`, `persona_profile`, `messages` FTS5) runs on `node:sqlite` or Durable Object SQLite | `test/store.test.ts` |
| **Plain-Text & Size Bounds** | SQLite omits HTML bodies and raw attachment bytes (`16 KB` body cap, `90d` `UPDATE` compaction) | `test/privacy.test.ts` |
| **Zero Silent Deletes** | Append-only audit log; zero `DELETE FROM messages` paths | `test/privacy.test.ts` |
| **Owner-Only Settings** | OAuth `ast_` tokens stay read+propose; `POST /api/{persona,contacts,sync-now,jokers,rest-day}` require static owner `MCP_BEARER_TOKEN` | `worker/test/worker.test.ts` |
