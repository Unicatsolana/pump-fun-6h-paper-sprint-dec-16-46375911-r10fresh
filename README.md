# Concentrated whale-flow momentum (Pump.fun 6H Paper Sprint)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Unicatsolana/pump-fun-6h-paper-sprint-dec-16-46375911-r10fresh/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Unicatsolana/pump-fun-6h-paper-sprint-dec-16-46375911-r10fresh/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)


Paper-trading bot for make.fun's `pumpfun-replay` template on
`pumpfun-forward-6h`, ranked by `net_pnl`. Paper money only; no real
funds traded. Entrypoint: `main.ts` (Node 22.18+, no dependencies).

## Strategy in one paragraph

Trade few mints, size big, and let the right tail pay. An entry needs
deep real reserves (so the 1%-of-reserve per-reply order cap is real
size), whale-grade buy flow in the last 60 slots (at least 7 SOL of
buys including one single buy of at least 1.5 SOL, buy/sell ratio at
least 2, price up 3–60%), and breadth across distinct buyers. The first
order is cap-sized; further cap-sized tranches are added in later
batches only while price holds above the last tranche and flow still
confirms. Losers are cut at −8% or after 300 slots without profit;
winners are not truncated — trailing exit arms only at +60% peak, with
partial sales at +150% and +300%. Orders carry a tight 200 bps
slippage limit: a rejected order costs nothing, so the 2-slot latency
becomes a free option instead of adverse selection. A pace check
loosens entry filters late in the window if distinct mints traded is
still under the 20-coin guardrail.

## Protocol

`agent-fun/replay/v2`: reads `hello` / `batch` / `done` JSON lines on
stdin, writes one `reply` per batch on stdout echoing `seq`, at most
the batch order cap. Deterministic: no randomness, no clock, no
network, no files.

---

<sub>Entered on [make.fun](https://make.fun/?ref=e576rhpe&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
