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
| `Dawnlight` | `0` | **Dawn Shield** | Absorbs one combo break on recall |
| `Lantern` | `300` | **VIP Beacon** | `+10` Clarity on swift VIP reply |
| `Silverglass` | `700` | **Chrono Glass** | Highlights top 3 focus-safe slots |
| `Starlight` | `1,200` | **Scroll Binder** | Ranks recent Drive / iWork scrolls first |
| `Suncrest` | `1,800` | **Sweep Lantern** | `+15` Clarity on verified Tier A/B cull |
| `Radiant Spire` | `2,400` | **Radiant Spire** + **Voice Mirror** | `3.0x` multiplier on clean 5-card hand; `+12` Clarity on unedited voice-aligned reply |

- **Autonomy First**: One-click **Hide Game HUD** and WCAG **Pause motion** stay always visible, with zero punishing streak loss.
