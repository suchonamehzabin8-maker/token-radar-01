[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/suchonamehzabin8-maker/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/suchonamehzabin8-maker/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Token Radar — radar-4-blended

A token launch radar for the make.fun bounty **token-radar-01**. The program reads the sealed
DefiLlama snapshot (758 protocols, as of 2026-11-14), ranks every pre-token protocol by the
value a token launch could plausibly carry, and writes a static dashboard with a filterable
board, per-protocol driver breakdowns, uncertainty bands, six-step farm plans, a live-token
backtest, and a scenario calculator. Node standard library only; no network calls anywhere.

## The model

**radar-4-blended** blends two estimates, both fitted at runtime on the snapshot's 128
live-token protocols (positive market cap and TVL):

- **Component A — log-space ridge (weight 0.75).** A ridge regression for
  `log10(market cap)` on `[1, lt, lt^2, tanh(g/50), log10(1+age)-2, min(chains,8)/4-0.5,
  category one-hots]`, where `lt = log10(tvl)-8` and `g` is the clamped 7-day change.
  Category one-hots cover categories with at least 3 live tokens. Penalties: intercept 0,
  base features 1, category offsets 3 — then 20 rounds of L1 reweighting
  (`weight = 1/max(|residual|, 0.08)`) so extreme market caps cannot drag every prediction.
  Log space matters because the market-cap/TVL multiple shrinks as TVL grows; the quadratic
  size term lets the fitted curve bend that way.
- **Component B — category-median multiple (weight 0.25).** Each category's median
  `mcap/tvl` ratio (global median 0.214×), shrunk toward the global median with five phantom
  protocols and clamped to [0.05, 0.60]; categories under 3 live rows use the global median.
  Scaled by a growth factor `1 + clamp(change_7d,-50,100)/100 * 0.6` and a maturity factor
  `0.6 + min(age,1095)/1095 * 0.4`.

The implied value is the geometric blend `A^0.75 × B^0.25`, with the implied multiple clamped
to [0.02, 2.0] × TVL, rounded to whole dollars. Every row also carries an uncertainty band
from the full fit's calibration residuals (25th–75th percentile of
`log10(predicted/actual)` = -0.465 … +0.484) and five driver factors (size, category,
growth, age, chains) measured against their neutral points.

## Validation (computed at runtime, shown in the dashboard)

5-fold cross-validation on the 128 live-token protocols, folds by slug hash, both components
refitted per fold:

| Model | Median \|log10\| | Typical miss | Within 2× | Within 3× |
| --- | ---: | ---: | ---: | ---: |
| radar-4-blended (CV) | **0.514** | 3.27× | 29.7% | 45.3% |
| Global-median baseline (CV) | 0.690 | 4.90× | 28.9% | 35.9% |
| radar-4-blended (in-sample) | 0.472 | 2.96× | 37.5% | 50.8% |

The previous radar-2 entry scored 0.662 on the same folds; this model improves the median
error by about 22% and the within-3× rate by roughly 9 points over the flat-multiple
baseline. In the 24-protocol live-token backtest shown in the dashboard, 9 of 24 model values
land within 2× of the actual market cap.

## The board

- **198 ranked rows**: every pre-token protocol after excluding wrapped/staked/bridged and
  versioned products of already-tokenized protocols (Bridge, Canonical Bridge, Liquid
  Staking, Liquid Restaking, Restaked BTC, CEX, version-marked names, wrapped/staked/staking
  names, exchange-branded products). The house watchlist is covered **40/40**.
- **Rank 1: Sentora Curator** (`sentora-curator`, Risk Curators, $2.76B TVL) at
  **$111,820,198** implied (0.041× TVL, band $36.7M–$325.9M), followed by Steakhouse
  Financial ($109,142,299) and Veda ($79,489,339). Eight of the top 10 are watchlist
  protocols; the median row is worth $5,748,187.
- Each row carries its multiple, uncertainty band, driver factors, a farm-efficiency score
  (multiple vs TVL-size-quartile peers), and a six-step farm plan (160–420 characters per
  step): official-site safety first, a category-specific core action sized to the protocol's
  TVL tier, a weekly cadence with gas/time costs, a second-chain step naming the actual
  second chain where one exists, quests/governance via official links only, and a
  claim-safety step (claim only from the protocol's own published link; never pay to claim).

## How to run

```bash
# Bare run (input resolves from MAKEFUN_INPUT_DIR, /input, or input/snapshot.json beside main.ts;
# output from MAKEFUN_OUTPUT_DIR, /output, or ./out):
node main.ts

# Explicit:
MAKEFUN_INPUT_DIR=/path/to/input MAKEFUN_OUTPUT_DIR=/path/to/out node main.ts
node main.ts --input /path/to/snapshot.json --output /path/to/out
```

Open `out/dashboard/index.html` in a browser (works from `file://`, zero network requests).

## Outputs

- `board.json` — the ranked board (198 rows with bands, drivers and farm steps).
- `data.js` — `window.RADAR = {...}`, the dashboard's dataset (board, calibration table,
  validation, backtest).
- `dashboard/` — `index.html`, `app.css`, `app.js` (dark, data-dense, hash-linked views such
  as `#detail=sentora-curator` and `#cat=RWA&watch=1`).
- `screenshots/` — board, detail and filtered views at 1280×900.
- `dossier.json` — written last with `buildDossier` from `vendor/makefun-board.ts`
  (`text_max_bytes: 65536`), exactly as the scorer rebuilds it.

Two runs on the same snapshot produce byte-identical outputs: no clock, no randomness, stable
sorts everywhere. The output directory is emptied child by child, never removed itself, so a
bind-mounted `/output` works.

## Honest limits

Implied value ranks; it does not price. The model knows TVL, growth, age, chains and
category — nothing about revenue, users, points programs, tokenomics, unlocks, or whether a
token will ever launch. The typical cross-validated miss is 3.27× and only about 30% of
live-token predictions land within 2× of the market, which is why every row shows its band.
Treat the board as a ranked shortlist for your own research, size positions so a total miss
is survivable, and claim only from links the protocol itself publishes.
