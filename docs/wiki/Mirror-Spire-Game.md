# Mirror Spire v2 Game

```mermaid
stateDiagram-v2
  [*] --> MorningDraw: "Load Hand (<100ms)"
  MorningDraw --> Dispatch: "VIP · Cal · Scroll · Sweep"
  Dispatch --> WaxSeal: "Combo Built (1x to 3x)"
  WaxSeal --> Recall: "Owner Click (SHA-256 Digest)"
  Recall --> Dispatch: "Undo (Z · 0 Sent)"
  Recall --> QuietSpire: "10s Complete · Inbox Zero"
  QuietSpire --> [*]
```

| Rank | XP | Mirror Charm Unlocked | Business Speedup |
|---|---|---|---|
| `Dawnlight` | `0` | **VIP Beacon** *(20% endowed)* | Pins priority humans into Hand #1 with sender history |
| `Lantern` | `200` | **Deep-Work Shield** | Guards focus blocks and drafts counter-slots |
| `Sunbeam` | `500` | **Drive Compass** | Surfaces top 3 matching Drive/OneDrive/iCloud files on `F` |
| `Prism` | `1,000` | **Prism Sieve** | Batches RFC 8058 newsletters for 1-click Deck Culls |
| `Aurora` | `1,600` | **Buffer Rune** | Enforces 15m buffers between meetings |
| `Radiant Spire` | `2,400` | **Sunlit Front Range Themes** | Custom themes + keyboard macro chords |

- **Autonomy First**: One-click **Hide Game HUD** and WCAG **Pause motion** stay always visible, with zero punishing streak loss.
