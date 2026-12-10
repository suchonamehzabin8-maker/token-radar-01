# Status — Token Radar (token-radar-01)

- **Model:** radar-4-blended — log-space ridge with L1 reweighting (weight 0.75) blended
  geometrically with a category-median multiple model (weight 0.25); implied multiple
  clamped to [0.02, 2.0] × TVL. Fitted at runtime on the snapshot's 128 live-token
  protocols.
- **Board:** 198 pre-token protocols ranked by implied value (slug tiebreak); house
  watchlist covered 40/40. Rank 1: Sentora Curator (`sentora-curator`) at $111,820,198
  (0.041× TVL, band $36,718,358–$325,857,152). Rank 2: Steakhouse Financial $109,142,299.
  Rank 3: Veda $79,489,339. Median row: $5,748,187.
- **Validation (5-fold CV, folds by slug hash, both components refitted per fold):**
  median |log10| error **0.514067** (typical miss 3.2664×), within 2× 29.6875%, within 3×
  45.3125%. Global-median baseline: 0.69019 (within 3× 35.9375%). In-sample: 0.471999.
  Previous radar-2 entry: 0.662 on the same folds. Band percentiles (log10 predicted/actual):
  p25 -0.464507, p75 +0.483637. Global median multiple: 0.213803×.
- **Backtest:** of the 24 highest-TVL live-token protocols, 9 model values land within 2×
  of the actual market cap.
- **Farm plans:** 6 steps per row, 160–420 characters each (observed 282–377), category-aware
  with TVL-tiered capital, weekly cadence, second-chain steps naming the actual second
  chain, official-link quests/governance, and claim-safety last.
- **Dashboard:** dark static page (index.html + app.css + app.js, no network), board with
  filters/sort/hash state (`#detail=<slug>`, `#cat=RWA&watch=1`), detail view with driver
  bars and band, methodology with calibration + validation tables, live-token backtest,
  scenario calculator. Screenshots: 3 JPEGs at 1280×900 (board, detail, filtered).

## Run commands

```bash
node main.ts
MAKEFUN_INPUT_DIR=<kit>/input MAKEFUN_OUTPUT_DIR=/tmp/tr4-out node main.ts
node main.ts --input <snapshot.json|dir> --output <dir>
```

Outputs: `board.json`, `data.js`, `dashboard/`, `screenshots/`, `dossier.json` in the
output directory. Deterministic: two runs on the same snapshot are byte-identical.
