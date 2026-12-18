# NOTES — PumpDec16 fresh build (e10fresh)

## SCORING (extracted from kit RULES.txt / competition.yaml)

"Scored strictly by house template `pumpfun-replay` on
`pumpfun-forward-6h` using `net_pnl`. Paper money only; no real funds
traded."

Type: deterministic replay ranking. Final phase is a fresh 6-hour
window collected after entries close; entries are executed twice and
the action logs must match. Guardrails: round trip of at least
0.01 SOL on at least 20 coins, max drawdown at most 50%; entries
missing the bar rank below every entry meeting it. Prize only if
net PnL > 0 after every fee. Capital 10 SOL, max 5 open positions,
max order 100 bps of real reserve (per mint per reply), max 16 orders
per batch, latency 2 slots, fees 95+30 bps fallback plus
base+priority tx fees, failed-tx penalty.

Three biggest score determinants, in order:
1. Right-tail capture vs left-tail truncation: coin forward returns
   are median-negative with a huge right tail, so net PnL is decided
   by cutting losers before they gap to −50% while not truncating
   winners that run multiples.
2. Size at the cap on deep reserves, repeated: the per-reply cap is
   1% of real reserve, so absolute SOL per fill is set by reserve
   depth and by how often cap-sized tranches can be added to a
   confirmed runner (compounding cash into bigger later positions).
3. Fee/impact/latency drag per round trip: ~1.25% curve fee per side
   plus own price impact plus 2-slot adverse selection. Tight
   max_slippage turns rejects (free) into an option against the
   latency; churn without edge just pays this drag.

Work was ordered by those three: exits first, then sizing/pyramiding,
then slippage/retry handling.

## Board debt (server numbers, 2026-12-18 07:45 WIB)

- Leader rank 1: +426.727 SOL, fills 10,848, mints 141, coverage 0.528
- Cutoff paid 10: +90.130 SOL, fills 907, mints 48, coverage 0.922
- Our displayed e6 rank 11: +85.508 SOL, fills 2,588, mints 108
- Gap to cutoff: −4.622 SOL. Target: far above +90.130, cutoff rises
  near the 13:50 WIB deadline; a thin margin is not safety.
- e8 accepted at reset, not yet on the board; submission held
  (Force_Last) until e8 board is read. This build only prepares the
  next version. Nothing was submitted/prepared/pushed.

PnL per fill: leader ≈0.039 SOL, cutoff ≈0.099 SOL, e6 ≈0.033 SOL.
e6 spread 2,588 fills over 108 mints; the cutoff profile is fewer
mints with far more PnL per fill.

## One structural change vs the dilute e6 pattern

Concentration with whale-flow confirmation and pyramiding: entries
only on deep-reserve coins (real reserve ≥10 SOL) with whale-grade
buy flow (≥7 SOL buys/60 slots incl. one ≥1.5 SOL buy, ratio ≥2),
sized at the per-reply cap, then added to in later batches while the
runner confirms (max 12 tranches), losers cut at −8%/300-slot time
stop, winners trailed only from +60% peak. This aims at the cutoff's
PnL-per-fill profile (bigger, fewer, confirmed positions) instead of
e6's many small dilute fills, while repeated cap tranches keep total
turnover high enough that a right-tail runner moves the whole book —
the mechanism needed to clear +90.130 by a wide margin rather than
by 4.622.

Key harness facts read from the kit (not from any old entry): the
order cap is per mint per reply at decision-time reserves, own
impact persists as an offset on the recorded curve, rejects cost
nothing, fills resolve 2 slots after decision.

## Validation (validity only — no local number is a board prediction)

- Synthetic hello/batch test: entry order sent at cap size on a
  qualifying burst; stop-loss sell sent on a crash batch; replies
  echo seq. Pass.
- Own replay simulator over dev-dataset slices (approximating curve,
  cap-per-reply, latency, slippage rejects, own-impact offset): bot
  runs without crashing, trades across >20 mints per 6h slice,
  respects the 5-position and per-reply caps. Used only to check
  behaviour and guardrail shape.
- Kit grade-local (process driver, worktree): finished, two
  executions reproduced byte for byte, guardrails met (distinct
  coins and drawdown), profile shape in the cutoff's neighbourhood
  (hundreds of fills over tens of mints, not thousands over a
  hundred-plus). The dev result itself was negative; a drawdown
  brake (half size under 80% of peak equity, no new risk under 65%)
  was added after an earlier local run breached the drawdown
  guardrail.
- Honest limit: local runs did not prove an edge; the structure is
  a board-profile bet (cutoff concentration + tail capture),
  unproven until a board number exists. No local figure here is
  claimed as rank/gap/PnL prediction.
